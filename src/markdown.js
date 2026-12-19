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

renderer.table = function (header, body) {
  return `<div class="table-scroll-wrapper"><table>\n<thead>\n${header}</thead>\n${body ? `<tbody>${body}</tbody>` : ''}</table></div>\n`;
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

// LaTeX commands beginning with \n or \t that must NEVER be mangled by fixLiteralEscapes.
const LATEX_NT_CMD_RE = /^\\(?:nabla|natural|ne|near|nearrow|neg|neq|newline|nexists|ngeq|ngeqq|ngeqslant|ngtr|ni|nleftarrow|nLeftarrow|nleftrightarrow|nLeftrightarrow|nleq|nleqq|nleqslant|nless|nmid|noindent|nonumber|norm|normalsize|not|notag|notin|nparallel|nprec|npreceq|nrightarrow|nRightarrow|nshortmid|nshortparallel|nsim|nsubseteq|nsubseteqq|nsucc|nsucceq|nsupseteq|nsupseteqq|ntriangleleft|ntrianglelefteq|ntriangleright|ntrianglerighteq|nu|nvdash|nvDash|nVdash|nVDash|nwarrow|tab|tag|tan|tanh|tau|tbinom|text|textbf|textit|textrm|textsf|texttt|textnormal|textup|textsc|tfrac|therefore|theta|thickapprox|thicksim|tilde|times|tiny|to|top|triangle|triangledown|triangleleft|trianglelefteq|triangleq|triangleright|trianglerighteq|twoheadleftarrow|twoheadrightarrow)\b/;

// Display-level LaTeX math environments that models/papers often emit bare (without $ / \[).
const BARE_MATH_ENV_NAMES = 'equation\\*?|align\\*?|aligned|gather\\*?|gathered|multline\\*?|split|cases|dcases|rcases|[pbBvV]?matrix|smallmatrix|array|subarray|CD';
const BARE_MATH_ENV_RE = new RegExp(`\\\\begin\\{(${BARE_MATH_ENV_NAMES})\\}[\\s\\S]*?\\\\end\\{\\1\\}`, 'g');

function isOddBackslashRun(text, index) {
  let count = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) count++;
  return count % 2 === 1;
}

/**
 * Splits markdown into protected code spans/fences and unprotected prose segments.
 * Handles multi-backtick inline code spans (``...``) and both ``` and ~~~ fences.
 */
