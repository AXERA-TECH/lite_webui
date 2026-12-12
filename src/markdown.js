import { copyToClipboard } from './clipboard.js';
import { marked } from 'marked';
import markedKatex from 'marked-katex-extension';
import 'katex/dist/katex.min.css';
import hljs from 'highlight.js/lib/core';

// Register common languages only to keep bundle size small
import langBash from 'highlight.js/lib/languages/bash';
import langC from 'highlight.js/lib/languages/c';
import langCpp from 'highlight.js/lib/languages/cpp';
import langCss from 'highlight.js/lib/languages/css';
import langDiff from 'highlight.js/lib/languages/diff';
import langGo from 'highlight.js/lib/languages/go';
import langGraphql from 'highlight.js/lib/languages/graphql';
import langIni from 'highlight.js/lib/languages/ini';
import langJava from 'highlight.js/lib/languages/java';
import langJs from 'highlight.js/lib/languages/javascript';
import langJson from 'highlight.js/lib/languages/json';
import langKotlin from 'highlight.js/lib/languages/kotlin';
import langMarkdown from 'highlight.js/lib/languages/markdown';
import langPhp from 'highlight.js/lib/languages/php';
import langPython from 'highlight.js/lib/languages/python';
import langRuby from 'highlight.js/lib/languages/ruby';
import langRust from 'highlight.js/lib/languages/rust';
import langScss from 'highlight.js/lib/languages/scss';
import langShell from 'highlight.js/lib/languages/shell';
import langSql from 'highlight.js/lib/languages/sql';
import langSwift from 'highlight.js/lib/languages/swift';
import langTs from 'highlight.js/lib/languages/typescript';
import langXml from 'highlight.js/lib/languages/xml';
import langYaml from 'highlight.js/lib/languages/yaml';

hljs.registerLanguage('bash', langBash);
hljs.registerLanguage('c', langC);
hljs.registerLanguage('cpp', langCpp);
hljs.registerLanguage('css', langCss);
hljs.registerLanguage('diff', langDiff);
hljs.registerLanguage('go', langGo);
hljs.registerLanguage('graphql', langGraphql);
hljs.registerLanguage('ini', langIni);
hljs.registerLanguage('java', langJava);
hljs.registerLanguage('javascript', langJs);
hljs.registerLanguage('js', langJs);
hljs.registerLanguage('json', langJson);
hljs.registerLanguage('kotlin', langKotlin);
hljs.registerLanguage('markdown', langMarkdown);
hljs.registerLanguage('php', langPhp);
hljs.registerLanguage('python', langPython);
hljs.registerLanguage('py', langPython);
hljs.registerLanguage('ruby', langRuby);
hljs.registerLanguage('rust', langRust);
hljs.registerLanguage('scss', langScss);
hljs.registerLanguage('shell', langShell);
hljs.registerLanguage('sh', langShell);
hljs.registerLanguage('sql', langSql);
hljs.registerLanguage('swift', langSwift);
hljs.registerLanguage('typescript', langTs);
hljs.registerLanguage('ts', langTs);
hljs.registerLanguage('xml', langXml);
hljs.registerLanguage('html', langXml);
hljs.registerLanguage('yaml', langYaml);
hljs.registerLanguage('yml', langYaml);

const renderer = new marked.Renderer();

// marked v12 uses the legacy renderer API: code(code, lang, escaped) and codespan(code)
renderer.code = function (code, lang, _escaped) {
  code = code || '';
  lang = ((lang || '').split(/[\s.]/)[0] || '').toLowerCase();
  let highlighted;
  try {
    if (lang && hljs.getLanguage(lang)) {
      highlighted = hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
    } else {
      highlighted = hljs.highlightAuto(code).value;
    }
  } catch {
    highlighted = escapeHtml(code);
  }
  const safeLang = escapeHtml(lang || 'text');
  const safeLangClass = escapeHtml(lang || 'plaintext');
  const langLabel = `<span class="code-lang-label">${safeLang}</span>`;
  return `<div class="code-block-wrapper"><div class="code-block-header">${langLabel}<button class="copy-btn" aria-label="Copy code">Copy</button></div><pre><code class="hljs language-${safeLangClass}">${highlighted}</code></pre></div>`;
};

renderer.codespan = function (code) {
  return `<code>${escapeHtml(code || '')}</code>`;
};

function escapeHtml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

marked.setOptions({
  renderer,
  gfm: true,
  breaks: true,
});

