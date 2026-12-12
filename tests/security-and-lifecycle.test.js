import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderMarkdown, sanitizeHtml } from '../src/markdown.js';
import { ModelPicker } from '../src/components/model-picker.js';
import { Chat } from '../src/components/chat.js';
import { App } from '../src/components/app.js';
import { StatusStrip } from '../src/components/status-strip.js';
import { HealthPanel } from '../src/components/health-panel.js';
import { SettingsModal } from '../src/components/settings-modal.js';
import { PcmStreamPlayer, MicrophoneRecorder } from '../src/audio.js';
import {
  streamCompletion,
  transcribeAudio,
  generateImage,
  formatMessagesForApi,
} from '../src/api.js';
import { statusStripValues } from '../src/device-metrics.js';
import { extractDocumentText } from '../src/documents.js';
import { store } from '../src/store.js';

afterEach(() => {
  document.body.innerHTML = '';
  delete window.AudioContext;
  delete navigator.mediaDevices;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Markdown XSS sanitization', () => {
  it('strips scripts, iframes, event handlers, and dangerous URLs while keeping safe markup', () => {
    const html = renderMarkdown([
      '<script>alert(1)</script>',
      '<iframe src="https://evil.example"></iframe>',
      '<img src="x" onerror="alert(2)">',
      '<svg onload="alert(3)"><circle r="10"/></svg>',
      '<a href="javascript:alert(4)" target="_blank">bad</a>',
      '<a href="https://example.com" target="_blank">good</a>',
      '<a href="data:text/html,<script>alert(5)</script>">data-html</a>',
    ].join('\n\n'));

    expect(html).not.toContain('<script');
    expect(html).not.toContain('alert(1)');
    expect(html).not.toContain('<iframe');
    expect(html).not.toContain('onerror');
    expect(html).not.toContain('<svg');
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('data:text/html');

    const tpl = document.createElement('template');
    tpl.innerHTML = html;
    const goodLink = [...tpl.content.querySelectorAll('a')].find(a => a.textContent === 'good');
    expect(goodLink?.getAttribute('href')).toBe('https://example.com');
    expect(goodLink?.getAttribute('rel')).toContain('noopener');
    expect(goodLink?.getAttribute('rel')).toContain('noreferrer');
  });

  it('escapes fenced code block language strings against attribute breakout', () => {
    const html = renderMarkdown('```js" onmouseover="alert(1)\nconst x = 1;\n```');
    expect(html).not.toContain('onmouseover');
    expect(html).toContain('code-block-wrapper');
    expect(html).toContain('copy-btn');
  });

  it('preserves KaTeX output, MathML, and safe data:image base64 images', () => {
    const mathHtml = renderMarkdown('Value: $\\sqrt{\\frac{3}{4}}$');
    expect(mathHtml).toContain('katex');

    const imgHtml = sanitizeHtml('<img src="data:image/png;base64,iVBORw0KGgo=" alt="ok">');
    expect(imgHtml).toContain('data:image/png;base64,iVBORw0KGgo=');
  });
});

describe('ModelPicker XSS escaping', () => {
  it('escapes endpoint names, IDs, and model IDs in button and dropdown', () => {
    const xssModel = 'model"><img src=x onerror=alert(1)>';
    const xssEpName = '<script>alert(2)</script>Prod';
    store.saveEndpoints([
      { id: 'ep1"onclick="alert(3)', name: xssEpName, baseUrl: 'http://a.local', apiKey: '' },
      { id: 'ep2', name: 'Other', baseUrl: 'http://b.local', apiKey: '' },
    ]);
    store.saveAvailableModels('http://a.local', [xssModel]);
    store.saveAvailableModels('http://b.local', ['safe-model']);
    store.setActiveEndpointId('ep1"onclick="alert(3)');
    store.setCurrentModel('http://a.local', xssModel);

    const picker = new ModelPicker();
    document.body.appendChild(picker.render());
    picker._openDropdown();

    expect(picker.el.querySelector('img')).toBeNull();
    expect(picker.el.querySelector('script')).toBeNull();
    expect(picker.el.querySelector('.model-name').textContent).toBe(xssModel);
    expect(picker.dropdownEl.textContent).toContain(xssEpName);
  });
});

