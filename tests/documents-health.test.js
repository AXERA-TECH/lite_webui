import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  estimateMessageTokens,
  estimateTextTokens,
  formatMessagesForApi,
} from '../src/api.js';
import { decodeTextBytes, extractDocumentText, fitDocumentToTokens, formatDocumentForModel, isDocumentFile } from '../src/documents.js';
import { InputBar } from '../src/components/input-bar.js';
import { App } from '../src/components/app.js';
import { HealthPanel } from '../src/components/health-panel.js';
import { store } from '../src/store.js';
import ExcelJS from 'exceljs';

function makeStreamFetch(text) {
  const chunks = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`,
    'data: [DONE]\n\n',
  ];
  let index = 0;
  const reader = {
    read: vi.fn(async () => (
      index >= chunks.length
        ? { done: true }
        : { done: false, value: new TextEncoder().encode(chunks[index++]) }
    )),
  };
  return vi.fn(async () => ({ ok: true, body: { getReader: () => reader } }));
}

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('document extraction', () => {
  it('reads plain text and marks truncation', async () => {
    const file = new File(['hello world\n\n\nsecond line'], 'notes.md', { type: 'text/markdown' });
    const result = await extractDocumentText(file, { maxChars: 1000 });

    expect(isDocumentFile(file)).toBe(true);
    expect(result.kind).toBe('md');
    expect(result.truncated).toBe(false);
    expect(result.text).toBe('hello world\n\nsecond line');
  });

  it('truncates large plain text documents', async () => {
    const file = new File(['a'.repeat(3000)], 'large.txt', { type: 'text/plain' });
    const result = await extractDocumentText(file, { maxChars: 1000 });
    expect(result.text).toHaveLength(1000);
    expect(result.truncated).toBe(true);
  });

  it('extracts rows from XLSX workbooks', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Benchmark');
    sheet.addRow(['Model', 'Prefill', 'Decode']);
    sheet.addRow(['Qwen', 3200, 74]);
    const buffer = await workbook.xlsx.writeBuffer();
    const file = new File([buffer], 'benchmark.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    const result = await extractDocumentText(file, { maxChars: 1000 });

    expect(result.kind).toBe('xlsx');
    expect(result.text).toContain('[Sheet: Benchmark]');
    expect(result.text).toContain('Model,Prefill,Decode');
    expect(result.text).toContain('Qwen,3200,74');
  });

  it('wraps extracted text in a stable prompt boundary', () => {
    const prompt = formatDocumentForModel('Summarize this', {
      name: 'report.pdf',
      kind: 'pdf',
      sizeBytes: 1234,
      truncated: true,
      text: 'Important content',
    });
    expect(prompt).toContain('File: report.pdf');
    expect(prompt).toContain('<<<DOCUMENT');
    expect(prompt).toContain('Important content');
    expect(prompt).toContain('User instruction: Summarize this');
  });

  it('decodes GBK/GB18030, UTF-16LE, and byte-sliced UTF-8 without mojibake', async () => {
    const gbkBytes = new Uint8Array([0xD6, 0xD0, 0xCE, 0xC4, 0xB2, 0xE2, 0xCA, 0xD4]); // 中文测试
    expect(decodeTextBytes(gbkBytes)).toBe('中文测试');
    const gbkFile = new File([gbkBytes], 'gbk-notes.txt', { type: 'text/plain' });
    const gbkExtracted = await extractDocumentText(gbkFile, { maxChars: 1000 });
    expect(gbkExtracted.text).toBe('中文测试');

    const utf16le = new Uint8Array([0xFF, 0xFE, 0x60, 0x4F, 0x7D, 0x59]); // 你好
    expect(decodeTextBytes(utf16le)).toBe('你好');

    const slicedUtf8 = new TextEncoder().encode('你好世界').subarray(0, 10);
    const decoded = decodeTextBytes(slicedUtf8, { sliced: true });
    expect(decoded).toBe('你好世');
    expect(decoded).not.toContain('\uFFFD');
  });

  it('RFC-4180 escapes commas and quotes in XLSX cells and accepts code/paper extensions', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Data');
    sheet.addRow(['Item', 'Notes']);
    sheet.addRow(['Qwen4', 'fast, "lossless"']);
    const buffer = await workbook.xlsx.writeBuffer();
    const file = new File([buffer], 'notes.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    const result = await extractDocumentText(file, { maxChars: 1000 });
    expect(result.text).toContain('Qwen4,"fast, ""lossless"""');

    expect(isDocumentFile({ name: 'paper.tex', type: '' })).toBe(true);
    expect(isDocumentFile({ name: 'main.py', type: '' })).toBe(true);
    expect(isDocumentFile({ name: 'kernel.cpp', type: '' })).toBe(true);
  });
});

describe('document messages', () => {
  it('uses apiContent for token estimates and API payloads', () => {
    const message = {
      role: 'user',
      content: 'Summarize report.pdf',
      apiContent: `${'document text '.repeat(100)}\nUser instruction: Summarize report.pdf`,
    };
    expect(estimateMessageTokens([message])).toBeGreaterThan(100);
    expect(formatMessagesForApi([message])).toEqual([
      { role: 'user', content: message.apiContent },
    ]);
  });

  it('extracts, previews, and sends a document attachment', async () => {
    const bar = new InputBar();
    document.body.appendChild(bar.render());
    const file = new File(['#benchmark report#'.repeat(5)], 'benchmark.md', { type: 'text/markdown' });
    await bar._handleDocumentFile(file);

    expect(bar._pendingDocument.status).toBe('ready');
    expect(bar.el.querySelector('#document-preview-area').classList.contains('hidden')).toBe(false);
    const status = bar.el.querySelector('#document-status');
    expect(status.textContent).toMatch(/^\d+ chars · /);
    // Keep the attachment preview compact; do not echo the extracted document body.
    expect(status.textContent).not.toContain('benchmark report');

    const events = [];
    document.addEventListener('inputbar:send', (e) => events.push(e.detail), { once: true });
    bar.el.querySelector('#message-input').value = '总结关键数据';
    bar.el.querySelector('#message-input').dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );

    expect(events).toHaveLength(1);
    expect(events[0].document.extracted.name).toBe('benchmark.md');
    expect(events[0].document.extracted.text).toContain('benchmark report');
    expect(bar._pendingDocument).toBeNull();
  });

  it('renders a compact document card and sends full text to the model', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    globalThis.fetch = makeStreamFetch('文档已理解');
    store.saveEndpoints([{ id: 'local', name: 'Local', baseUrl: 'http://a.local', apiKey: '' }]);
    store.saveAvailableModels('http://a.local', ['model-a']);
    store.setCurrentModel('http://a.local', 'model-a');

    const root = document.createElement('div');
    document.body.appendChild(root);
    const app = new App(root);
    app.init();
    const attachment = {
      file: { name: 'benchmark.md', size: 1234 },
      status: 'ready',
      extracted: {
        name: 'benchmark.md',
        kind: 'md',
        sizeBytes: 1234,
        truncated: false,
        text: 'AX8860 prefill 3200 tps',
      },
    };
    await app._handleSend('总结', null, null, null, false, null, false, attachment);

    const conv = store.getCurrentConversation();
    expect(conv.messages[0].content).toBe('总结');
    expect(conv.messages[0].apiContent).toContain('<<<DOCUMENT');
    expect(conv.messages[0].apiContent).toContain('AX8860 prefill 3200 tps');
    expect(conv.messages[1].content).toBe('文档已理解');
    expect(root.textContent).toContain('benchmark.md');

    const chatCall = globalThis.fetch.mock.calls
      .find(([url]) => String(url).includes('/chat/completions'));
    const requestBody = JSON.parse(chatCall[1].body);
    expect(requestBody.messages.at(-1).content).toContain('AX8860 prefill 3200 tps');
  });
});

describe('service health panel', () => {
  it('checks every endpoint and reports online / offline results', async () => {
    store.saveEndpoints([
      { id: 'good', name: 'Good', baseUrl: 'http://good.local', apiKey: '' },
      { id: 'bad', name: 'Bad', baseUrl: 'http://bad.local', apiKey: '' },
    ]);
    globalThis.fetch = vi.fn(async (url, options = {}) => {
      const target = options.headers?.['X-LW-Target'] || String(url);
      if (target.includes('good.local')) {
        return { ok: true, json: async () => ({ data: [{ id: 'model-a' }] }) };
      }
      return { ok: false, text: async () => 'connection refused' };
    });

    const panel = new HealthPanel();
    document.body.appendChild(panel.render());
    panel.show();
    await panel.checkAll();

    expect(panel.panelEl.textContent).toContain('Good');
    expect(panel.panelEl.textContent).toContain('Online');
    expect(panel.panelEl.textContent).toContain('model-a');
    expect(panel.panelEl.textContent).toContain('Offline / request failed');
    expect(panel.panelEl.querySelector('#health-summary').textContent).toBe('1/2 endpoints online');
  });
});

describe('fitDocumentToTokens', () => {
  it('keeps a document that already fits', () => {
    const document = { name: 'a.txt', text: 'hello world', truncated: false };
    expect(fitDocumentToTokens(document, 100)).toBe(document);
  });

  it('cuts an ASCII document to the token budget', () => {
    const document = { name: 'a.txt', text: 'a'.repeat(4000), truncated: false };
    const fitted = fitDocumentToTokens(document, 100);

    expect(fitted.truncated).toBe(true);
    expect(fitted.text.length).toBeLessThanOrEqual(400);
    expect(estimateTextTokens(fitted.text)).toBeLessThanOrEqual(100);
  });

  it('counts CJK as one token per character', () => {
    const document = { name: 'a.txt', text: '中'.repeat(1000), truncated: false };
    const fitted = fitDocumentToTokens(document, 200);

    expect(fitted.truncated).toBe(true);
    expect(fitted.text.length).toBeLessThanOrEqual(200);
    expect(estimateTextTokens(fitted.text)).toBeLessThanOrEqual(200);
  });

  it('returns empty text for a zero budget', () => {
    const fitted = fitDocumentToTokens({ name: 'a.txt', text: 'hello' }, 0);
    expect(fitted.text).toBe('');
    expect(fitted.truncated).toBe(true);
  });
});