// Enable KaTeX math rendering: $...$ for inline, $$...$$ for block.
// nonStandard: true allows $ adjacent to punctuation (e.g. "($x$)") which the standard
// mode skips due to its strict space/position requirements around delimiters.
marked.use(markedKatex({ throwOnError: false, output: 'html', nonStandard: true }));

/**
 * Converts literal \n and \t two-character escape sequences to real whitespace.
 * Some backends double-encode their JSON payloads so that a real newline arrives
 * as the two-character sequence backslash + n rather than a single newline char.
 * marked treats those two characters as prose, so paragraphs never break.
 * Code spans and fenced code blocks are left untouched so that intentional
 * escape-sequence examples (e.g. "use \\n to escape") are preserved.
 */
export function fixLiteralEscapes(text) {
  if (!text.includes('\\n') && !text.includes('\\t')) return text;
  const result = [];
  const protectedRe = /`{3}[\s\S]*?`{3}|`[^`\n]*`/g;
  let last = 0;
  let m;
  while ((m = protectedRe.exec(text)) !== null) {
    if (m.index > last) {
      result.push(text.slice(last, m.index).replace(/\\n/g, '\n').replace(/\\t/g, '\t'));
    }
    result.push(m[0]);
    last = m.index + m[0].length;
  }
  if (last < text.length) {
    result.push(text.slice(last).replace(/\\n/g, '\n').replace(/\\t/g, '\t'));
  }
  return result.join('');
}

/**
 * Converts \(...\) and \[...\] LaTeX math delimiters to $...$ and $$...$$
 * so marked-katex-extension can render them.
 * These forms are commonly output by LLMs and OCR models.
 * NOTE: \left( / \right) are NOT affected because the backslash there is
 * followed by letters (e.g. 'l' in 'left'), not directly by a bracket char.
 */
function convertAltMathDelimiters(text) {
  // \[...\] → $$...$$ (display math, may be multi-line)
  text = text.replace(/\\\[([\s\S]*?)\\\]/g, (_, inner) => `$$${inner}$$`);
  // \(...\) → $...$ (inline math)
  text = text.replace(/\\\(([\s\S]*?)\\\)/g, (_, inner) => `$${inner}$`);
  return text;
}


function wrapBareLaTeX(text) {
  const result = [];
  // Protect existing math ($...$, $$...$$) and code blocks (``` and `) from modification
  const protectedRe = /`{3}[\s\S]*?`{3}|`[^`\n]*`|\$\$[\s\S]*?\$\$|\$[^$\n]+\$/g;
  let last = 0;
  let m;
  while ((m = protectedRe.exec(text)) !== null) {
    if (m.index > last) result.push(_wrapLatexCmds(text.slice(last, m.index)));
    result.push(m[0]);
    last = m.index + m[0].length;
  }
  if (last < text.length) result.push(_wrapLatexCmds(text.slice(last)));
  return result.join('');
}

// LaTeX commands that ONLY appear in math mode — never in prose text.
// Presence of these in a line is a strong signal that the whole line is math.
const MATH_ONLY_CMDS_RE = /\\(?:frac|dfrac|tfrac|sum|int|oint|iint|iiint|prod|coprod|sqrt|binom|dbinom|tbinom|left|right|partial|nabla|infty|pm|mp|times|cdot|cdots|ldots|vdots|ddots|leq|geq|neq|approx|equiv|sim|simeq|propto|in|notin|subset|supset|subseteq|supseteq|cup|cap|bigcup|bigcap|forall|exists|nexists|emptyset|varnothing|lim|limsup|liminf|sin|cos|tan|cot|sec|csc|arcsin|arccos|arctan|log|ln|exp|det|deg|alpha|beta|gamma|delta|epsilon|varepsilon|zeta|eta|theta|vartheta|iota|kappa|lambda|mu|nu|xi|pi|varpi|rho|varrho|sigma|varsigma|tau|upsilon|phi|varphi|chi|psi|omega|Gamma|Delta|Theta|Lambda|Xi|Pi|Sigma|Upsilon|Phi|Psi|Omega)\b/;

/**
 * Wraps \cmd{...} sequences (with up to 3 levels of nested braces) in $...$.
 *
 * Enhanced: if a line contains math-only commands AND has no English prose words
 * (3+ consecutive letters not part of a LaTeX command name), the ENTIRE line is
 * wrapped as one math expression. This handles OCR-style compact expressions like
 * "(A_{n}=a_{0}\left[1+\frac{3}{4}\sum_{k=1}^{n}...]" which contain \left, \sum, etc.
 * that don't directly follow with braces and so wouldn't be caught by the fragment regex.
 */
