import { estimateTextTokens } from './api.js';

export const DOCUMENT_FILE_SIZE_LIMIT_MB = 50;

const TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'log', 'xml', 'yaml', 'yml', 'ini', 'toml',
  'tex', 'bib', 'py', 'c', 'cc', 'cpp', 'cxx', 'h', 'hpp', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx',
  'html', 'htm', 'css', 'scss', 'svg', 'sh', 'bash', 'zsh', 'rs', 'go', 'java', 'kt', 'sql',
  'rb', 'php', 'r', 'lua', 'cfg', 'conf', 'diff', 'patch',
]);
const STRUCTURED_EXTENSIONS = new Set(['pdf', 'docx', 'xlsx']);
const TEXT_MIME_TYPES = new Set([
  'text/plain', 'text/markdown', 'text/csv', 'application/json', 'application/xml', 'application/yaml', 'application/toml',
]);

function extension(name = '') {
  const match = /\.([A-Za-z0-9]+)$/.exec(String(name));
  return match ? match[1].toLowerCase() : '';
}

function extensionFor(file = {}) {
  const ext = extension(file.name);
  if (ext) return ext;
  const type = String(file.type || '').split(';')[0];
  const map = {
    'text/plain': 'txt',
    'text/markdown': 'md',
    'text/csv': 'csv',
    'application/json': 'json',
    'application/xml': 'xml',
    'application/yaml': 'yaml',
    'application/toml': 'toml',
  };
  return map[type] || '';
}

export function documentAccept() {
  return [...TEXT_EXTENSIONS, ...STRUCTURED_EXTENSIONS]
    .map(ext => `.${ext}`)
    .sort()
    .join(',');
}

export function isDocumentFile(file) {
  const ext = extension(file?.name);
  return TEXT_EXTENSIONS.has(ext)
    || STRUCTURED_EXTENSIONS.has(ext)
    || file?.type === 'application/pdf'
    || TEXT_MIME_TYPES.has(file?.type)
    || String(file?.type || '').startsWith('text/');
}

function clampText(text, maxChars) {
  const value = String(text || '').replace(/\0/g, '').replace(/\n{3,}/g, '\n\n').trim();
  if (value.length <= maxChars) {
    return { text: value, truncated: false };
  }
  return {
    text: value.slice(0, maxChars).trimEnd(),
    truncated: true,
  };
}