describe('App auto-reset and mid-stream lifecycle', () => {
  function makeStreamFetch(chunks, captureBodies) {
    return vi.fn(async (_url, opts) => {
      if (captureBodies && opts?.body) captureBodies.push(JSON.parse(opts.body));
      let idx = 0;
      const reader = {
        read: vi.fn(async () => (
          idx >= chunks.length
            ? { done: true }
            : { done: false, value: new TextEncoder().encode(chunks[idx++]) }
        )),
        cancel: vi.fn(async () => {}),
        releaseLock: vi.fn(),
      };
      return { ok: true, body: { getReader: () => reader } };
    });
  }

  it('sends only the fresh turn after auto-reset triggers in _handleSend', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    store.saveSettings({
      baseUrl: 'http://a.local',
      contextLimitTokens: 4096,
      contextResetThresholdPercent: 50,
    });
    store.saveAvailableModels('http://a.local', ['model-a']);
    store.setCurrentModel('http://a.local', 'model-a');

    const conv = store.createConversation('model-a');
    store.setCurrentConversationId(conv.id);
    // ~2500 tokens (> 50% of 4096)
    store.addMessage(conv.id, { role: 'user', content: 'x'.repeat(10000), timestamp: 'old-u1' });
    store.addMessage(conv.id, { role: 'assistant', content: 'old reply', timestamp: 'old-a1' });

    const bodies = [];
    globalThis.fetch = makeStreamFetch([
      'data: {"choices":[{"delta":{"content":"fresh"}}]}\n\n',
      'data: [DONE]\n\n',
    ], bodies);

    const root = document.createElement('div');
    document.body.appendChild(root);
    const app = new App(root);
    app._render();
    app._loadCurrentConversation();
    await app._handleSend('new question', null, null, null);

    expect(bodies).toHaveLength(1);
    expect(bodies[0].messages).toEqual([{ role: 'user', content: 'new question' }]);
  });

  it('aborts an active stream when switching conversations and does not leak into the new view', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    store.saveSettings({ baseUrl: 'http://a.local' });
    store.saveAvailableModels('http://a.local', ['model-a']);
    store.setCurrentModel('http://a.local', 'model-a');

    const first = store.createConversation('model-a');
    const second = store.createConversation('model-a');
    store.addMessage(second.id, { role: 'user', content: 'second conv message', timestamp: 's1' });
    store.setCurrentConversationId(first.id);

    let aborted = false;
    let releaseRead;
    globalThis.fetch = vi.fn(async (_url, opts) => {
      opts.signal.addEventListener('abort', () => {
        aborted = true;
        releaseRead?.();
      });
      const reader = {
        read: vi.fn(() => new Promise((resolve, reject) => {
          releaseRead = () => reject(new DOMException('Aborted', 'AbortError'));
        })),
        cancel: vi.fn(async () => {}),
        releaseLock: vi.fn(),
      };
      return { ok: true, body: { getReader: () => reader } };
    });

    const root = document.createElement('div');
    document.body.appendChild(root);
    const app = new App(root);
    app._render();
    app._loadCurrentConversation();

    const pending = app._handleSend('hello first', null, null, null);
    await vi.waitFor(() => expect(app._abortController).not.toBeNull());

    app._selectConversation(second.id);
    await pending;

    expect(aborted).toBe(true);
    expect(app.chat.el.textContent).toContain('second conv message');
    expect(app.chat.el.textContent).not.toContain('hello first');
    expect(app.inputBar._sending).toBe(false);
  });
});