function _wrapLatexCmds(text) {
  return text.replace(/[^\n]+/g, line => {
    if (!line.includes('\\')) return line;

    if (MATH_ONLY_CMDS_RE.test(line)) {
      // Strip all LaTeX command names (e.g. \frac → removed), then check for prose
      const stripped = line.replace(/\\[a-zA-Z]+/g, '');
      // Prose words: 3+ consecutive letters (not inside a LaTeX command name)
      const proseWords = stripped.match(/[a-zA-Z]{3,}/g) || [];
      if (proseWords.length === 0) {
        // Math-dense line — wrap the whole trimmed line as a single expression
        const trimmed = line.trim();
        const indent = line.slice(0, line.length - line.trimStart().length);
        return `${indent}$${trimmed}$`;
      }
    }

    // Fragment wrapping: wrap individual \cmd{...}{...} patterns
    return line.replace(
      /\\[a-zA-Z]+(?:\{(?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\})+/g,
      match => `$${match}$`,
    );
  });
}

const ALLOWED_HTML_TAGS = new Set([
  'a', 'abbr', 'b', 'blockquote', 'br', 'button', 'caption', 'cite', 'code', 'col', 'colgroup',
  'dd', 'del', 'details', 'dfn', 'div', 'dl', 'dt', 'em', 'figcaption', 'figure',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'input', 'ins', 'kbd', 'li', 'mark',
  'ol', 'p', 'pre', 'q', 'rp', 'rt', 'ruby', 's', 'samp', 'small', 'span', 'strong', 'sub',
  'summary', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'time', 'tr', 'u', 'ul',
  'var', 'wbr',
]);

const ALLOWED_MATHML_TAGS = new Set([
  'math', 'semantics', 'mrow', 'mi', 'mo', 'mn', 'msup', 'msub', 'msubsup', 'mfrac', 'msqrt',
  'mroot', 'mtext', 'mspace', 'mstyle', 'mtable', 'mtr', 'mtd', 'mover', 'munder', 'munderover',
  'mpadded', 'mphantom', 'menclose', 'mfenced', 'annotation',
]);

const ALLOWED_KATEX_SVG_TAGS = new Set([
  'svg', 'path', 'line', 'rect', 'circle', 'g', 'defs', 'clippath', 'polygon', 'polyline', 'ellipse',
]);

const DROP_SUBTREE_TAGS = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'form', 'link', 'meta', 'base',
  'noscript', 'template', 'textarea', 'title', 'applet', 'frame', 'frameset', 'noembed', 'xmp',
]);

const ALLOWED_ATTRS = new Set([
  'class', 'id', 'title', 'dir', 'lang', 'role', 'href', 'src', 'alt', 'target', 'rel',
  'colspan', 'rowspan', 'align', 'valign', 'width', 'height', 'start', 'reversed', 'open',
  'datetime', 'cite', 'loading', 'decoding', 'type', 'checked', 'disabled',
  'aria-label', 'aria-hidden', 'aria-expanded', 'aria-selected', 'aria-describedby', 'aria-labelledby',
]);

const ALLOWED_KATEX_ATTRS = new Set([
  'style', 'viewbox', 'preserveaspectratio', 'd', 'x', 'y', 'x1', 'y1', 'x2', 'y2',
  'cx', 'cy', 'r', 'rx', 'ry', 'points', 'fill', 'stroke', 'stroke-width', 'transform',
  'focusable', 'xmlns', 'encoding', 'display', 'mathvariant', 'stretchy', 'symmetric',
  'lspace', 'rspace', 'minsize', 'maxsize', 'fence', 'separator', 'accent', 'movablelimits',
  'columnalign', 'rowspacing', 'columnspacing', 'scriptlevel', 'displaystyle',
]);

function isSafeUrl(url, { allowDataImage = false, allowMailto = true } = {}) {
  if (typeof url !== 'string') return false;
  const trimmed = url.replace(/[\u0000-\u001f\u007f]+/g, '').trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('#')) return true;
  if (trimmed.startsWith('/')) return !trimmed.startsWith('//');
  if (allowDataImage && /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,[a-z0-9+/=\s]+$/i.test(trimmed)) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return true;
    if (allowMailto && parsed.protocol === 'mailto:') return true;
    return false;
  } catch {
    return false;
  }
}