function cleanupText(text) {
  return String(text || '')
    .replace(/\0/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function trimIncompleteUtf8Tail(bytes) {
  const len = bytes.length;
  if (len === 0) return bytes;
  // Walk back up to 3 bytes to find the start of a potentially truncated UTF-8 sequence.
  let start = len - 1;
  while (start > Math.max(0, len - 4) && (bytes[start] & 0xC0) === 0x80) {
    start--;
  }
  const lead = bytes[start];
  if (lead < 0x80) return bytes;
  const expectedLen = (lead & 0xE0) === 0xC0 ? 2
    : (lead & 0xF0) === 0xE0 ? 3
    : (lead & 0xF8) === 0xF0 ? 4
    : 1;
  if (expectedLen > 1 && (len - start) < expectedLen) {
    return bytes.subarray(0, start);
  }
  return bytes;
}

function detectBomlessUtf16(bytes) {
  const sampleLen = Math.min(bytes.length - (bytes.length % 2), 256);
  if (sampleLen < 4) return null;
  let evenNulls = 0;
  let oddNulls = 0;
  const pairs = sampleLen / 2;
  for (let i = 0; i < sampleLen; i += 2) {
    if (bytes[i] === 0) evenNulls++;
    if (bytes[i + 1] === 0) oddNulls++;
  }
  if (oddNulls / pairs > 0.3 && evenNulls / pairs < 0.05) return 'utf-16le';
  if (evenNulls / pairs > 0.3 && oddNulls / pairs < 0.05) return 'utf-16be';
  return null;
}

/**
 * Decodes raw text file bytes with BOM / UTF-16 / strict UTF-8 / GB18030 (GBK) fallback,
 * avoiding mid-character U+FFFD corruption when a large file was byte-sliced.
 */
export function decodeTextBytes(input, { sliced = false } = {}) {
  let bytes = input instanceof Uint8Array ? input : new Uint8Array(input || 0);
  if (bytes.length === 0) return '';

  // 1. Explicit BOM detection
  if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) {
    const view = sliced ? trimIncompleteUtf8Tail(bytes) : bytes;
    return new TextDecoder('utf-8').decode(view);
  }
  if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) {
    const view = sliced && bytes.length % 2 === 1 ? bytes.subarray(0, bytes.length - 1) : bytes;
    return new TextDecoder('utf-16le').decode(view);
  }
  if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) {
    const view = sliced && bytes.length % 2 === 1 ? bytes.subarray(0, bytes.length - 1) : bytes;
    return new TextDecoder('utf-16be').decode(view);
  }

  // 2. BOM-less UTF-16 heuristic (common for Windows exports)
  const utf16 = detectBomlessUtf16(bytes);
  if (utf16) {
    const view = sliced && bytes.length % 2 === 1 ? bytes.subarray(0, bytes.length - 1) : bytes;
    return new TextDecoder(utf16).decode(view);
  }

  // 3. Strict UTF-8 first (trimming incomplete trailing sequence if sliced)
  const utf8View = sliced ? trimIncompleteUtf8Tail(bytes) : bytes;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(utf8View);
  } catch {
    // 4. Fallback to GB18030 (superset of GBK/GB2312) for legacy Chinese TXT/CSV/LOG files
    let gbView = bytes;
    if (sliced && gbView.length > 0) {
      let trailingHigh = 0;
      for (let i = gbView.length - 1; i >= 0 && gbView[i] >= 0x80; i--) trailingHigh++;
      if (trailingHigh % 2 === 1) gbView = gbView.subarray(0, gbView.length - 1);
    }
    try {
      return new TextDecoder('gb18030', { fatal: false }).decode(gbView);
    } catch {
      return new TextDecoder('utf-8', { fatal: false }).decode(utf8View);
    }
  }
}

async function extractPlainText(file, maxChars) {
  // Reading only the byte range needed for the current default keeps accidental
  // multi-hundred-MB text files from blocking the UI thread or exhausting memory.
  const sliceBytes = Math.max(4096, maxChars * 8);
  const blob = file.slice(0, sliceBytes);
  const sliced = file.size > blob.size;
  const raw = typeof blob.arrayBuffer === 'function'
    ? decodeTextBytes(new Uint8Array(await blob.arrayBuffer()), { sliced })
    : await blob.text();
  const result = clampText(cleanupText(raw), maxChars);
  if (!result.text) throw new Error('Document contains no readable text');
  if (sliced) result.truncated = true;
  return result;
}

const CJK_OR_FULLWIDTH_RE = /[\u3000-\u9fff\uf900-\ufaff\uff00-\uffef]/;