describe('API SSE metrics merge, data: parsing, audio fallback, and history formatting', () => {
  it('merges split timings and usage chunks and parses data: without space', async () => {
    const sseChunks = [
      'data:{"choices":[{"delta":{"content":"Hi"}}]}\n\n',
      'data:{"choices":[],"timings":{"prompt_ms":42,"prompt_per_second":300,"predicted_per_second":80}}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":34,"total_tokens":46}}\n\n',
      'data:[DONE]\n\n',
    ];
    let idx = 0;
    const reader = {
      read: vi.fn(async () => (
        idx >= sseChunks.length
          ? { done: true }
          : { done: false, value: new TextEncoder().encode(sseChunks[idx++]) }
      )),
      cancel: vi.fn(async () => {}),
      releaseLock: vi.fn(),
    };
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, body: { getReader: () => reader } })));

    let metrics = null;
    const chunks = [];
    for await (const chunk of streamCompletion('http://a.local', '', 'model', [], {
      onMetrics: (m) => { metrics = m; },
    })) {
      chunks.push(chunk);
    }

    expect(chunks).toEqual(['Hi']);
    expect(metrics).toEqual({
      ttftMs: 42,
      prefillTps: 300,
      decodeTps: 80,
      inputTokens: 12,
      completionTokens: 34,
    });
    expect(reader.releaseLock).toHaveBeenCalledOnce();
  });

  it('reads plain-text transcription fallback cleanly with a single body read', async () => {
    const textFn = vi.fn(async () => 'plain text transcript');
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      text: textFn,
    })));

    const file = new File(['audio'], 'clip.wav', { type: 'audio/wav' });
    const result = await transcribeAudio('http://a.local', '', 'asr', file);
    expect(result).toBe('plain text transcript');
    expect(textFn).toHaveBeenCalledOnce();
  });

  it('strips trailing /v1 when resolving relative generated image URLs', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ data: [{ url: '/images/out.png', seed: 9 }] }),
    })));

    const result = await generateImage('http://a.local:8000/v1/', '', 'flux', 'a cat');
    expect(result.images).toEqual(['http://a.local:8000/images/out.png']);
  });

  it('preserves user text prompt when compacting historical sampled video frames', () => {
    const formatted = formatMessagesForApi([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Describe the car in this video' },
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,a' } },
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,b' } },
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,c' } },
        ],
      },
      { role: 'assistant', content: 'It is red.' },
      { role: 'user', content: 'What color?' },
    ]);

    expect(formatted[0].content).toEqual([
      { type: 'text', text: 'Describe the car in this video' },
      { type: 'text', text: '[Video attachment: 3 frames]' },
    ]);
  });
});

describe('Audio PCM odd-byte carry and recorder cleanup', () => {
  it('handles odd-byte PCM chunks and TypedArray subarrays without corrupting samples', async () => {
    const copiedChannels = [];
    class FakeSource {
      connect() {}
      start() {}
      stop() {}
    }
    class FakeContext {
      constructor() {
        this.currentTime = 0;
        this.destination = {};
      }
      async resume() {}
      createBuffer(_channels, length, sampleRate) {
        return {
          duration: length / sampleRate,
          copyToChannel: (samples) => copiedChannels.push(Array.from(samples)),
        };
      }
      createBufferSource() { return new FakeSource(); }
      async close() {}
    }
    window.AudioContext = FakeContext;

    const player = new PcmStreamPlayer(48000);
    await player.start();

    // 3 int16 LE samples: 1 (0x01,0x00), 32767 (0xff,0x7f), -32768 (0x00,0x80)
    // Split across an odd boundary AND wrapped in a subarray with non-zero byteOffset
    const backing = new Uint8Array([0xaa, 0x01, 0x00, 0xff, 0xbb]);
    player.push(backing.subarray(1, 4)); // [0x01, 0x00, 0xff] -> plays sample 1, carries 0xff
    player.push(new Uint8Array([0x7f, 0x00, 0x80])); // prepends 0xff -> plays 32767 and -32768

    expect(copiedChannels).toHaveLength(2);
    expect(copiedChannels[0][0]).toBeCloseTo(1 / 32768, 6);
    expect(copiedChannels[1][0]).toBeCloseTo(32767 / 32768, 6);
    expect(copiedChannels[1][1]).toBeCloseTo(-1, 6);
    expect(player.bytes).toBe(6);

    await player.stop();
    expect(player._carry).toBeNull();
  });

  it('releases microphone tracks when AudioContext setup fails', async () => {
    const stop = vi.fn();
    navigator.mediaDevices = { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop }] })) };
    delete window.AudioContext;

    const recorder = new MicrophoneRecorder();
    await expect(recorder.start()).rejects.toThrow('Web Audio API is unavailable');
    expect(stop).toHaveBeenCalledOnce();
    expect(recorder._stream).toBeNull();
  });
});