function mapOutsideCode(text, transform) {
  const codeRe = /(^|\n|\\n)( {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n {0,3}\3[ \t]*(?=\n|\\n|$)|$))|(`+)([^\n]*?)\4/g;
  const out = [];
  let last = 0;
  let m;
  while ((m = codeRe.exec(text)) !== null) {
    // Include leading delimiter (newline or literal \n) in prose before the fence
    const leadLen = m[1] ? m[1].length : 0;
    const matchStart = m.index + leadLen;
    if (matchStart > last) {
      out.push(transform(text.slice(last, matchStart)));
    }
    out.push(text.slice(matchStart, m.index + m[0].length));
    last = m.index + m[0].length;
  }
  if (last < text.length) {
    out.push(transform(text.slice(last)));
  }
  return out.join('');
}

/**
 * Applies `transform` only to segments outside code blocks, inline code,
 * math delimiters ($$...$$, $...$, \[...\], \(...\)), and bare math environments.
 * Optionally preserves trailing unclosed display math during streaming.
 */
function mapOutsideCodeAndMath(text, transform, { protectUnclosed = false } = {}) {
  return mapOutsideCode(text, (segment) => {
    const mathRe = new RegExp(
      [
        '\\$\\$[\\s\\S]*?\\$\\$',
        '(?<!\\\\)\\\\\\[[\\s\\S]*?(?<!\\\\)\\\\\\]',
        '(?<!\\\\)\\\\\\([\\s\\S]*?(?<!\\\\)\\\\\\)',
        `\\\\begin\\{(${BARE_MATH_ENV_NAMES})\\}[\\s\\S]*?\\\\end\\{\\1\\}`,
        '(?<!\\\\)\\$(?!\\$)(?:\\\\\\$|[^$\\n])+?(?<!\\\\)\\$',
      ].join('|'),
      'g',
    );
    const out = [];
    let last = 0;
    let m;
    while ((m = mathRe.exec(segment)) !== null) {
      if (m.index > last) out.push(transform(segment.slice(last, m.index)));
      out.push(m[0]);
      last = m.index + m[0].length;
    }
    if (last < segment.length) {
      const tail = segment.slice(last);
      if (protectUnclosed) {
        const unclosedMatch = tail.match(new RegExp(`\\$\\$|(?<!\\\\)\\\\\\[|\\\\begin\\{(?:${BARE_MATH_ENV_NAMES})\\}`));
        if (unclosedMatch) {
          if (unclosedMatch.index > 0) out.push(transform(tail.slice(0, unclosedMatch.index)));
          out.push(tail.slice(unclosedMatch.index));
          return out.join('');
        }
      }
      out.push(transform(tail));
    }
    return out.join('');
  });
}

function replaceProseLiteralEscapes(segment) {
  // Protect Windows drive paths (e.g. C:\new\test\table.txt) from \n/\t replacement.
  const winPathRe = /\b[A-Za-z]:\\[^\s"'`<>|]+/g;
  const parts = [];
  let last = 0;
  let wm;
  while ((wm = winPathRe.exec(segment)) !== null) {
    if (wm.index > last) parts.push(replaceEscapesInText(segment.slice(last, wm.index)));
    parts.push(wm[0]);
    last = wm.index + wm[0].length;
  }
  if (last < segment.length) parts.push(replaceEscapesInText(segment.slice(last)));
  return parts.join('');
}

function replaceEscapesInText(str) {
  let out = '';
  for (let i = 0; i < str.length;) {
    if (str[i] === '\\' && i + 1 < str.length) {
      const next = str[i + 1];
      if (next === '\\') {
        // Consume escaped backslash pair so \\n stays \\n rather than \ + newline.
        out += '\\\\';
        i += 2;
        continue;
      }
      if (next === 'n' || next === 't') {
        const rest = str.slice(i);
        // Preserve known LaTeX commands (\nabla, \neq, \theta, \times, \text, \tau, \to, ...)
        // as well as any bare \n...{ or \t...{ LaTeX macro with brace arguments.
        if (LATEX_NT_CMD_RE.test(rest) || /^\\[nt][a-zA-Z]+\{/.test(rest)) {
          const cmd = rest.match(/^\\[a-zA-Z]+/)[0];
          out += cmd;
          i += cmd.length;
          continue;
        }
        out += next === 'n' ? '\n' : '\t';
        i += 2;
        continue;
      }
    }
    out += str[i++];
  }
  return out;
}

/**
 * Converts literal \n and \t two-character escape sequences to real whitespace.
 * Some backends double-encode their JSON payloads so that a real newline arrives
 * as the two-character sequence backslash + n rather than a single newline char.
 * Code spans, fenced code blocks, LaTeX math regions, LaTeX commands (\nabla, \theta,
 * \times, \text, \neq, ...), and Windows file paths are preserved untouched.
 */
export function fixLiteralEscapes(text) {
  if (!text.includes('\\n') && !text.includes('\\t')) return text;
  return mapOutsideCodeAndMath(text, replaceProseLiteralEscapes);
}

/**
 * Replaces odd-backslash-delimited pairs like \[...\] or \(...\) inside a prose
 * segment without touching even-backslash escapes such as \\[4pt] in aligned blocks.
 */
function replaceBalancedAltDelimiters(segment, openChar, closeChar, wrapDelim) {
  let out = '';
  let i = 0;
  while (i < segment.length) {
    if (segment[i] === '\\' && segment[i + 1] === openChar && !isOddBackslashRun(segment, i)) {
      // Find matching closing \closeChar that is also not escaped by an extra backslash
      let closeIdx = -1;
      for (let j = i + 2; j < segment.length - 1; j++) {
        if (segment[j] === '\\' && segment[j + 1] === closeChar && !isOddBackslashRun(segment, j)) {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx !== -1) {
        const inner = segment.slice(i + 2, closeIdx);
        out += `${wrapDelim}${inner}${wrapDelim}`;
        i = closeIdx + 2;
        continue;
      }
    }
    out += segment[i++];
  }
  return out;
}

/**
 * Converts \(...\) and \[...\] LaTeX math delimiters to $...$ and $$...$$
 * so marked-katex-extension can render them.
 * Code blocks, inline code, and existing $...$/$$...$$ math are left untouched,
 * and escaped line breaks like \\[4pt] are never misread as \[.
 */
function convertAltMathDelimiters(text) {
  if (!text.includes('\\[') && !text.includes('\\(')) return text;
  return mapOutsideCode(text, (segment) => {
    const existingDollarRe = /\$\$[\s\S]*?\$\$|(?<!\\)\$(?!\$)(?:\\\$|[^$\n])+?(?<!\\)\$/g;
    const out = [];
    let last = 0;
    let m;
    while ((m = existingDollarRe.exec(segment)) !== null) {
      if (m.index > last) {
        let chunk = segment.slice(last, m.index);
        chunk = replaceBalancedAltDelimiters(chunk, '[', ']', '$$');
        chunk = replaceBalancedAltDelimiters(chunk, '(', ')', '$');
        out.push(chunk);
      }
      out.push(m[0]);
      last = m.index + m[0].length;
    }
    if (last < segment.length) {
      let chunk = segment.slice(last);
      chunk = replaceBalancedAltDelimiters(chunk, '[', ']', '$$');
      chunk = replaceBalancedAltDelimiters(chunk, '(', ')', '$');
      out.push(chunk);
    }
    return out.join('');
  });
}

function wrapBareLaTeX(text) {
  // First: wrap bare multi-line math environments (\begin{equation}...\end{equation}, etc.)
  // outside code and existing $ / \[ math blocks.
  const withEnvs = mapOutsideCode(text, (segment) => {
    const existingMathRe = /\$\$[\s\S]*?\$\$|(?<!\\)\$(?!\$)(?:\\\$|[^$\n])+?(?<!\\)\$/g;
    const out = [];
    let last = 0;
    let m;
    while ((m = existingMathRe.exec(segment)) !== null) {
      if (m.index > last) {
        out.push(segment.slice(last, m.index).replace(BARE_MATH_ENV_RE, (env) => `\n$$\n${env}\n$$\n`));
      }
      out.push(m[0]);
      last = m.index + m[0].length;
    }
    if (last < segment.length) {
      out.push(segment.slice(last).replace(BARE_MATH_ENV_RE, (env) => `\n$$\n${env}\n$$\n`));
    }
    return out.join('');
  });

  // Second: wrap remaining bare LaTeX fragments/OCR lines, while protecting
  // trailing unclosed display math during streaming so it doesn't flash red errors.
  return mapOutsideCodeAndMath(withEnvs, _wrapLatexCmds, { protectUnclosed: true });
}

// LaTeX commands that ONLY appear in math mode — never in prose text.
// Presence of these in a line is a strong signal that the whole line is math.
const MATH_ONLY_CMDS_RE = /\\(?:frac|dfrac|tfrac|sum|int|oint|iint|iiint|prod|coprod|sqrt|binom|dbinom|tbinom|left|right|partial|nabla|infty|pm|mp|times|cdot|cdots|ldots|vdots|ddots|leq|geq|neq|approx|equiv|sim|simeq|propto|in|notin|subset|supset|subseteq|supseteq|cup|cap|bigcup|bigcap|forall|exists|nexists|emptyset|varnothing|lim|limsup|liminf|sin|cos|tan|cot|sec|csc|arcsin|arccos|arctan|log|ln|exp|det|deg|alpha|beta|gamma|delta|epsilon|varepsilon|zeta|eta|theta|vartheta|iota|kappa|lambda|mu|nu|xi|pi|varpi|rho|varrho|sigma|varsigma|tau|upsilon|phi|varphi|chi|psi|omega|Gamma|Delta|Theta|Lambda|Xi|Pi|Sigma|Upsilon|Phi|Psi|Omega)\b/;
const CJK_PROSE_RE = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]{2,}/;
const BARE_MATH_EXPR_RE = /\\[a-zA-Z]+(?:\{(?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\})+(?:\s*[=<>+\-*/^_]\s*(?:\\[a-zA-Z]+(?:\{(?:[^{}]|\{[^{}]*\})*\})*|[a-zA-Z0-9().,]+))*|\\(?:frac|dfrac|tfrac|sum|int|prod|sqrt|partial|nabla|infty|pm|mp|times|cdot|leq|geq|neq|approx|equiv|sim|propto|in|notin|subset|supset|forall|exists|alpha|beta|gamma|delta|epsilon|varepsilon|zeta|eta|theta|vartheta|iota|kappa|lambda|mu|nu|xi|pi|rho|sigma|tau|phi|varphi|chi|psi|omega|Gamma|Delta|Theta|Lambda|Xi|Pi|Sigma|Upsilon|Phi|Psi|Omega)\b(?:[ \t]*(?:[=<>+\-*/^_,()[\]|]|\\[a-zA-Z]+(?:\{(?:[^{}]|\{[^{}]*\})*\})*|[0-9]+(?:\.[0-9]+)?|\b[a-zA-Z]\b))*/g;

/**
 * Wraps bare LaTeX expressions in $...$.
 * - If a line contains math-only commands and has no English/CJK prose, the
 *   entire line is wrapped (handles OCR-style equations without delimiters).
 * - Otherwise, only the math fragments inside the prose line are wrapped so
 *   surrounding English/Chinese prose stays normal text and wraps cleanly.
 */
function _wrapLatexCmds(text) {
  return text.replace(/[^\n]+/g, line => {
    if (!line.includes('\\')) return line;

    if (MATH_ONLY_CMDS_RE.test(line)) {
      // Strip all LaTeX command names (e.g. \frac → removed), then check for prose
      const stripped = line.replace(/\\[a-zA-Z]+/g, '');
      const proseWords = stripped.match(/[a-zA-Z]{3,}/g) || [];
      if (proseWords.length === 0 && !CJK_PROSE_RE.test(stripped)) {
        const trimmed = line.trim();
        const indent = line.slice(0, line.length - line.trimStart().length);
        return `${indent}$${trimmed}$`;
      }
    }

    // Fragment wrapping: wrap bare \cmd{...} and inline math-only symbol runs
    // without sweeping surrounding prose words or CJK characters into math mode.
    return line.replace(BARE_MATH_EXPR_RE, match => {
      const trimmed = match.trimEnd();
      const trailing = match.slice(trimmed.length);
      return `$${trimmed}$${trailing}`;
    });
  });
}

const CURRENCY_NUM_RE = /^\d[\d,]*(?:\.\d+)?(?:[kKmMbBtT])?(?=$|[\s,.;:!?，。；：！？、）)》】~～\-–—/到至和与或])/;
const MATH_OP_RE = /[=^_\\<>{}+*]/;
const GFM_TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$|^\s*\|\s*:?-{3,}:?\s*\|?\s*$/;

function escapeCurrencyInLine(line) {
  if (!line.includes('$')) return line;
  // Find all unescaped single-$ positions outside inline code spans
  const positions = [];
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '`') {
      const ticks = line.slice(i).match(/^`+/)[0];
      const end = line.indexOf(ticks, i + ticks.length);
      i = end !== -1 ? end + ticks.length - 1 : i + ticks.length - 1;
      continue;
    }
    if (line[i] === '$' && !isOddBackslashRun(line, i)) {
      if (line[i + 1] === '$') { i++; continue; } // skip $$
      positions.push(i);
    }
  }
  if (positions.length < 2) return line;

  const toEscape = new Set();
  for (let idx = 0; idx < positions.length - 1; idx++) {
    const start = positions[idx];
    const next = positions[idx + 1];
    const afterStart = line.slice(start + 1);
    if (!CURRENCY_NUM_RE.test(afterStart)) {
      // Looks like normal opening $ — pair it with `next` and skip `next`
      idx++;
      continue;
    }
    const between = line.slice(start + 1, next);
    if (MATH_OP_RE.test(between)) {
      // Genuine math starting with a number, e.g. $1 + 2 = 3$ or $0 \le x$
      idx++;
      continue;
    }
    const nextFollowsDigit = /^\d/.test(line.slice(next + 1));
    const endsWithSeparator = /[\s\u4e00-\u9fff\-–—~～/到至和与或]$/.test(between);
    const hasProseWords = /[a-zA-Z]{2,}\s+[a-zA-Z]{2,}|[\u4e00-\u9fff]/.test(between);
    if (nextFollowsDigit || endsWithSeparator || hasProseWords) {
      toEscape.add(start);
      // Do NOT consume `next`: it may itself be another currency ($200) or real math ($x+y$)
    } else {
      idx++;
    }
  }

  if (toEscape.size === 0) return line;
  let out = '';
  let last = 0;
  for (const pos of toEscape) {
    out += line.slice(last, pos) + '&#36;';
    last = pos + 1;
  }
  return out + line.slice(last);
}

function escapePipesInTableRowMath(line) {
  if (!line.includes('$') || !line.includes('|')) return line;
  // Replace \| -> \Vert and bare | -> \vert inside inline $...$ spans so GFM tables
  // don't split columns on absolute values ($|x|$) or degrade norms ($\|x\|_2$).
  return mapOutsideCode(line, (seg) => seg.replace(/(?<!\\)\$(?!\$)((?:\\\$|[^$\n])+?)(?<!\\)\$/g, (_, inner) => {
    if (!inner.includes('|')) return `$${inner}$`;
    // Preserve column specs inside \begin{array}{...}
    const fixed = inner.replace(/(\\begin\{array\}\{[^{}]*\})|(\\*)\|/g, (m, arraySpec, slashes) => {
      if (arraySpec) return arraySpec;
      const n = slashes ? slashes.length : 0;
      if (n % 2 === 1) {
        return `${slashes.slice(0, -1)}\\Vert `;
      }
      return `${slashes || ''}\\vert `;
    });
    return `$${fixed}$`;
  }));
}

/**
 * Protects currency amounts ($100 to $200) from nonStandard KaTeX matching, and
 * escapes | / \| inside inline math on GFM table rows so table parsing won't break them.
 */
function protectCurrencyAndTableMath(text) {
  return mapOutsideCode(text, (segment) => {
    // Keep $$...$$ display blocks untouched; only process prose/table lines around them.
    const blockRe = /\$\$[\s\S]*?\$\$/g;
    const out = [];
    let last = 0;
    let m;
    const processChunk = (chunk) => {
      const lines = chunk.split('\n');
      // Identify lines belonging to GFM tables (header + body rows around a separator line)
      const isTableRow = new Array(lines.length).fill(false);
      for (let i = 1; i < lines.length; i++) {
        if (GFM_TABLE_SEP_RE.test(lines[i]) && lines[i - 1].includes('|')) {
          isTableRow[i - 1] = true;
          for (let j = i + 1; j < lines.length && lines[j].trim() && lines[j].includes('|'); j++) {
            isTableRow[j] = true;
          }
        }
      }
      return lines.map((line, idx) => {
        let next = escapeCurrencyInLine(line);
        if (isTableRow[idx]) next = escapePipesInTableRowMath(next);
        return next;
      }).join('\n');
    };
    while ((m = blockRe.exec(segment)) !== null) {
      if (m.index > last) out.push(processChunk(segment.slice(last, m.index)));
      out.push(m[0]);
      last = m.index + m[0].length;
    }
    if (last < segment.length) out.push(processChunk(segment.slice(last)));
    return out.join('');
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
    const prepared = protectCurrencyAndTableMath(wrapBareLaTeX(convertAltMathDelimiters(s)));
    return sanitizeHtml(marked.parse(String(prepared)));
  } catch {
    return escapeHtml(String(text));
  }
}

// Finds an unescaped protocol tag (<think> or </think>) outside fenced code,
// indented code blocks, inline code spans, and backslash escapes.
function findUnescapedTag(text, tag, startIndex = 0) {
  if (!text.includes(tag, startIndex)) return -1;
  let fence = null;
  let fenceQuoteDepth = 0;
  let indentedCode = false;
  let canStartIndentedCode = true;
  for (let index = startIndex; index < text.length;) {
    if (index === startIndex || text[index - 1] === '\n') {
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
    if (text.startsWith(tag, index)) return index;
    index++;
  }
  return -1;
}

/**
 * Splits text into think block content and main content.
 * Handles streaming unclosed <think>, implicit </think> (prefilled prompt),
 * multiple interleaved <think>...</think> segments, and ignores tags inside code blocks.
 */
export function parseThinkStream(text) {
  if (!text) return { thinkText: '', mainText: '', inThink: false, thinkComplete: false };
  const openIdx = findUnescapedTag(text, '<think>', 0);
  const implicitEnd = findUnescapedTag(text, '</think>', 0);
  if (implicitEnd !== -1 && (openIdx === -1 || implicitEnd < openIdx)) {
    const thinkText = text.slice(0, implicitEnd).trim();
    const rest = text.slice(implicitEnd + 8).trimStart();
    // Check if there are additional <think> blocks in the remainder
    if (findUnescapedTag(rest, '<think>', 0) !== -1) {
      const tail = parseThinkStream(rest);
      const combinedThink = [thinkText, tail.thinkText].filter(Boolean).join('\n\n');
      return {
        thinkText: combinedThink,
        mainText: tail.mainText,
        inThink: tail.inThink,
        thinkComplete: !tail.inThink && combinedThink.length > 0,
      };
    }
    return { thinkText, mainText: rest, inThink: false, thinkComplete: thinkText.length > 0 };
  }
  if (openIdx === -1) {
    return { thinkText: '', mainText: text, inThink: false, thinkComplete: false };
  }

  const thinkParts = [];
  let mainOut = '';
  let cursor = 0;
  let inThink = false;

  while (cursor < text.length) {
    const nextOpen = cursor === 0 ? openIdx : findUnescapedTag(text, '<think>', cursor);
    if (nextOpen === -1) {
      mainOut += text.slice(cursor);
      break;
    }
    mainOut += text.slice(cursor, nextOpen);
    const contentStart = nextOpen + 7; // '<think>'.length === 7
    const closeIdx = findUnescapedTag(text, '</think>', contentStart);
    if (closeIdx === -1) {
      const partial = text.slice(contentStart);
      if (thinkParts.length > 0) {
        thinkParts.push(partial);
      } else {
        // Preserve raw streaming think text on single open block
        return { thinkText: partial, mainText: mainOut, inThink: true, thinkComplete: false };
      }
      inThink = true;
      break;
    }
    const block = text.slice(contentStart, closeIdx).trim();
    if (block) thinkParts.push(block);
    cursor = closeIdx + 8; // '</think>'.length === 8
    // Trim leading whitespace right after </think> when mainOut has no text yet
    if (!mainOut) {
      while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
    }
  }

  const thinkText = thinkParts.join('\n\n');
  return {
    thinkText,
    mainText: inThink ? mainOut : mainOut.trim(),
    inThink,
    thinkComplete: !inThink && thinkText.length > 0,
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