function joinPdfTextItems(items) {
  let pageText = '';
  let prevStr = '';
  let prevRight = null;
  let prevHeight = 0;

  for (const item of items) {
    if (typeof item?.str !== 'string') continue;
    const str = item.str;
    const transform = Array.isArray(item.transform) ? item.transform : null;
    const currX = transform ? transform[4] : null;
    const currHeight = transform ? Math.hypot(transform[0] || 0, transform[1] || 0) || Math.abs(transform[3] || 0) : 0;

    if (str && pageText && !pageText.endsWith('\n') && !pageText.endsWith(' ') && !str.startsWith(' ')) {
      const prevChar = prevStr.slice(-1);
      const nextChar = str[0];
      const bothCjk = CJK_OR_FULLWIDTH_RE.test(prevChar) && CJK_OR_FULLWIDTH_RE.test(nextChar);
      const cjkAndPunct = (CJK_OR_FULLWIDTH_RE.test(prevChar) && /^[，。；：！？、）)》】,.!?;:]/.test(nextChar))
        || (/^[（(《【]$/.test(prevChar) && CJK_OR_FULLWIDTH_RE.test(nextChar));
      const wideGap = prevRight != null && currX != null && prevHeight > 0 && (currX - prevRight) > prevHeight * 0.6;
      if ((!bothCjk && !cjkAndPunct) || wideGap) {
        pageText += ' ';
      }
    }

    pageText += str;
    if (item.hasEOL) {
      pageText += '\n';
      prevStr = '';
      prevRight = null;
    } else if (str) {
      prevStr = str;
      prevHeight = currHeight || prevHeight;
      prevRight = currX != null && typeof item.width === 'number' ? currX + item.width : null;
    }
  }
  return pageText;
}

function pdfAssetBaseUrl() {
  const base = (typeof import.meta !== 'undefined' && import.meta.env?.BASE_URL) || '/';
  return base.endsWith('/') ? base : `${base}/`;
}

async function extractPdf(file, maxChars) {
  const [pdfjs, workerModule] = await Promise.all([
    import('pdfjs-dist/build/pdf.mjs'),
    import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
  ]);
  pdfjs.GlobalWorkerOptions.workerSrc = workerModule.default;

  const data = await file.arrayBuffer();
  const assetBase = pdfAssetBaseUrl();
  const pdf = await pdfjs.getDocument({
    data,
    cMapUrl: `${assetBase}pdfjs/cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${assetBase}pdfjs/standard_fonts/`,
    useSystemFonts: true,
  }).promise;
  const numPages = pdf.numPages;
  const chunks = [];
  let length = 0;
  let pagesRead = 0;

  try {
    for (let pageNumber = 1; pageNumber <= numPages; pageNumber++) {
      const page = await pdf.getPage(pageNumber);
      const content = await page.getTextContent();
      const pageText = cleanupText(joinPdfTextItems(content.items || []));
      if (pageText) {
        chunks.push(`[Page ${pageNumber}]\n${pageText}`);
        length += pageText.length;
        pagesRead = pageNumber;
      }
      page.cleanup?.();
      if (length >= maxChars) break;
    }
  } finally {
    await pdf.destroy?.();
  }

  const result = clampText(chunks.join('\n\n'), maxChars);
  if (!result.text) throw new Error('PDF contains no selectable text; scanned PDFs need an OCR model');
  return {
    ...result,
    pages: numPages,
    pagesRead,
  };
}

async function extractDocx(file, maxChars) {
  const mammoth = await import('mammoth');
  const arrayBuffer = await file.arrayBuffer();
  const result = await mammoth.extractRawText({ arrayBuffer });
  const extracted = clampText(cleanupText(result?.value), maxChars);
  if (!extracted.text) throw new Error('DOCX contains no readable text');
  return extracted;
}

async function extractXlsx(file, maxChars) {
  const ExcelJS = await import('exceljs');
  const data = await file.arrayBuffer();
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(data);
  const chunks = [];
  let totalChars = 0;

  for (const sheet of workbook.worksheets) {
    if (totalChars >= maxChars) break;
    let sheetRows = [];
    let sheetChars = 0;
    sheet.eachRow({ includeEmpty: false }, (row) => {
      if (totalChars + sheetChars >= maxChars) return;
      const values = [];
      row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
        values[colNumber - 1] = formatExcelValue(cell.value);
      });
      while (values.length && String(values.at(-1) ?? '').trim() === '') values.pop();
      if (values.length) {
        const line = values.map(v => escapeCsvCell(v ?? '')).join(',');
        sheetRows.push(line);
        sheetChars += line.length + 1;
      }
    });
    sheetRows = sheetRows.filter(Boolean);
    if (sheetRows.length) {
      const block = `[Sheet: ${sheet.name}]\n${sheetRows.join('\n')}`;
      chunks.push(block);
      totalChars += block.length + 2;
    }
  }

  const result = clampText(chunks.join('\n\n'), maxChars);
  if (!result.text) throw new Error('Workbook contains no readable cells');
  return result;
}