function isSafeKatexStyle(style) {
  if (typeof style !== 'string') return false;
  return !/(?:expression\s*\(|javascript:|vbscript:|url\s*\(|@import|behavior\s*:|-moz-binding)/i.test(style);
}

function sanitizeNodeTree(root, inKatex = false, inCodeWrapper = false) {
  const children = Array.from(root.childNodes);
  for (const node of children) {
    if (node.nodeType === 8) {
      // Strip HTML comments
      node.remove();
      continue;
    }
    if (node.nodeType !== 1) continue;

    const tag = node.tagName.toLowerCase();
    const classList = typeof node.className === 'string' ? node.className.split(/\s+/) : [];
    const nodeInKatex = inKatex || classList.includes('katex') || classList.includes('katex-display');
    const nodeInCodeWrapper = inCodeWrapper || classList.includes('code-block-wrapper');

    const isAllowedSvg = nodeInKatex && ALLOWED_KATEX_SVG_TAGS.has(tag);
    const isAllowedMath = ALLOWED_MATHML_TAGS.has(tag);
    const isAllowedHtml = ALLOWED_HTML_TAGS.has(tag);

    if (DROP_SUBTREE_TAGS.has(tag) || (tag === 'svg' && !nodeInKatex)) {
      node.remove();
      continue;
    }

    if (!isAllowedHtml && !isAllowedMath && !isAllowedSvg) {
      // Unwrap unknown non-dangerous tags after sanitizing children
      sanitizeNodeTree(node, nodeInKatex, nodeInCodeWrapper);
      while (node.firstChild) {
        root.insertBefore(node.firstChild, node);
      }
      node.remove();
      continue;
    }

    // Restrict <button> to our code block copy buttons only
    if (tag === 'button' && !(nodeInCodeWrapper && classList.includes('copy-btn'))) {
      node.remove();
      continue;
    }

    // Restrict <input> to disabled GFM task-list checkboxes only
    if (tag === 'input') {
      if ((node.getAttribute('type') || '').toLowerCase() !== 'checkbox') {
        node.remove();
        continue;
      }
      node.setAttribute('disabled', '');
    }

    // Filter attributes against strict allowlist
    for (const attr of Array.from(node.attributes)) {
      const name = attr.name.toLowerCase();
      const value = attr.value;

      if (name.startsWith('on') || name === 'srcdoc' || name === 'formaction') {
        node.removeAttribute(attr.name);
        continue;
      }

      if (name === 'style') {
        if (!(nodeInKatex && isSafeKatexStyle(value))) {
          node.removeAttribute(attr.name);
        }
        continue;
      }

      const attrAllowed = ALLOWED_ATTRS.has(name) || ((nodeInKatex || isAllowedMath) && ALLOWED_KATEX_ATTRS.has(name));
      if (!attrAllowed) {
        node.removeAttribute(attr.name);
        continue;
      }

      if (name === 'href') {
        if (!isSafeUrl(value, { allowDataImage: false, allowMailto: true })) {
          node.removeAttribute(attr.name);
        }
      } else if (name === 'src') {
        if (!isSafeUrl(value, { allowDataImage: true, allowMailto: false })) {
          node.removeAttribute(attr.name);
        }
      }
    }

    if (tag === 'a' && (node.getAttribute('target') || '').toLowerCase() === '_blank') {
      const existing = (node.getAttribute('rel') || '').split(/\s+/).filter(Boolean);
      const tokens = new Set(existing.map(t => t.toLowerCase()));
      tokens.add('noopener');
      tokens.add('noreferrer');
      node.setAttribute('rel', [...tokens].join(' '));
    }

    sanitizeNodeTree(node, nodeInKatex, nodeInCodeWrapper);
  }
}

export function sanitizeHtml(html) {
  if (!html) return '';
  const input = String(html);
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const template = document.createElement('template');
    template.innerHTML = input;
    sanitizeNodeTree(template.content, false, false);
    return template.innerHTML;
  }
  // Fallback when DOM is unavailable
  return input
    .replace(/<(script|style|iframe|object|embed|form|link|meta|base)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<(script|style|iframe|object|embed|form|link|meta|base)\b[^>]*\/?>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|src)\s*=\s*(["'])\s*(?:javascript|vbscript|data:text\/html)[^"']*\2/gi, '$1=""');
}

export function renderMarkdown(text) {
  if (!text) return '';
  try {
    const s = fixLiteralEscapes(String(text));
    return sanitizeHtml(marked.parse(String(wrapBareLaTeX(convertAltMathDelimiters(s)))));
  } catch {
    return escapeHtml(String(text));
  }
}

// Some servers prefill <think> in the prompt and return only its closing tag.
// Only this compatibility path needs to distinguish protocol from Markdown examples.
function findImplicitThinkEnd(text) {
  if (!text.includes('</think>')) return -1;
  let fence = null;
  let fenceQuoteDepth = 0;
  let indentedCode = false;
  let canStartIndentedCode = true;
  for (let index = 0; index < text.length;) {
    if (index === 0 || text[index - 1] === '\n') {
      const end = text.indexOf('\n', index);
      const lineEnd = end === -1 ? text.length : end;
      const line = text.slice(index, lineEnd).replace(/\r$/, '');
      let fenceLine = line;
      if (fence) {
        for (let depth = 0; depth < fenceQuoteDepth; depth++) {
          const quote = fenceLine.match(/^ {0,3}>[ \t]?/);
          if (!quote) { fence = null; break; }
          fenceLine = fenceLine.slice(quote[0].length);
        }
      }
      if (fence) {
        const closing = fenceLine.match(/^ {0,3}(`+|~+)[ \t]*$/);
        if (closing && closing[1][0] === fence[0] && closing[1].length >= fence.length) fence = null;
        canStartIndentedCode = true;
        index = lineEnd + 1;
        continue;
      }
      const quotePrefix = line.match(/^(?: {0,3}>[ \t]?)+/)?.[0] || '';
      const opening = line.slice(quotePrefix.length).match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
      if (opening && (opening[1][0] !== '`' || !opening[2].includes('`'))) {
        fence = opening[1];
        fenceQuoteDepth = (quotePrefix.match(/>/g) || []).length;
        indentedCode = false;
        canStartIndentedCode = true;
        index = lineEnd + 1;
        continue;
      }
      // Unlike fenced code, indentation cannot interrupt an ordinary paragraph.
      if (!line.trim()) {
        canStartIndentedCode = true;
        index = lineEnd + 1;
        continue;
      }
      if (/^(?: {4}| {0,3}\t)/.test(line) && (canStartIndentedCode || indentedCode)) {
        indentedCode = true;
        index = lineEnd + 1;
        continue;
      }
      indentedCode = false;
      canStartIndentedCode = false;
    }
    if (text[index] === '\\') { index += 2; continue; }
    if (text[index] === '`') {
      const ticks = text.slice(index).match(/^`+/)[0];
      const runs = /`+/g;
      runs.lastIndex = index + ticks.length;
      let closing;
      while ((closing = runs.exec(text)) && closing[0].length !== ticks.length) { /* exact matching code-span delimiter */ }
      index = closing ? runs.lastIndex : index + ticks.length;
      continue;
    }
    if (text.startsWith('</think>', index)) return index;
    index++;
  }
  return -1;
}

/**
 * Splits text into think block content and main content.
 * Handles the streaming case where </think> may not have arrived yet.
 */
export function parseThinkStream(text) {
  if (!text) return { thinkText: '', mainText: '', inThink: false, thinkComplete: false };
  const openIdx = text.indexOf('<think>');
  const implicitEnd = findImplicitThinkEnd(text);
  if (implicitEnd !== -1 && (openIdx === -1 || implicitEnd < openIdx)) {
    const thinkText = text.slice(0, implicitEnd).trim();
    return { thinkText, mainText: text.slice(implicitEnd + 8).trimStart(), inThink: false, thinkComplete: thinkText.length > 0 };
  }
  if (openIdx === -1) {
    return { thinkText: '', mainText: text, inThink: false, thinkComplete: false };
  }
  const beforeThink = text.slice(0, openIdx);
  const afterOpen = text.slice(openIdx + 7); // '<think>'.length === 7
  const closeIdx = afterOpen.indexOf('</think>');
  if (closeIdx === -1) {
    // Still streaming inside <think>
    return { thinkText: afterOpen, mainText: beforeThink, inThink: true, thinkComplete: false };
  }
  const thinkContent = afterOpen.slice(0, closeIdx);
  // Trim leading newline/space from the text that follows </think>
  const afterClose = afterOpen.slice(closeIdx + 8).replace(/^\s+/, ''); // '</think>'.length === 8
  const trimmedThink = thinkContent.trim();
  return {
    // Empty/whitespace-only <think> blocks are treated as non-existent
    thinkText: trimmedThink,
    mainText: (beforeThink + afterClose).trim(),
    inThink: false,
    thinkComplete: trimmedThink.length > 0,
  };
}

export function attachCopyButtons(container) {
  container.querySelectorAll('.copy-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const wrapper = btn.closest('.code-block-wrapper');
      const pre = wrapper ? wrapper.querySelector('pre') : btn.nextElementSibling;
      const code = pre?.querySelector('code')?.textContent || '';
      const ok = await copyToClipboard(code);
      btn.textContent = ok ? 'Copied!' : 'Error';
      setTimeout(() => { btn.textContent = 'Copy'; }, 2000);
    });
  });
}