describe('Device metrics null handling, StatusStrip, HealthPanel, Store, Documents, Chat', () => {
  it('returns null instead of 0 for missing telemetry fields', () => {
    const values = statusStripValues({
      boards: [{
        ip: '192.0.2.10',
        data: {
          cpu_percent: null,
          cpu_cores: 8,
          load: { '1': null },
          npu: { util_avg: null },
          ddr: { used_bw_gbps: '' },
          zones: [{ c: null }, { c: undefined }],
          mem: { total_kb: 0, avail_kb: 0 },
          cmm: { used_kb: null, total_kb: null },
        },
      }],
    }, 'http://192.0.2.10:18080');

    expect(values.cpu).toBeNull();
    expect(values.npu).toBeNull();
    expect(values.temp).toBeNull();
    expect(values.ddr).toBeNull();
  });

  it('store.deletePrompt does not persist built-in prompts into localStorage', () => {
    const custom = store.savePrompt({ name: 'Custom', content: 'Hello prompt' });
    expect(store.deletePrompt(custom.id)).toBe(true);
    const persisted = JSON.parse(localStorage.getItem('lw_prompts') || '[]');
    expect(persisted).toEqual([]);
  });

  it('StatusStrip preserves responsive breakpoint classes when source is configured', () => {
    store.saveEndpoints([{ id: 'ep1', name: 'Local', baseUrl: 'http://192.0.2.10:18080', apiKey: '' }]);
    store.setActiveEndpointId('ep1');
    store.saveSettings({
      baseUrl: 'http://192.0.2.10:18080',
      deviceMetricsUrl: 'http://192.0.2.10:8080/api/stats',
      showStatusStrip: true,
    });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ boards: [] }) })));

    const strip = new StatusStrip();
    document.body.appendChild(strip.render());
    const osChip = strip.el.querySelector('[data-chip="os"]');
    const ddrChip = strip.el.querySelector('[data-chip="ddr"]');
    expect(osChip.classList.contains('hidden')).toBe(true);
    expect(osChip.classList.contains('md:flex')).toBe(true);
    expect(ddrChip.classList.contains('hidden')).toBe(true);
    expect(ddrChip.classList.contains('lg:flex')).toBe(true);
    strip.destroy();
  });

  it('HealthPanel keeps settings:changed active while visible', async () => {
    store.saveEndpoints([{ id: 'ep1', name: 'Local', baseUrl: 'http://192.0.2.10:18080', apiKey: '' }]);
    store.setActiveEndpointId('ep1');
    store.saveSettings({ deviceMetricsUrl: '' });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ boards: [], data: [] }) })));

    const panel = new HealthPanel();
    document.body.appendChild(panel.render());
    panel.show();
    expect(panel._deviceTimer).toBeNull();

    store.saveSettings({ deviceMetricsUrl: 'http://192.0.2.10:8888/api/all' });
    document.dispatchEvent(new CustomEvent('settings:changed'));
    expect(panel._deviceTimer).not.toBeNull();

    panel.hide();
    expect(panel._deviceTimer).toBeNull();
  });

  it('SettingsModal keeps contextLimitAuto true when saving unrelated settings', () => {
    store.saveSettings({ contextLimitTokens: 8192, contextLimitAuto: true });
    const modal = new SettingsModal();
    modal.render();
    modal.show();
    modal.el.querySelector('#settings-system-prompt').value = 'Be concise';
    modal.el.querySelector('#settings-save').click();

    expect(store.getSettings().contextLimitAuto).toBe(true);
    expect(store.getSettings().systemPrompt).toBe('Be concise');

    modal.el.querySelector('#settings-context-limit').value = '32768';
    modal.el.querySelector('#settings-save').click();
    expect(store.getSettings().contextLimitAuto).toBe(false);
    expect(store.getSettings().contextLimitTokens).toBe(32768);
    modal.hide();
  });

  it('extractDocumentText supports generic text/* MIME types and multi-byte truncation', async () => {
    const pyFile = new File(['print("hi")'], 'script', { type: 'text/x-python' });
    const pyResult = await extractDocumentText(pyFile, { maxChars: 1000 });
    expect(pyResult.text).toBe('print("hi")');

    // 4000 CJK chars = 12000 bytes (> 8000-byte slice for maxChars=1000)
    const cjkFile = new File(['中'.repeat(4000)], 'big.txt', { type: 'text/plain' });
    const cjkResult = await extractDocumentText(cjkFile, { maxChars: 1000 });
    expect(cjkResult.truncated).toBe(true);
  });

  it('Chat.clear() stops the live metrics interval and escapes documentMeta.kind', () => {
    const chat = new Chat();
    document.body.appendChild(chat.render());
    chat.startAssistantMessage();
    expect(chat._liveMetricsTimer).not.toBeNull();

    chat.clear();
    expect(chat._liveMetricsTimer).toBeNull();

    chat.appendUserMessage({
      role: 'user',
      content: 'read this',
      timestamp: 't1',
      meta: { type: 'document', fileName: 'a.txt', kind: '<img src=x onerror=alert(1)>', sizeBytes: 10 },
    });
    expect(chat.el.querySelector('img')).toBeNull();
  });
});