function escapeCsvCell(value) {
  const str = String(value ?? '');
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function formatExcelValue(value) {
  if (value == null) return '';
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (value.result != null) return String(value.result);
    if (value.richText?.length) {
      return value.richText.map(part => part.text || '').join('');
    }
    if (value.error) return String(value.error);
  }
  return String(value);
}

export async function extractDocumentText(file, { maxChars = 24000 } = {}) {
  if (!file) throw new Error('No document selected');
  const sizeMB = file.size / (1024 * 1024);
  if (sizeMB > DOCUMENT_FILE_SIZE_LIMIT_MB) {
    throw new Error(`Document is ${sizeMB.toFixed(1)} MB; limit is ${DOCUMENT_FILE_SIZE_LIMIT_MB} MB`);
  }

  const ext = extensionFor(file);
  const mimeType = String(file.type || '').split(';')[0].trim().toLowerCase();
  const limit = Math.max(1000, Math.round(Number(maxChars) || 24000));
  let result;
  let kind = ext || 'document';

  if (TEXT_EXTENSIONS.has(ext) || TEXT_MIME_TYPES.has(mimeType) || mimeType.startsWith('text/')) {
    kind = ext || mimeType.replace(/^text\//, '') || 'text';
    result = await extractPlainText(file, limit);
  } else if (ext === 'pdf' || mimeType === 'application/pdf') {
    kind = 'pdf';
    result = await extractPdf(file, limit);
  } else if (ext === 'docx') {
    kind = 'docx';
    result = await extractDocx(file, limit);
  } else if (ext === 'xlsx') {
    kind = 'xlsx';
    result = await extractXlsx(file, limit);
  } else {
    throw new Error(`Unsupported document type: .${ext || 'unknown'}`);
  }

  return {
    ...result,
    kind,
    name: file.name || 'document',
    sizeBytes: file.size || 0,
    mimeType: file.type || '',
  };
}

/**
 * Cut extracted text so the document alone stays inside `tokenBudget`.
 *
 * The char limit only bounds extraction memory; the real constraint is the
 * model context, which is measured in tokens. A 24000-char cap silently
 * turned 64K/128K/250K long-context tests into ~6K-token prompts.
 */
export function fitDocumentToTokens(document, tokenBudget) {
  const text = String(document?.text || '');
  const budget = Math.max(0, Math.floor(Number(tokenBudget) || 0));
  if (!text || estimateTextTokens(text) <= budget) return document;
  if (budget === 0) return { ...document, text: '', truncated: true };

  let low = 0;
  let high = text.length;
  while (low < high) {
    const middle = Math.floor((low + high + 1) / 2);
    if (estimateTextTokens(text.slice(0, middle)) <= budget) low = middle;
    else high = middle - 1;
  }
  return { ...document, text: text.slice(0, low).trimEnd(), truncated: true };
}

export function formatDocumentForModel(instruction, document) {
  const task = String(instruction || '').trim() || 'Please understand this document and answer questions about it.';
  if (!document?.text) return task;

  const meta = [
    `File: ${document.name}`,
    `Type: ${document.kind}`,
    `Size: ${document.sizeBytes} bytes`,
    document.pages ? `Pages: ${document.pages}` : '',
    document.truncated ? `Note: content truncated to ${document.text.length} characters` : '',
  ].filter(Boolean);

  return [
    `${meta.join('\n')}\n`,
    'Document content:',
    '<<<DOCUMENT',
    document.text,
    'DOCUMENT>>>',
    '',
    `User instruction: ${task}`,
  ].join('\n');
}
