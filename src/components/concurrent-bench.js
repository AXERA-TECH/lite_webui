import { store } from '../store.js';
import { icon } from '../icons.js';
import { renderMarkdown, parseThinkStream, attachCopyButtons } from '../markdown.js';
import { copyToClipboard } from '../clipboard.js';
import {
  PRESET_PACKS,
  DEFAULT_PRESET_ID,
  DEFAULT_SHARED_RAG_DOC,
  DEFAULT_BROADCAST_PROMPT,
  getPresetPack,
  buildPackSlots,
  estimateSharedDocTokens,
  parseImportedPrompts,
} from '../concurrent-presets.js';
import {
  resolveConcurrentTransport,
  probeLocalRelay,
  detectServerSlots,
  createSlotState,
  computeSlotMetrics,
  computeAggregateMetrics,
  runConcurrentBatch,
  buildReportJson,
  buildReportCsv,
} from '../concurrent-api.js';

const CONCURRENCY_PRESETS = [1, 4, 8, 16];
const MAX_TOKENS_OPTIONS = [null, 512, 1024, 2048, 4096, 8192];
const HUD_THROTTLE_MS = 100; // 10 Hz HUD updates
const TILE_MD_THROTTLE_MS = 280; // Per-tile Markdown + KaTeX throttle during streaming
const FRAME_MD_BUDGET_MS = 10; // Keep each rAF well under 16.6 ms (60 FPS, zero UI freeze)
const HEAVY_TILE_CHAR_THRESHOLD = 400; // Tiles above this size count toward per-frame cap
const MAX_HEAVY_TILES_PER_FRAME = 2; // At most 2 heavy parses/frame (<8 slots), 1/frame (>=8 slots)
const STREAMING_MD_TAIL_CHARS = 1400; // O(1) tail window for streaming multi-card tiles (>=4 slots)
const DONE_TILE_MAX_CHARS = 2400; // Cap giant completed cards in dense grids (>=8 slots); click opens full modal

/**
 * Slices the trailing window of a long Markdown string while preserving any open
 * fenced code block (``` / ~~~) or display math ($$) block so streaming KaTeX + hljs
 * stays O(1) and visually clean even for 5,000+ token generations.
 */
function sliceMarkdownTail(text, maxChars) {
  if (!text || text.length <= maxChars) return { text, truncated: false };
  let cut = text.length - maxChars;
  // Prefer a clean paragraph break, then line break, within the first 280 chars of the slice
  const paraIdx = text.indexOf('\n\n', cut);
  if (paraIdx !== -1 && paraIdx - cut <= 280) {
    cut = paraIdx + 2;
  } else {
    const nlIdx = text.indexOf('\n', cut);
    if (nlIdx !== -1 && nlIdx - cut <= 160) {
      cut = nlIdx + 1;
    }
  }
  const omitted = text.slice(0, cut);
  let tail = text.slice(cut);

  // Detect whether the cut point falls inside an unclosed fenced code block
  let openFence = null;
  const fenceRe = /^[ \t]{0,3}(`{3,}|~{3,})([^\n]*)$/gm;
  let m;
  while ((m = fenceRe.exec(omitted)) !== null) {
    const marker = m[1];
    const info = (m[2] || '').trim();
    if (!openFence) {
      openFence = `${marker}${info}`;
    } else if (marker[0] === openFence[0] && marker.length >= (openFence.match(/^(`+|~+)/)?.[0].length || 3) && !info) {
      openFence = null;
    }
  }
  if (openFence) {
    tail = `${openFence}\n${tail}`;
  } else {
    // Check if an unclosed $$ display-math delimiter was opened in the omitted prefix
    const dollarPairs = omitted.match(/(?<!\\)\$\$/g);
    if (dollarPairs && dollarPairs.length % 2 === 1) {
      tail = `$$\n${tail}`;
    }
  }
  return { text: tail, truncated: true };
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatTpsNum(val) {
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) return '—';
  return num >= 100 ? num.toFixed(1) : num.toFixed(1);
}

function formatMs(val) {
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) return '—';
  if (num < 1000) return `${Math.round(num)} ms`;
  return `${(num / 1000).toFixed(2)} s`;
}

function formatSeconds(ms) {
  const num = Number(ms);
  if (!Number.isFinite(num) || num <= 0) return '0.00 s';
  return `${(num / 1000).toFixed(2)} s`;
}

function gridColsClass(count) {
  if (count <= 1) return 'grid grid-cols-1 gap-3';
  if (count <= 4) return 'grid grid-cols-1 md:grid-cols-2 gap-3';
  if (count <= 8) return 'grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3';
  return 'grid grid-cols-2 md:grid-cols-4 gap-2.5';
}

function tileBodyHeightClass(count) {
  if (count <= 1) return 'h-96';
  if (count <= 4) return 'h-64';
  if (count <= 8) return 'h-52';
  return 'h-40';
}

function statusBadgeMeta(status) {
  switch (status) {
    case 'prefill':
      return {
        label: 'Prefill',
        cls: 'bg-amber-500/15 text-amber-600 dark:text-amber-300 border-amber-500/30',
        dot: 'bg-amber-500 animate-pulse',
      };
    case 'streaming':
      return {
        label: '生成中',
        cls: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-300 border-emerald-500/30',
        dot: 'bg-emerald-500 animate-pulse',
      };
    case 'done':
      return {
        label: '完成',
        cls: 'bg-blue-500/15 text-blue-600 dark:text-blue-300 border-blue-500/30',
        dot: 'bg-blue-500',
      };
    case 'error':
      return {
        label: '异常',
        cls: 'bg-rose-500/15 text-rose-600 dark:text-rose-300 border-rose-500/30',
        dot: 'bg-rose-500',
      };
    case 'aborted':
      return {
        label: '已停止',
        cls: 'bg-[var(--c-hi)] text-[var(--c-tx3)] border-[var(--c-bd)]',
        dot: 'bg-slate-400',
      };
    default:
      return {
        label: '等待',
        cls: 'bg-[var(--c-hi)] text-[var(--c-tx3)] border-[var(--c-bd)]',
        dot: 'bg-slate-400/70',
      };
  }
}

export function pickDefaultConcurrencyForSlots(serverSlots) {
  const n = Number(serverSlots);
  if (!Number.isFinite(n) || n < 1) return 4;
  if (n >= 16) return 16;
  if (n >= 8) return 8;
  if (n >= 4) return 4;
  return 1;
}

export function computeLadderSteps(selectedConcurrency, serverSlots = null) {
  const sel = Math.min(16, Math.max(1, Math.round(Number(selectedConcurrency) || 16)));
  const effectiveSel = sel === 1 ? 16 : sel;
  const maxAllowed = (Number.isFinite(serverSlots) && serverSlots > 0)
    ? Math.min(effectiveSel, serverSlots)
    : effectiveSel;
  const steps = CONCURRENCY_PRESETS.filter((n) => n <= maxAllowed);
  return steps.length > 0 ? steps : [1];
}

export class ConcurrentBench {
  constructor({ getModel, getApiConfig, onRefreshModels = null, cooldownMs = 800, fetchImpl = null } = {}) {
    this._getModel = getModel || (() => store.getCurrentModel(this._apiConfig().baseUrl));
    this._getApiConfig = getApiConfig || null;
    this._onRefreshModels = onRefreshModels;
    this._cooldownMs = cooldownMs;
    this._fetchImpl = fetchImpl;

    this.el = null;
    this._detailModalEl = null;
    this._editorModalEl = null;

    // Config state
    const launch = this._readInitialLaunch();
    this._concurrency = launch.parallel ?? 4;
    this._userLockedConcurrency = launch.parallel !== null;
    this._presetId = DEFAULT_PRESET_ID;
    this._maxTokens = null; // null = 不限（让所有业务完整输出）
    this._thinking = 'off';

    // Editable pack state
    this._sharedDocument = DEFAULT_SHARED_RAG_DOC;
    this._sharedDocExpanded = false;
    this._broadcastPrompt = DEFAULT_BROADCAST_PROMPT;
    this._diversePerspectives = true;
    this._customSlotsByPack = new Map();

    // Runtime & transport state
    this._localRelayAvailable = Boolean(import.meta.env?.DEV);
    this._probedLocalRelay = false;
    this._probePromise = null;
    this._activeTransport = null;
    this._detectedServerSlots = null;
    this._detectedSlotCtx = null;
    this._lastProbedBaseUrl = '';

    // Execution state
    this._running = false;
    this._ladderActive = false;
    this._ladderStatusText = '';
    this._abortController = null;
    this._cooldownTimer = null;
    this._cooldownReject = null;
    this._hudTickTimer = null;

    this._slots = [];
    this._runMeta = null;
    this._lastRunResult = null;
    this._ladderRuns = [];

    // 60 FPS / 10 Hz render scheduling (time-budgeted round-robin Markdown)
    this._tileRefs = [];
    this._rafId = null;
    this._pendingHudForce = false;
    this._lastHudRenderMs = 0;
    this._mdCursor = 0;

    // Bound modal keyboard listener
    this._onKeyDown = (e) => {
      if (e.key === 'Escape') {
        if (this._detailModalEl) this.closeSlotDetail();
        else if (this._editorModalEl) this.closePromptEditor();
      }
    };
  }

  _fetch() {
    return this._fetchImpl || globalThis.fetch;
  }

  _apiConfig() {
    if (this._getApiConfig) return this._getApiConfig();
    const ep = store.getActiveEndpoint();
    const settings = store.getSettings();
    return {
      baseUrl: ep?.baseUrl || settings.baseUrl,
      apiKey: ep?.apiKey ?? settings.apiKey,
    };
  }

  _readInitialLaunch() {
    const saved = store.getConcurrentLaunchConfig();
    let urlParallel = null;
    try {
      const params = new URLSearchParams(window.location.search);
      const p = Number(params.get('parallel'));
      if (Number.isFinite(p) && p >= 1) urlParallel = Math.min(16, Math.max(1, Math.round(p)));
    } catch {}
    return {
      parallel: urlParallel ?? saved.parallel,
      relayUrl: saved.relayUrl,
    };
  }

  _resolveTransport() {
    const cfg = this._apiConfig();
    const settings = store.getSettings();
    let explicitRelay = store.getConcurrentRelayUrl();
    try {
      const fromUrl = new URLSearchParams(window.location.search).get('relay');
      if (fromUrl) explicitRelay = fromUrl;
    } catch {}

    return resolveConcurrentTransport({
      explicitRelayUrl: explicitRelay,
      deviceMetricsUrl: settings.deviceMetricsUrl,
      localRelayAvailable: this._localRelayAvailable,
      baseUrl: cfg.baseUrl,
    });
  }

  _buildCurrentSlotSpecs(count = this._concurrency) {
    const settings = store.getSettings();
    const customSlots = this._customSlotsByPack.get(this._presetId) || null;
    return buildPackSlots(this._presetId, count, {
      customSlots,
      sharedDocument: this._sharedDocument,
      broadcastPrompt: this._broadcastPrompt,
      diversePerspectives: this._diversePerspectives,
      systemPrompt: settings.systemPrompt,
    });
  }

  render() {
    this.el = document.createElement('div');
    this.el.id = 'concurrent-bench';
    this.el.className = 'flex flex-col flex-1 min-h-0 h-full overflow-hidden bg-[var(--c-bg)] text-[var(--c-tx)]';
    this.el.innerHTML = this._shellTemplate();

    this._activeTransport = this._resolveTransport().primary;
    this._slots = this._buildCurrentSlotSpecs().map((spec, i) => createSlotState(spec, i));
    this._bindEvents();
    this._syncControls();
    this._renderNotices();
    this._renderPackExtras();
    this._renderHud(true);
    this._rebuildGrid();
    this._renderLadderPanel();

    document.addEventListener('keydown', this._onKeyDown);
    return this.el;
  }

  _shellTemplate() {
    const packOptions = PRESET_PACKS.map((p) =>
      `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`,
    ).join('');

    const maxTokOptions = MAX_TOKENS_OPTIONS.map((v) =>
      v === null
        ? '<option value="">不限</option>'
        : `<option value="${v}">${v}</option>`,
    ).join('');

    return `
      <!-- Control Bar -->
      <div class="border-b border-[var(--c-bd)] bg-[var(--c-card)] px-4 py-2.5 flex-shrink-0 space-y-2">
        <!-- Row 1: Concurrency, Server Slots, Preset, Transport -->
        <div class="flex flex-wrap items-center gap-2.5">
          <div class="flex items-center gap-1.5">
            <span class="text-[11px] font-medium text-[var(--c-tx3)] shrink-0">并发数</span>
            <div class="inline-flex items-center rounded-lg border border-[var(--c-bd)] bg-[var(--c-sf)] p-0.5" id="cb-concurrency-pills">
              ${CONCURRENCY_PRESETS.map((n) => `
                <button type="button" data-concurrency="${n}"
                  class="cb-conc-pill px-2.5 py-0.5 text-[12px] font-mono font-medium rounded-md transition-all">
                  ${n}
                </button>
              `).join('')}
            </div>
            <input type="number" id="cb-concurrency-input" min="1" max="16" value="${this._concurrency}"
              aria-label="自定义并发数"
              class="w-12 px-1.5 py-1 text-[12px] font-mono text-center rounded-lg border border-[var(--c-bd)] bg-[var(--c-bg)] text-[var(--c-tx)] focus:outline-none focus:border-[var(--c-bd-hi)]" />
          </div>

          <div id="cb-server-slots-pill"
            class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-[var(--c-bd)] bg-[var(--c-bg)] text-[11px] font-mono text-[var(--c-tx2)]"
            title="自动探测 GET /slots">
            <span class="w-1.5 h-1.5 rounded-full bg-slate-400" id="cb-slots-dot"></span>
            <span id="cb-slots-text">服务端槽位: 检测中</span>
            <button type="button" id="cb-slots-refresh" class="text-[var(--c-tx3)] hover:text-[var(--c-tx)] transition-colors ml-0.5" title="重新探测 /slots" aria-label="重新探测服务端槽位">
              ${icon('refresh', 'w-3 h-3')}
            </button>
          </div>

          <div class="flex items-center gap-1.5 flex-1 min-w-[220px] max-w-md">
            <select id="cb-preset-select" aria-label="预设场景包"
              class="flex-1 min-w-0 px-2.5 py-1 text-[12px] rounded-lg border border-[var(--c-bd)] bg-[var(--c-bg)] text-[var(--c-tx)] focus:outline-none focus:border-[var(--c-bd-hi)]">
              ${packOptions}
            </select>
            <button type="button" id="cb-edit-prompts-btn"
              class="shrink-0 inline-flex items-center gap-1 px-2.5 py-1 text-[12px] rounded-lg border border-[var(--c-bd)] bg-[var(--c-bg)] text-[var(--c-tx2)] hover:text-[var(--c-tx)] hover:bg-[var(--c-hi)] transition-colors">
              ${icon('edit', 'w-3.5 h-3.5')}
              <span>编辑/预览 Prompt</span>
            </button>
          </div>

          <div id="cb-transport-pill"
            class="ml-auto inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-[var(--c-bd)] bg-[var(--c-bg)] text-[11px] font-medium text-[var(--c-tx2)]"
            title="">
            <span id="cb-transport-dot" class="w-2 h-2 rounded-full bg-emerald-500 shrink-0"></span>
            <span id="cb-transport-label">多路复用中继 (真 16 并发)</span>
          </div>
        </div>

        <!-- Row 2: Params & Action Buttons -->
        <div class="flex flex-wrap items-center gap-2.5 pt-0.5">
          <div class="flex flex-wrap items-center gap-2 text-[12px]">
            <label class="inline-flex items-center gap-1.5 text-[var(--c-tx3)]">
              <span class="text-[11px]">Max Tokens</span>
              <select id="cb-max-tokens" aria-label="Max Tokens"
                class="px-2 py-1 text-[12px] font-mono rounded-lg border border-[var(--c-bd)] bg-[var(--c-bg)] text-[var(--c-tx)] focus:outline-none focus:border-[var(--c-bd-hi)]">
                ${maxTokOptions}
              </select>
            </label>

            <div class="inline-flex items-center gap-1.5">
              <span class="text-[11px] text-[var(--c-tx3)]">思考</span>
              <div class="inline-flex items-center rounded-lg border border-[var(--c-bd)] bg-[var(--c-sf)] p-0.5" id="cb-thinking-toggle">
                <button type="button" data-thinking="off" class="cb-think-btn px-2 py-0.5 text-[11px] rounded-md transition-all">关</button>
                <button type="button" data-thinking="on" class="cb-think-btn px-2 py-0.5 text-[11px] rounded-md transition-all">开</button>
              </div>
            </div>

            <span id="cb-pack-badge" class="hidden sm:inline-flex items-center px-2 py-0.5 rounded-md text-[10px] font-medium bg-[var(--c-hi)] text-[var(--c-tx2)]"></span>
          </div>

          <div class="flex flex-wrap items-center gap-2 ml-auto">
            <button type="button" id="cb-run-btn"
              class="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-[12px] font-semibold bg-blue-600 hover:bg-blue-700 active:bg-blue-800 text-white shadow-sm transition-all disabled:opacity-50 disabled:cursor-not-allowed">
              ${icon('play', 'w-3.5 h-3.5')}
              <span>一键并发开跑</span>
            </button>

            <button type="button" id="cb-ladder-btn"
              class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-[12px] font-medium border border-blue-500/40 bg-blue-500/10 text-blue-600 dark:text-blue-300 hover:bg-blue-500/20 transition-all disabled:opacity-50 disabled:cursor-not-allowed">
              ${icon('barChart', 'w-3.5 h-3.5')}
              <span id="cb-ladder-label">阶梯压测 (1→4→8→16)</span>
            </button>

            <button type="button" id="cb-stop-btn" disabled
              class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-[12px] font-medium border border-rose-500/40 bg-rose-500/10 text-rose-600 dark:text-rose-300 hover:bg-rose-500/20 transition-all disabled:opacity-40 disabled:cursor-not-allowed">
              ${icon('stop', 'w-3 h-3')}
              <span>停止</span>
            </button>

            <div class="inline-flex items-center rounded-xl border border-[var(--c-bd)] bg-[var(--c-bg)] overflow-hidden">
              <button type="button" id="cb-clear-btn"
                class="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium text-[var(--c-tx2)] hover:text-[var(--c-tx)] hover:bg-[var(--c-hi)] transition-colors disabled:opacity-40 disabled:cursor-not-allowed border-r border-[var(--c-bd)]"
                title="清空当前全部卡片输出与测速数据（保留 Prompt 与配置）">
                ${icon('trash', 'w-3 h-3')}
                <span>清空</span>
              </button>
              <button type="button" id="cb-reset-btn"
                class="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium text-[var(--c-tx2)] hover:text-[var(--c-tx)] hover:bg-[var(--c-hi)] transition-colors disabled:opacity-40 disabled:cursor-not-allowed border-r border-[var(--c-bd)]"
                title="重置全部参数与自定义 Prompt 回默认状态并清空结果">
                <span>重置</span>
              </button>
              <button type="button" id="cb-refresh-btn"
                class="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium text-[var(--c-tx2)] hover:text-[var(--c-tx)] hover:bg-[var(--c-hi)] transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                title="刷新服务端模型列表、/slots 槽位数与中继状态">
                ${icon('refresh', 'w-3 h-3')}
                <span>刷新</span>
              </button>
            </div>

            <div class="inline-flex items-center rounded-xl border border-[var(--c-bd)] bg-[var(--c-bg)] overflow-hidden">
              <button type="button" id="cb-export-json-btn" disabled
                class="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium text-[var(--c-tx2)] hover:text-[var(--c-tx)] hover:bg-[var(--c-hi)] transition-colors disabled:opacity-40 disabled:cursor-not-allowed border-r border-[var(--c-bd)]"
                title="导出完整 JSON 基准报告">
                ${icon('download', 'w-3 h-3')}
                <span>JSON</span>
              </button>
              <button type="button" id="cb-export-csv-btn" disabled
                class="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium text-[var(--c-tx2)] hover:text-[var(--c-tx)] hover:bg-[var(--c-hi)] transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                title="导出 CSV 表格报告">
                <span>CSV</span>
              </button>
            </div>
          </div>
        </div>

        <!-- Contextual Notices (Direct >6 warning, Slot overflow hint, Missing model) -->
        <div id="cb-notices" class="space-y-1.5 empty:hidden"></div>

        <!-- Pack-specific Extras (Shared RAG Document / Broadcast Editor) -->
        <div id="cb-pack-extras" class="empty:hidden"></div>
      </div>

      <!-- Live Hero Metrics HUD -->
      <div class="px-4 pt-3 pb-2 flex-shrink-0">
        <div class="grid grid-cols-2 lg:grid-cols-4 gap-2.5" id="cb-hud">
          <!-- Hero 1: Server-Backed Concurrent Decode Aggregate TPS -->
          <div class="rounded-xl border border-[var(--c-bd)] bg-[var(--c-card)] px-3.5 py-2.5 flex flex-col justify-between">
            <div class="flex items-center justify-between gap-2">
              <span class="text-[11px] font-medium text-[var(--c-tx3)]">聚合总吞吐 (Decode 均速×路数)</span>
              <span class="text-blue-500">${icon('zap', 'w-3.5 h-3.5')}</span>
            </div>
            <div class="mt-1 flex items-baseline gap-1.5">
              <span id="cb-hud-agg-tps" class="text-2xl font-bold font-mono tracking-tight text-[var(--c-tx)] tabular-nums">—</span>
              <span class="text-[11px] font-mono text-[var(--c-tx3)]">tok/s</span>
            </div>
            <div id="cb-hud-instant-tps" class="mt-0.5 text-[11px] font-mono text-[var(--c-tx3)] truncate">端到端有效: — · 实时瞬时: —</div>
          </div>

          <!-- Hero 2: Avg Per-User TPS -->
          <div class="rounded-xl border border-[var(--c-bd)] bg-[var(--c-card)] px-3.5 py-2.5 flex flex-col justify-between">
            <div class="flex items-center justify-between gap-2">
              <span class="text-[11px] font-medium text-[var(--c-tx3)]">单路平均速度 (Avg/User)</span>
              <span class="text-emerald-500">${icon('gauge', 'w-3.5 h-3.5')}</span>
            </div>
            <div class="mt-1 flex items-baseline gap-1.5">
              <span id="cb-hud-avg-tps" class="text-2xl font-bold font-mono tracking-tight text-[var(--c-tx)] tabular-nums">—</span>
              <span class="text-[11px] font-mono text-[var(--c-tx3)]">tok/s</span>
            </div>
            <div id="cb-hud-avg-sub" class="mt-0.5 text-[11px] font-mono text-[var(--c-tx3)] truncate">来源: 等待运行</div>
          </div>

          <!-- Hero 3: TTFT P50 & P95 -->
          <div class="rounded-xl border border-[var(--c-bd)] bg-[var(--c-card)] px-3.5 py-2.5 flex flex-col justify-between">
            <div class="flex items-center justify-between gap-2">
              <span class="text-[11px] font-medium text-[var(--c-tx3)]">首字延迟 TTFT</span>
              <span class="text-amber-500">${icon('clock', 'w-3.5 h-3.5')}</span>
            </div>
            <div class="mt-1 flex items-baseline gap-2">
              <span class="text-[11px] font-mono text-[var(--c-tx3)]">P50</span>
              <span id="cb-hud-ttft-p50" class="text-xl font-bold font-mono tracking-tight text-[var(--c-tx)] tabular-nums">—</span>
            </div>
            <div id="cb-hud-ttft-p95" class="mt-0.5 text-[11px] font-mono text-[var(--c-tx3)] truncate">P95: —</div>
          </div>

          <!-- Hero 4: Progress & Totals -->
          <div class="rounded-xl border border-[var(--c-bd)] bg-[var(--c-card)] px-3.5 py-2.5 flex flex-col justify-between">
            <div class="flex items-center justify-between gap-2">
              <span class="text-[11px] font-medium text-[var(--c-tx3)]">并发进度</span>
              <span id="cb-hud-progress-counts" class="text-[11px] font-mono text-[var(--c-tx2)]">0 / ${this._concurrency}</span>
            </div>
            <div class="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] font-mono" id="cb-hud-status-pills">
              <span class="px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-600 dark:text-emerald-300">进行中 0</span>
              <span class="px-1.5 py-0.5 rounded bg-blue-500/10 text-blue-600 dark:text-blue-300">已完成 0</span>
              <span class="px-1.5 py-0.5 rounded bg-rose-500/10 text-rose-600 dark:text-rose-300">异常 0</span>
            </div>
            <div id="cb-hud-totals" class="mt-0.5 text-[11px] font-mono text-[var(--c-tx3)] truncate">总生成 0 tok · 耗时 0.00 s</div>
          </div>
        </div>
      </div>

      <!-- Scrollable Workspace: Ladder Chart + Adaptive Streaming Card Grid -->
      <div class="flex-1 min-h-0 overflow-y-auto px-4 pb-4 space-y-3" id="cb-workspace">
        <div id="cb-ladder-panel" class="hidden"></div>
        <div id="cb-grid"></div>
      </div>
    `;
  }

  _bindEvents() {
    // Concurrency pills
    this.el.querySelectorAll('.cb-conc-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (this._running) return;
        this.setConcurrency(Number(btn.dataset.concurrency), { userAction: true });
      });
    });

    // Custom concurrency input
    const concInput = this.el.querySelector('#cb-concurrency-input');
    concInput?.addEventListener('change', () => {
      if (this._running) {
        concInput.value = String(this._concurrency);
        return;
      }
      const val = Math.min(16, Math.max(1, Math.round(Number(concInput.value) || 1)));
      this.setConcurrency(val, { userAction: true });
    });

    // Refresh /slots button
    this.el.querySelector('#cb-slots-refresh')?.addEventListener('click', () => {
      this._detectSlots({ force: true });
    });

    // Preset selector
    const presetSel = this.el.querySelector('#cb-preset-select');
    presetSel?.addEventListener('change', () => {
      if (this._running) {
        presetSel.value = this._presetId;
        return;
      }
      this.setPreset(presetSel.value);
    });

    // Edit/Preview prompts button
    this.el.querySelector('#cb-edit-prompts-btn')?.addEventListener('click', () => {
      this.openPromptEditor();
    });

    // Max tokens ('' => null = unlimited)
    const maxTokSel = this.el.querySelector('#cb-max-tokens');
    maxTokSel?.addEventListener('change', () => {
      const raw = maxTokSel.value;
      if (!raw) {
        this._maxTokens = null;
      } else {
        const n = Number(raw);
        this._maxTokens = Number.isFinite(n) && n > 0 ? Math.round(n) : null;
      }
    });

    // Thinking toggle
    this.el.querySelectorAll('.cb-think-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (this._running) return;
        this._thinking = btn.dataset.thinking === 'on' ? 'on' : 'off';
        this._syncControls();
      });
    });

    // Action buttons
    this.el.querySelector('#cb-run-btn')?.addEventListener('click', () => {
      this.startRun();
    });
    this.el.querySelector('#cb-ladder-btn')?.addEventListener('click', () => {
      this.startLadderSweep();
    });
    this.el.querySelector('#cb-stop-btn')?.addEventListener('click', () => {
      this.stop();
    });
    this.el.querySelector('#cb-clear-btn')?.addEventListener('click', () => {
      this.clearResults();
    });
    this.el.querySelector('#cb-reset-btn')?.addEventListener('click', () => {
      this.resetAll();
    });
    this.el.querySelector('#cb-refresh-btn')?.addEventListener('click', () => {
      this.refreshStatus();
    });
    this.el.querySelector('#cb-export-json-btn')?.addEventListener('click', () => {
      this.exportJson();
    });
    this.el.querySelector('#cb-export-csv-btn')?.addEventListener('click', () => {
      this.exportCsv();
    });
  }

  async onActivate() {
    if (!this._probedLocalRelay) {
      this._probedLocalRelay = true;
      this._probePromise = probeLocalRelay({ fetchImpl: this._fetch() })
        .then((available) => {
          this._localRelayAvailable = available;
          return available;
        })
        .catch(() => {
          this._localRelayAvailable = false;
          return false;
        })
        .finally(() => {
          this._probePromise = null;
        });
      await this._probePromise;
    } else if (this._probePromise) {
      await this._probePromise;
    }
    this._activeTransport = this._resolveTransport().primary;
    this._syncControls();
    this._renderNotices();
    await this._detectSlots({ force: false });
  }

  syncContext() {
    if (!this.el) return;
    this._activeTransport = this._resolveTransport().primary;
    this._syncControls();
    this._renderNotices();
    this._renderPackExtras();
    const baseUrl = this._apiConfig().baseUrl;
    if (baseUrl && baseUrl !== this._lastProbedBaseUrl) {
      this._detectSlots({ force: true });
    }
  }

  async _detectSlots({ force = false } = {}) {
    const cfg = this._apiConfig();
    if (!cfg.baseUrl) return null;
    if (!force && this._lastProbedBaseUrl === cfg.baseUrl && this._detectedServerSlots !== null) {
      return this._detectedServerSlots;
    }
    this._lastProbedBaseUrl = cfg.baseUrl;

    const result = await detectServerSlots(cfg.baseUrl, cfg.apiKey, { fetchImpl: this._fetch() });
    this._detectedServerSlots = result?.slots ?? null;
    this._detectedSlotCtx = result?.nCtxPerSlot ?? null;

    if (this._detectedServerSlots && !this._userLockedConcurrency && !this._running) {
      const autoConc = pickDefaultConcurrencyForSlots(this._detectedServerSlots);
      this.setConcurrency(autoConc, { userAction: false });
    } else {
      this._syncControls();
      this._renderNotices();
    }
    return this._detectedServerSlots;
  }

  setConcurrency(count, { userAction = true } = {}) {
    const next = Math.min(16, Math.max(1, Math.round(Number(count) || 1)));
    this._concurrency = next;
    if (userAction) this._userLockedConcurrency = true;
    this._slots = this._buildCurrentSlotSpecs(next).map((spec, i) => createSlotState(spec, i));
    this._runMeta = null;
    this._syncControls();
    this._renderNotices();
    this._renderHud(true);
    this._rebuildGrid();
  }

  setPreset(packId) {
    const pack = getPresetPack(packId);
    this._presetId = pack.id;
    this._slots = this._buildCurrentSlotSpecs(this._concurrency).map((spec, i) => createSlotState(spec, i));
    this._runMeta = null;
    this._syncControls();
    this._renderNotices();
    this._renderPackExtras();
    this._renderHud(true);
    this._rebuildGrid();
  }

  clearResults() {
    if (this._running) return;
    this._slots = this._buildCurrentSlotSpecs(this._concurrency).map((spec, i) => createSlotState(spec, i));
    this._runMeta = null;
    this._lastRunResult = null;
    this._ladderRuns = [];
    this._ladderStatusText = '';
    this._syncControls();
    this._renderHud(true);
    this._rebuildGrid();
    this._renderLadderPanel();
  }

  resetAll() {
    if (this._running) return;
    this._customSlotsByPack.clear();
    this._sharedDocument = DEFAULT_SHARED_RAG_DOC;
    this._sharedDocExpanded = false;
    this._broadcastPrompt = DEFAULT_BROADCAST_PROMPT;
    this._diversePerspectives = true;
    this._presetId = DEFAULT_PRESET_ID;
    this._maxTokens = null;
    this._thinking = 'off';
    this._userLockedConcurrency = false;
    const defaultConc = this._detectedServerSlots != null
      ? pickDefaultConcurrencyForSlots(this._detectedServerSlots)
      : 4;
    this._concurrency = defaultConc;
    this._slots = this._buildCurrentSlotSpecs(defaultConc).map((spec, i) => createSlotState(spec, i));
    this._runMeta = null;
    this._lastRunResult = null;
    this._ladderRuns = [];
    this._ladderStatusText = '';
    this._syncControls();
    this._renderNotices();
    this._renderPackExtras();
    this._renderHud(true);
    this._rebuildGrid();
    this._renderLadderPanel();
  }

  async refreshStatus() {
    if (this._running) return;
    const btn = this.el?.querySelector('#cb-refresh-btn');
    if (btn) btn.disabled = true;
    try {
      this._probedLocalRelay = true;
      this._localRelayAvailable = await probeLocalRelay({ fetchImpl: this._fetch() }).catch(() => false);
      this._activeTransport = this._resolveTransport().primary;
      await Promise.all([
        this._detectSlots({ force: true }),
        this._onRefreshModels ? Promise.resolve(this._onRefreshModels()).catch(() => {}) : Promise.resolve(),
      ]);
      this._syncControls();
      this._renderNotices();
    } finally {
      if (btn) btn.disabled = this._running;
    }
  }

  isRunning() {
    return this._running;
  }

  _syncControls() {
    if (!this.el) return;

    // Concurrency pills
    this.el.querySelectorAll('.cb-conc-pill').forEach((btn) => {
      const active = Number(btn.dataset.concurrency) === this._concurrency;
      btn.classList.toggle('bg-[var(--c-card)]', active);
      btn.classList.toggle('text-[var(--c-tx)]', active);
      btn.classList.toggle('shadow-sm', active);
      btn.classList.toggle('text-[var(--c-tx3)]', !active);
      btn.disabled = this._running;
    });

    const concInput = this.el.querySelector('#cb-concurrency-input');
    if (concInput) {
      concInput.value = String(this._concurrency);
      concInput.disabled = this._running;
    }

    // Server slots pill
    const slotsText = this.el.querySelector('#cb-slots-text');
    const slotsDot = this.el.querySelector('#cb-slots-dot');
    const slotsPill = this.el.querySelector('#cb-server-slots-pill');
    if (slotsText && slotsDot) {
      slotsDot.className = 'w-1.5 h-1.5 rounded-full shrink-0 ' + (
        this._detectedServerSlots != null ? 'bg-emerald-500' : 'bg-slate-400'
      );
      slotsText.textContent = this._detectedServerSlots != null
        ? `服务端槽位: ${this._detectedServerSlots}`
        : '服务端槽位: 未探测';
      if (slotsPill) {
        slotsPill.title = this._detectedServerSlots != null
          ? `检测到服务端 -np=${this._detectedServerSlots}${this._detectedSlotCtx ? `，单槽上下文 ${this._detectedSlotCtx}` : ''}`
          : '后端未提供 /slots（非 llama.cpp 或离线）';
      }
    }

    // Preset & params
    const presetSel = this.el.querySelector('#cb-preset-select');
    if (presetSel) {
      presetSel.value = this._presetId;
      presetSel.disabled = this._running;
    }
    const maxTokSel = this.el.querySelector('#cb-max-tokens');
    if (maxTokSel) {
      maxTokSel.value = this._maxTokens == null ? '' : String(this._maxTokens);
      maxTokSel.disabled = this._running;
    }
    this.el.querySelectorAll('.cb-think-btn').forEach((btn) => {
      const active = btn.dataset.thinking === this._thinking;
      btn.classList.toggle('bg-[var(--c-card)]', active);
      btn.classList.toggle('text-[var(--c-tx)]', active);
      btn.classList.toggle('shadow-sm', active);
      btn.classList.toggle('font-medium', active);
      btn.classList.toggle('text-[var(--c-tx3)]', !active);
      btn.disabled = this._running;
    });

    // Pack badge
    const pack = getPresetPack(this._presetId);
    const badgeEl = this.el.querySelector('#cb-pack-badge');
    if (badgeEl) {
      badgeEl.textContent = pack.badge || '';
      badgeEl.title = pack.description || '';
    }

    // Transport pill
    const transport = this._activeTransport || this._resolveTransport().primary;
    const tDot = this.el.querySelector('#cb-transport-dot');
    const tLabel = this.el.querySelector('#cb-transport-label');
    const tPill = this.el.querySelector('#cb-transport-pill');
    if (tDot && tLabel && tPill) {
      const isRelay = transport.mode === 'relay';
      tDot.className = `w-2 h-2 rounded-full shrink-0 ${isRelay ? 'bg-emerald-500' : (this._concurrency > 6 ? 'bg-amber-500' : 'bg-sky-500')}`;
      tLabel.textContent = isRelay ? '多路复用中继 (真 16 并发)' : '浏览器直连';
      tPill.title = isRelay
        ? `当前中继端点 (${transport.source}): ${transport.url}`
        : `直连推理接口: ${transport.url}`;
    }

    // Buttons
    const runBtn = this.el.querySelector('#cb-run-btn');
    const ladderBtn = this.el.querySelector('#cb-ladder-btn');
    const ladderLabel = this.el.querySelector('#cb-ladder-label');
    const stopBtn = this.el.querySelector('#cb-stop-btn');
    const clearBtn = this.el.querySelector('#cb-clear-btn');
    const resetBtn = this.el.querySelector('#cb-reset-btn');
    const refreshBtn = this.el.querySelector('#cb-refresh-btn');
    const jsonBtn = this.el.querySelector('#cb-export-json-btn');
    const csvBtn = this.el.querySelector('#cb-export-csv-btn');

    const steps = computeLadderSteps(this._concurrency, this._detectedServerSlots);
    if (ladderLabel) {
      ladderLabel.textContent = `阶梯压测 (${steps.join('→')})`;
    }
    if (runBtn) runBtn.disabled = this._running;
    if (ladderBtn) ladderBtn.disabled = this._running;
    if (stopBtn) stopBtn.disabled = !this._running;
    if (clearBtn) clearBtn.disabled = this._running;
    if (resetBtn) resetBtn.disabled = this._running;
    if (refreshBtn) refreshBtn.disabled = this._running;

    const hasExportable = Boolean(this._lastRunResult || this._ladderRuns.length > 0);
    if (jsonBtn) jsonBtn.disabled = !hasExportable || this._running;
    if (csvBtn) csvBtn.disabled = !hasExportable || this._running;
  }

  _renderNotices() {
    const mount = this.el?.querySelector('#cb-notices');
    if (!mount) return;

    const notices = [];
    const model = this._getModel();
    const transport = this._activeTransport || this._resolveTransport().primary;
    const pack = getPresetPack(this._presetId);

    if (!model) {
      notices.push(`
        <div class="flex items-center gap-2 px-3 py-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300 text-[11.5px]">
          ${icon('alertTriangle', 'w-3.5 h-3.5 shrink-0')}
          <span>当前未选择模型，请先在顶部 ModelPicker 中选择可用模型，或在设置中配置推理端点。</span>
        </div>
      `);
    }

    if (transport.mode === 'direct' && this._concurrency > 6) {
      notices.push(`
        <div data-notice="direct-conn-limit" class="flex items-center gap-2 px-3 py-1.5 rounded-lg border border-amber-500/35 bg-amber-500/10 text-amber-800 dark:text-amber-300 text-[11.5px]">
          ${icon('alertTriangle', 'w-3.5 h-3.5 shrink-0')}
          <span>浏览器直连提示：HTTP/1.1 单源受浏览器 6 连接上限限制，${this._concurrency} 路并发将出现浏览器侧排队。建议使用 ax-model-manager 中继（URL 传 <code>?relay=</code> 或配置状态源）或通过 Vite dev / preview 启动以解锁真 16 路并发。</span>
        </div>
      `);
    }

    if (this._detectedServerSlots != null && this._concurrency > this._detectedServerSlots) {
      notices.push(`
        <div data-notice="slot-overflow" class="flex items-center gap-2 px-3 py-1.5 rounded-lg border border-sky-500/30 bg-sky-500/10 text-sky-800 dark:text-sky-300 text-[11.5px]">
          ${icon('info', 'w-3.5 h-3.5 shrink-0')}
          <span>当前并发数 (${this._concurrency}) 超出服务端 -np 槽位 (${this._detectedServerSlots})，部分请求将排队。</span>
        </div>
      `);
    }

    if (pack.highPredictability) {
      notices.push(`
        <div data-notice="dflash-honesty" class="flex items-center gap-2 px-3 py-1.5 rounded-lg border border-violet-500/25 bg-violet-500/10 text-violet-800 dark:text-violet-300 text-[11.5px]">
          ${icon('sparkle', 'w-3 h-3 shrink-0')}
          <span>DFlash2 极限峰值说明：16 路均采用接受率最高的标准 Maclaurin 级数推导题，一键复现极限吞吐；常规多用户混合业务请参考「综合办公混合」。</span>
        </div>
      `);
    }

    mount.innerHTML = notices.join('');
  }

  _renderPackExtras() {
    const mount = this.el?.querySelector('#cb-pack-extras');
    if (!mount) return;
    const pack = getPresetPack(this._presetId);

    if (pack.hasSharedDocument) {
      const estTokens = estimateSharedDocTokens(this._sharedDocument);
      mount.innerHTML = `
        <div class="rounded-xl border border-[var(--c-bd)] bg-[var(--c-bg)] overflow-hidden">
          <div class="flex items-center justify-between px-3 py-1.5 text-[11.5px]">
            <button type="button" id="cb-rag-toggle" class="flex items-center gap-1.5 font-medium text-[var(--c-tx2)] hover:text-[var(--c-tx)] transition-colors">
              <span class="transition-transform ${this._sharedDocExpanded ? 'rotate-180' : ''}">${icon('chevronDown', 'w-3.5 h-3.5')}</span>
              <span>共享上下文文档（Prefix Cache 共享前缀 · 约 ${estTokens.toLocaleString()} tokens）</span>
            </button>
            <button type="button" id="cb-rag-reset" class="text-[11px] text-[var(--c-tx3)] hover:text-[var(--c-tx2)] transition-colors">恢复默认文档</button>
          </div>
          <div id="cb-rag-body" class="${this._sharedDocExpanded ? '' : 'hidden'} px-3 pb-2.5 border-t border-[var(--c-bd)] pt-2">
            <textarea id="cb-rag-textarea" rows="6"
              class="w-full rounded-lg border border-[var(--c-bd)] bg-[var(--c-card)] px-2.5 py-2 text-[12px] font-mono text-[var(--c-tx)] focus:outline-none focus:border-[var(--c-bd-hi)]"
              placeholder="在此粘贴共享参考文档（全部并发路将复用相同系统前缀以触发 Prefix Cache）...">${escapeHtml(this._sharedDocument)}</textarea>
          </div>
        </div>
      `;

      mount.querySelector('#cb-rag-toggle')?.addEventListener('click', () => {
        this._sharedDocExpanded = !this._sharedDocExpanded;
        this._renderPackExtras();
      });
      mount.querySelector('#cb-rag-reset')?.addEventListener('click', () => {
        this._sharedDocument = DEFAULT_SHARED_RAG_DOC;
        this._renderPackExtras();
        if (!this._running) {
          this._slots = this._buildCurrentSlotSpecs().map((spec, i) => createSlotState(spec, i));
          this._rebuildGrid();
        }
      });
      mount.querySelector('#cb-rag-textarea')?.addEventListener('input', (e) => {
        this._sharedDocument = e.target.value;
        const label = mount.querySelector('#cb-rag-toggle span:last-child');
        if (label) {
          label.textContent = `共享上下文文档（Prefix Cache 共享前缀 · 约 ${estimateSharedDocTokens(this._sharedDocument).toLocaleString()} tokens）`;
        }
      });
      return;
    }

    if (pack.isBroadcast) {
      const libraryPrompts = store.getPrompts();
      const libOpts = libraryPrompts.map((p) =>
        `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`,
      ).join('');

      mount.innerHTML = `
        <div class="rounded-xl border border-[var(--c-bd)] bg-[var(--c-bg)] px-3 py-2 space-y-2">
          <div class="flex flex-wrap items-center gap-2 text-[11.5px]">
            <span class="font-medium text-[var(--c-tx2)]">单题广播 Prompt</span>
            <select id="cb-broadcast-lib-select" aria-label="从 Prompt 库填入"
              class="px-2 py-0.5 text-[11px] rounded-md border border-[var(--c-bd)] bg-[var(--c-card)] text-[var(--c-tx2)] focus:outline-none">
              <option value="">从 Prompt 库一键填入…</option>
              ${libOpts}
            </select>
            <label class="inline-flex items-center gap-1.5 text-[11px] text-[var(--c-tx2)] cursor-pointer select-none ml-1">
              <input type="checkbox" id="cb-broadcast-diverse" ${this._diversePerspectives ? 'checked' : ''} class="rounded border-[var(--c-bd)]" />
              <span>附带不同视角提示（防重复）</span>
            </label>
            <label class="ml-auto inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-[var(--c-bd)] bg-[var(--c-card)] text-[11px] text-[var(--c-tx2)] hover:bg-[var(--c-hi)] cursor-pointer transition-colors">
              ${icon('upload', 'w-3 h-3')}
              <span>导入 JSON/TXT</span>
              <input type="file" id="cb-broadcast-import-file" accept=".json,.txt,application/json,text/plain" class="hidden" />
            </label>
          </div>
          <textarea id="cb-broadcast-textarea" rows="2"
            class="w-full rounded-lg border border-[var(--c-bd)] bg-[var(--c-card)] px-2.5 py-1.5 text-[12px] text-[var(--c-tx)] focus:outline-none focus:border-[var(--c-bd-hi)]"
            placeholder="输入要广播到全部并发槽位的 Prompt...">${escapeHtml(this._broadcastPrompt)}</textarea>
        </div>
      `;

      mount.querySelector('#cb-broadcast-lib-select')?.addEventListener('change', (e) => {
        const chosen = libraryPrompts.find((p) => p.id === e.target.value);
        if (!chosen) return;
        this._broadcastPrompt = chosen.content;
        this._customSlotsByPack.delete('broadcast');
        const ta = mount.querySelector('#cb-broadcast-textarea');
        if (ta) ta.value = chosen.content;
        if (!this._running) {
          this._slots = this._buildCurrentSlotSpecs().map((spec, i) => createSlotState(spec, i));
          this._rebuildGrid();
        }
        e.target.value = '';
      });

      mount.querySelector('#cb-broadcast-diverse')?.addEventListener('change', (e) => {
        this._diversePerspectives = e.target.checked;
        this._customSlotsByPack.delete('broadcast');
        if (!this._running) {
          this._slots = this._buildCurrentSlotSpecs().map((spec, i) => createSlotState(spec, i));
          this._rebuildGrid();
        }
      });

      mount.querySelector('#cb-broadcast-textarea')?.addEventListener('input', (e) => {
        this._broadcastPrompt = e.target.value;
        this._customSlotsByPack.delete('broadcast');
        if (!this._running) {
          this._slots = this._buildCurrentSlotSpecs().map((spec, i) => createSlotState(spec, i));
          this._rebuildGrid();
        }
      });

      mount.querySelector('#cb-broadcast-import-file')?.addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const text = await file.text().catch(() => '');
        const imported = parseImportedPrompts(text, file.name);
        if (imported.length > 0) {
          this._customSlotsByPack.set(this._presetId, imported);
          this._slots = this._buildCurrentSlotSpecs().map((spec, i) => createSlotState(spec, i));
          this._rebuildGrid();
        }
        e.target.value = '';
      });
      return;
    }

    mount.innerHTML = '';
  }

  _rebuildGrid() {
    const grid = this.el?.querySelector('#cb-grid');
    if (!grid) return;

    const count = this._slots.length || this._concurrency;
    grid.className = gridColsClass(count);
    grid.innerHTML = '';
    this._tileRefs = [];

    const bodyH = tileBodyHeightClass(count);

    for (let i = 0; i < this._slots.length; i++) {
      const slot = this._slots[i];
      const badge = statusBadgeMeta(slot.status);

      const card = document.createElement('div');
      card.dataset.slot = String(slot.slot);
      card.className = 'cb-tile rounded-xl border border-[var(--c-bd)] bg-[var(--c-card)] hover:border-[var(--c-bd-hi)] flex flex-col overflow-hidden cursor-pointer transition-colors shadow-sm';
      card.setAttribute('role', 'button');
      card.setAttribute('tabindex', '0');
      card.setAttribute('aria-label', `槽位 #${i + 1} ${slot.role}，点击查看完整渲染回答`);

      card.innerHTML = `
        <div class="flex items-center justify-between gap-2 px-3 py-2 border-b border-[var(--c-bd)] bg-[var(--c-top)]">
          <div class="flex items-center gap-1.5 min-w-0">
            <span class="px-1.5 py-0.5 rounded-md text-[10.5px] font-mono font-semibold bg-[var(--c-hi)] text-[var(--c-tx)] shrink-0">#${i + 1}</span>
            <span class="text-[12px] font-medium text-[var(--c-tx)] truncate" title="${escapeHtml(slot.title)}">${escapeHtml(slot.role)}</span>
          </div>
          <span class="cb-tile-status inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border text-[10px] font-medium shrink-0 ${badge.cls}">
            <span class="cb-tile-dot w-1.5 h-1.5 rounded-full ${badge.dot}"></span>
            <span class="cb-tile-status-label">${badge.label}</span>
          </span>
        </div>
        <div class="px-3 py-1.5 text-[11px] text-[var(--c-tx3)] border-b border-[var(--c-bd)] truncate bg-[var(--c-bg)]/40" title="${escapeHtml(slot.prompt)}">
          ${escapeHtml(slot.prompt)}
        </div>
        <div class="cb-tile-content cb-tile-md msg-text prose-dark ${bodyH} overflow-y-auto overflow-x-hidden px-3 py-2 text-[var(--c-tx2)] break-words font-sans"></div>
        <div class="cb-tile-footer flex items-center justify-between gap-2 px-3 py-1.5 border-t border-[var(--c-bd)] bg-[var(--c-bg)]/50 text-[10.5px] font-mono text-[var(--c-tx3)]">
          <span class="cb-tile-ttft">TTFT —</span>
          <span class="cb-tile-tps">— t/s</span>
          <span class="cb-tile-tok">0 tok</span>
          <span class="cb-tile-acc hidden text-violet-600 dark:text-violet-300 font-semibold"></span>
        </div>
      `;

      const contentEl = card.querySelector('.cb-tile-content');
      const ref = {
        slotIndex: i,
        card,
        statusEl: card.querySelector('.cb-tile-status'),
        dotEl: card.querySelector('.cb-tile-dot'),
        statusLabelEl: card.querySelector('.cb-tile-status-label'),
        contentEl,
        ttftEl: card.querySelector('.cb-tile-ttft'),
        tpsEl: card.querySelector('.cb-tile-tps'),
        tokEl: card.querySelector('.cb-tile-tok'),
        accEl: card.querySelector('.cb-tile-acc'),
        autoScroll: true,
        lastStatus: slot.status,
        lastMdRenderMs: 0,
        lastRenderedText: '',
        lastRenderedStatus: '',
        needsMdRender: false,
      };

      // Auto-scroll locks to bottom unless user manually scrolls up
      contentEl.addEventListener('scroll', () => {
        const distFromBottom = contentEl.scrollHeight - contentEl.scrollTop - contentEl.clientHeight;
        ref.autoScroll = distFromBottom <= 24;
      });

      card.addEventListener('click', () => this.openSlotDetail(i));
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          this.openSlotDetail(i);
        }
      });

      grid.appendChild(card);
      this._tileRefs.push(ref);
      this._updateTileMeta(ref, slot, performance.now());
      this._renderTileContentNow(ref, slot, performance.now());
    }
    this._mdCursor = 0;
  }

  _scheduleFrame(forceHud = false) {
    if (forceHud) this._pendingHudForce = true;
    if (this._rafId !== null) return;

    const raf = typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
      ? window.requestAnimationFrame.bind(window)
      : (cb) => setTimeout(() => cb(performance.now()), 16);

    this._rafId = raf(() => {
      this._rafId = null;
      const force = this._pendingHudForce;
      this._pendingHudForce = false;
      this._flushFrame(force);
    });
  }

  _flushFrame(forceHud = false) {
    const now = performance.now();
    const count = this._slots.length;

    // Phase 1: Ultra-lightweight O(1) metadata updates for ALL dirty tiles (< 0.3 ms)
    for (let i = 0; i < count; i++) {
      const slot = this._slots[i];
      const ref = this._tileRefs[i];
      if (!slot || !ref || !slot.dirty) continue;
      slot.dirty = false;
      this._updateTileMeta(ref, slot, now);
    }

    // Phase 2: Time-budgeted round-robin Markdown + KaTeX rendering (never blocks > ~10 ms)
    const scrolledRefs = [];
    let hasDeferredWork = false;
    if (count > 0) {
      const mdStart = performance.now();
      let heavyRendered = 0;
      const startIdx = this._mdCursor % count;
      let nextCursor = startIdx;

      for (let step = 0; step < count; step++) {
        const idx = (startIdx + step) % count;
        const slot = this._slots[idx];
        const ref = this._tileRefs[idx];
        if (!slot || !ref || !ref.needsMdRender) continue;

        const isTerminal = slot.status === 'done' || slot.status === 'error' || slot.status === 'aborted';
        const currentKey = slot.text || slot.displayText || '';
        const statusChanged = slot.status !== ref.lastRenderedStatus;
        const throttleReady = !currentKey || statusChanged || isTerminal || (now - ref.lastMdRenderMs >= TILE_MD_THROTTLE_MS);
        if (!throttleReady) {
          hasDeferredWork = true;
          continue;
        }

        const isHeavy = currentKey.length >= HEAVY_TILE_CHAR_THRESHOLD;
        const maxHeavyThisFrame = count >= 8 ? 1 : MAX_HEAVY_TILES_PER_FRAME;
        const overBudget = (heavyRendered > 0 && (performance.now() - mdStart >= FRAME_MD_BUDGET_MS))
          || (isHeavy && heavyRendered >= maxHeavyThisFrame);
        if (overBudget) {
          hasDeferredWork = true;
          break;
        }

        this._renderTileContentNow(ref, slot, now);
        if (ref.autoScroll) scrolledRefs.push(ref);
        if (isHeavy) heavyRendered += 1;
        nextCursor = (idx + 1) % count;
      }
      this._mdCursor = nextCursor;
    }

    // Phase 3: Single batched scroll pass AFTER all DOM writes (eliminates forced layout thrashing)
    for (let i = 0; i < scrolledRefs.length; i++) {
      const el = scrolledRefs[i].contentEl;
      el.scrollTop = el.scrollHeight;
    }

    if (forceHud || (now - this._lastHudRenderMs >= HUD_THROTTLE_MS)) {
      this._lastHudRenderMs = now;
      this._renderHud(forceHud);
    }

    // Continue draining any deferred heavy Markdown renders smoothly on the next rAF
    if (hasDeferredWork) {
      this._scheduleFrame(false);
    }
  }

  _renderTileBodyHtml(slot) {
    const rawText = slot.text || slot.displayText || '';
    const { thinkText, mainText, inThink } = parseThinkStream(rawText);
    const isStreaming = slot.status === 'streaming';
    const tileCount = this._slots.length;
    const parts = [];

    if (thinkText) {
      const thinkBadge = inThink && isStreaming ? '思考中…' : '已思考（点击卡片查看）';
      parts.push(`<div class="mb-1.5 inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-violet-500/10 text-violet-600 dark:text-violet-300 text-[10px] font-medium">${thinkBadge}</div>`);
    }

    if (mainText) {
      const cursor = isStreaming ? '<span class="streaming-cursor opacity-60 animate-pulse">▋</span>' : '';
      if (isStreaming && tileCount >= 4 && mainText.length > STREAMING_MD_TAIL_CHARS) {
        const sliced = sliceMarkdownTail(mainText, STREAMING_MD_TAIL_CHARS);
        if (sliced.truncated) {
          parts.push('<div class="mb-1 text-[10px] text-[var(--c-tx3)] opacity-75">↑ 流式预览窗口（点击卡片可看全文）</div>');
        }
        parts.push(renderMarkdown(sliced.text) + cursor);
      } else if (!isStreaming && tileCount >= 8 && mainText.length > DONE_TILE_MAX_CHARS) {
        const sliced = sliceMarkdownTail(mainText, DONE_TILE_MAX_CHARS);
        if (sliced.truncated) {
          parts.push(`<div class="mb-1.5 px-1.5 py-0.5 rounded bg-[var(--c-hi)] text-[10px] text-[var(--c-tx3)]">已省略前文（共 ${mainText.length.toLocaleString()} 字，点击卡片查看完整渲染）</div>`);
        }
        parts.push(renderMarkdown(sliced.text));
      } else {
        parts.push(renderMarkdown(mainText) + cursor);
      }
    } else if (thinkText && isStreaming) {
      const snippet = thinkText.length > 260 ? `…${thinkText.slice(-260)}` : thinkText;
      parts.push(`<div class="text-[11px] text-[var(--c-tx3)] italic whitespace-pre-wrap">${escapeHtml(snippet)}</div>`);
    } else if (slot.status === 'prefill') {
      parts.push('<div class="text-[11.5px] text-[var(--c-tx3)]">Prefill 处理中…</div>');
    }

    if (slot.status === 'error') {
      parts.push(`<div class="mt-1.5 px-2 py-1 rounded-md bg-rose-500/10 border border-rose-500/25 text-rose-600 dark:text-rose-300 text-[11px]">[错误] ${escapeHtml(slot.error || '请求失败')}</div>`);
    }
    return parts.join('');
  }

  _updateTileMeta(ref, slot, nowMs) {
    if (ref.lastStatus !== slot.status) {
      const badge = statusBadgeMeta(slot.status);
      ref.statusEl.className = `cb-tile-status inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border text-[10px] font-medium shrink-0 ${badge.cls}`;
      ref.dotEl.className = `cb-tile-dot w-1.5 h-1.5 rounded-full ${badge.dot}`;
      ref.statusLabelEl.textContent = badge.label;
      ref.lastStatus = slot.status;
    }

    const currentKey = slot.text || slot.displayText || '';
    if (currentKey !== ref.lastRenderedText || slot.status !== ref.lastRenderedStatus) {
      ref.needsMdRender = true;
    }

    const m = computeSlotMetrics(slot, nowMs);
    ref.ttftEl.textContent = `TTFT ${m.ttftMs != null ? formatMs(m.ttftMs) : '—'}`;
    ref.tpsEl.textContent = `${m.tgTps != null ? formatTpsNum(m.tgTps) : '—'} t/s`;
    ref.tokEl.textContent = `${m.tokens} tok`;

    if (m.draftAcceptPct != null) {
      ref.accEl.textContent = `acc ${Math.round(m.draftAcceptPct)}%`;
      ref.accEl.classList.remove('hidden');
    } else {
      ref.accEl.classList.add('hidden');
    }
  }

  _renderTileContentNow(ref, slot, nowMs) {
    const currentKey = slot.text || slot.displayText || '';
    ref.contentEl.innerHTML = this._renderTileBodyHtml(slot);
    ref.lastMdRenderMs = nowMs;
    ref.lastRenderedText = currentKey;
    ref.lastRenderedStatus = slot.status;
    ref.needsMdRender = false;
  }

  _renderHud(_force = false) {
    if (!this.el) return;
    const agg = computeAggregateMetrics(this._slots, this._runMeta || {}, performance.now());

    const aggEl = this.el.querySelector('#cb-hud-agg-tps');
    const instEl = this.el.querySelector('#cb-hud-instant-tps');
    const avgEl = this.el.querySelector('#cb-hud-avg-tps');
    const avgSubEl = this.el.querySelector('#cb-hud-avg-sub');
    const p50El = this.el.querySelector('#cb-hud-ttft-p50');
    const p95El = this.el.querySelector('#cb-hud-ttft-p95');
    const progEl = this.el.querySelector('#cb-hud-progress-counts');
    const pillsEl = this.el.querySelector('#cb-hud-status-pills');
    const totalsEl = this.el.querySelector('#cb-hud-totals');

    const heroAggTps = agg.decodeAggTps > 0 ? agg.decodeAggTps : agg.wallAggTps;
    if (aggEl) aggEl.textContent = heroAggTps > 0 ? formatTpsNum(heroAggTps) : '—';
    if (instEl) {
      const e2eText = agg.wallAggTps > 0 ? `${formatTpsNum(agg.wallAggTps)} t/s` : '—';
      const label = this._running ? '实时瞬时' : '峰值瞬时';
      const val = this._running ? agg.instantAggTps : agg.peakInstantAggTps;
      const instText = val > 0 ? `${formatTpsNum(val)} t/s` : '—';
      const e2eLabel = this._running ? '端到端有效' : '端到端(含TTFT)';
      instEl.textContent = `${e2eLabel}: ${e2eText} · ${label}: ${instText}`;
    }

    if (avgEl) avgEl.textContent = agg.avgPerUserTps > 0 ? formatTpsNum(agg.avgPerUserTps) : '—';
    if (avgSubEl) {
      const srcLabel = agg.tgSource === 'server'
        ? '来源: 服务端 timings'
        : agg.tgSource === 'client'
          ? '来源: 客户端测算'
          : '来源: 等待运行';
      const accSuffix = agg.avgDraftAcceptPct != null ? ` · DFlash2 acc ${agg.avgDraftAcceptPct.toFixed(1)}%` : '';
      avgSubEl.textContent = `${srcLabel}${accSuffix}`;
    }

    if (p50El) p50El.textContent = agg.ttftP50Ms != null ? formatMs(agg.ttftP50Ms) : '—';
    if (p95El) p95El.textContent = `P95: ${agg.ttftP95Ms != null ? formatMs(agg.ttftP95Ms) : '—'}`;

    const finished = agg.counts.done + agg.counts.error + agg.counts.aborted;
    if (progEl) progEl.textContent = `${finished} / ${agg.counts.total}`;
    if (pillsEl) {
      pillsEl.innerHTML = `
        <span class="px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-600 dark:text-emerald-300">进行中 ${agg.counts.active}</span>
        <span class="px-1.5 py-0.5 rounded bg-blue-500/10 text-blue-600 dark:text-blue-300">已完成 ${agg.counts.done}</span>
        <span class="px-1.5 py-0.5 rounded bg-rose-500/10 text-rose-600 dark:text-rose-300">异常 ${agg.counts.error}</span>
      `;
    }
    if (totalsEl) {
      totalsEl.textContent = `总生成 ${agg.totalTokens.toLocaleString()} tok · 耗时 ${formatSeconds(agg.wallElapsedMs)}`;
    }
  }

  _startHudTicker() {
    this._stopHudTicker();
    this._hudTickTimer = setInterval(() => {
      if (this._running && this._runMeta) {
        this._renderHud(false);
      }
    }, HUD_THROTTLE_MS);
  }

  _stopHudTicker() {
    if (this._hudTickTimer) {
      clearInterval(this._hudTickTimer);
      this._hudTickTimer = null;
    }
  }

  async startRun({ keepLadder = false, concurrencyOverride = null } = {}) {
    if (this._running && !keepLadder) return null;

    if (this._probePromise) {
      await this._probePromise;
    }

    const model = this._getModel();
    if (!model) {
      this._renderNotices();
      return null;
    }

    const cfg = this._apiConfig();
    const settings = store.getSettings();
    const targetConcurrency = concurrencyOverride ?? this._concurrency;

    if (!keepLadder) {
      this._running = true;
      this._ladderActive = false;
      this._abortController = new AbortController();
      this._startHudTicker();
    }

    if (targetConcurrency !== this._concurrency) {
      this._concurrency = targetConcurrency;
    }

    const slotSpecs = this._buildCurrentSlotSpecs(targetConcurrency);
    this._slots = slotSpecs.map((spec, i) => createSlotState(spec, i));
    this._runMeta = null;
    this._syncControls();
    this._renderNotices();
    this._rebuildGrid();
    this._renderHud(true);

    let explicitRelay = store.getConcurrentRelayUrl();
    try {
      const fromUrl = new URLSearchParams(window.location.search).get('relay');
      if (fromUrl) explicitRelay = fromUrl;
    } catch {}

    try {
      const result = await runConcurrentBatch({
        baseUrl: cfg.baseUrl,
        apiKey: cfg.apiKey,
        model,
        slots: slotSpecs,
        maxTokens: this._maxTokens,
        thinking: this._thinking,
        reasoningEffort: settings.reasoningEffort,
        explicitRelayUrl: explicitRelay,
        deviceMetricsUrl: settings.deviceMetricsUrl,
        localRelayAvailable: this._localRelayAvailable,
        signal: this._abortController?.signal,
        fetchImpl: this._fetch(),
        onTransportChange: (transport) => {
          this._activeTransport = transport;
          this._syncControls();
          this._renderNotices();
        },
        onUpdate: (slotStates, runMeta, force) => {
          this._slots = slotStates;
          this._runMeta = runMeta;
          this._scheduleFrame(force);
        },
      });

      this._slots = result.slots;
      this._runMeta = result.runMeta;
      this._lastRunResult = { ...result, concurrency: targetConcurrency };
      this._flushFrame(true);
      return this._lastRunResult;
    } finally {
      if (!keepLadder) {
        this._stopHudTicker();
        this._running = false;
        this._abortController = null;
        this._syncControls();
        this._renderHud(true);
      }
    }
  }

  async startLadderSweep() {
    if (this._running) return [];

    const model = this._getModel();
    if (!model) {
      this._renderNotices();
      return [];
    }

    const steps = computeLadderSteps(this._concurrency, this._detectedServerSlots);
    this._running = true;
    this._ladderActive = true;
    this._ladderRuns = [];
    this._abortController = new AbortController();
    this._startHudTicker();
    this._syncControls();

    try {
      for (let idx = 0; idx < steps.length; idx++) {
        if (this._abortController?.signal.aborted) break;
        const n = steps[idx];
        this._ladderStatusText = `阶梯压测进行中：${n} 路并发（步骤 ${idx + 1}/${steps.length}）`;
        this._renderLadderPanel();

        const run = await this.startRun({ keepLadder: true, concurrencyOverride: n });
        if (run) {
          this._ladderRuns.push(run);
          this._renderLadderPanel();
        }
        if (this._abortController?.signal.aborted) break;

        if (idx < steps.length - 1 && this._cooldownMs > 0) {
          this._ladderStatusText = `冷却中 (${this._cooldownMs} ms)，即将进入 ${steps[idx + 1]} 路并发…`;
          this._renderLadderPanel();
          await this._sleepWithAbort(this._cooldownMs);
        }
      }
      this._ladderStatusText = this._abortController?.signal.aborted
        ? `阶梯压测已停止（已完成 ${this._ladderRuns.length}/${steps.length} 档）`
        : `阶梯压测完成 · 共 ${this._ladderRuns.length} 档并发对比`;
      this._renderLadderPanel();
      return this._ladderRuns;
    } finally {
      this._stopHudTicker();
      this._running = false;
      this._ladderActive = false;
      this._abortController = null;
      this._syncControls();
      this._renderHud(true);
    }
  }

  _sleepWithAbort(ms) {
    return new Promise((resolve) => {
      if (this._abortController?.signal.aborted) {
        resolve();
        return;
      }
      const onAbort = () => {
        clearTimeout(this._cooldownTimer);
        this._cooldownTimer = null;
        this._cooldownReject = null;
        resolve();
      };
      this._abortController?.signal.addEventListener('abort', onAbort, { once: true });
      this._cooldownReject = onAbort;
      this._cooldownTimer = setTimeout(() => {
        this._cooldownTimer = null;
        this._cooldownReject = null;
        this._abortController?.signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
    });
  }

  stop() {
    if (this._abortController) {
      this._abortController.abort();
    }
    if (this._cooldownTimer) {
      clearTimeout(this._cooldownTimer);
      this._cooldownTimer = null;
      this._cooldownReject?.();
    }
  }

  _renderLadderPanel() {
    const panel = this.el?.querySelector('#cb-ladder-panel');
    if (!panel) return;

    if (!this._ladderActive && this._ladderRuns.length === 0) {
      panel.classList.add('hidden');
      panel.innerHTML = '';
      return;
    }

    panel.classList.remove('hidden');
    const runs = this._ladderRuns;
    const svgChart = runs.length > 0 ? this._buildLadderSvg(runs) : `
      <div class="h-28 flex items-center justify-center text-[12px] text-[var(--c-tx3)]">
        等待第一档并发压测完成以绘制扩展性曲线…
      </div>
    `;

    const hasDflash = runs.some((r) => r.summary?.avgDraftAcceptPct != null);
    const tableRows = runs.map((r) => {
      const s = r.summary || {};
      const okRate = s.counts?.total
        ? `${Math.round(((s.counts.done || 0) / s.counts.total) * 100)}%`
        : '—';
      return `
        <tr class="border-t border-[var(--c-bd)] hover:bg-[var(--c-ho)]">
          <td class="px-3 py-1.5 font-mono font-semibold text-[var(--c-tx)]">${r.concurrency} 路</td>
          <td class="px-3 py-1.5 font-mono font-semibold text-blue-600 dark:text-blue-400">${formatTpsNum(s.decodeAggTps || s.wallAggTps)}</td>
          <td class="px-3 py-1.5 font-mono text-[var(--c-tx2)]">${formatTpsNum(s.wallAggTps)}</td>
          <td class="px-3 py-1.5 font-mono text-emerald-600 dark:text-emerald-400">${formatTpsNum(s.avgPerUserTps)}</td>
          <td class="px-3 py-1.5 font-mono text-[var(--c-tx2)]">${formatMs(s.ttftP50Ms)}</td>
          <td class="px-3 py-1.5 font-mono text-[var(--c-tx2)]">${formatMs(s.ttftP95Ms)}</td>
          <td class="px-3 py-1.5 font-mono text-[var(--c-tx2)]">${(s.totalTokens || 0).toLocaleString()}</td>
          <td class="px-3 py-1.5 font-mono text-[var(--c-tx3)]">${formatSeconds(s.wallElapsedMs)}</td>
          <td class="px-3 py-1.5 font-mono text-[var(--c-tx2)]">${okRate}</td>
          ${hasDflash ? `<td class="px-3 py-1.5 font-mono text-violet-600 dark:text-violet-300">${s.avgDraftAcceptPct != null ? `${s.avgDraftAcceptPct.toFixed(1)}%` : '—'}</td>` : ''}
        </tr>
      `;
    }).join('');

    panel.innerHTML = `
      <div class="rounded-xl border border-[var(--c-bd)] bg-[var(--c-card)] overflow-hidden">
        <div class="flex items-center justify-between px-3.5 py-2 border-b border-[var(--c-bd)] bg-[var(--c-top)]">
          <div class="flex items-center gap-2 text-[12px] font-semibold text-[var(--c-tx)]">
            <span class="text-blue-500">${icon('barChart', 'w-4 h-4')}</span>
            <span>并发扩展性阶梯压测报告</span>
            <span class="text-[11px] font-normal text-[var(--c-tx3)]">${escapeHtml(this._ladderStatusText)}</span>
          </div>
          ${!this._ladderActive ? `
            <button type="button" id="cb-ladder-clear" class="text-[11px] text-[var(--c-tx3)] hover:text-[var(--c-tx)] px-2 py-0.5 rounded hover:bg-[var(--c-hi)] transition-colors">收起</button>
          ` : ''}
        </div>
        <div class="grid grid-cols-1 xl:grid-cols-12 gap-3 p-3.5">
          <div class="xl:col-span-5 flex flex-col justify-center">
            ${svgChart}
          </div>
          <div class="xl:col-span-7 overflow-x-auto">
            <table class="w-full text-left text-[11.5px] border-collapse">
              <thead>
                <tr class="text-[10.5px] text-[var(--c-tx3)] bg-[var(--c-bg)]">
                  <th class="px-3 py-1.5 font-medium">并发</th>
                  <th class="px-3 py-1.5 font-medium">聚合解码 (t/s)</th>
                  <th class="px-3 py-1.5 font-medium">端到端 (t/s)</th>
                  <th class="px-3 py-1.5 font-medium">单路均速 (t/s)</th>
                  <th class="px-3 py-1.5 font-medium">TTFT P50</th>
                  <th class="px-3 py-1.5 font-medium">TTFT P95</th>
                  <th class="px-3 py-1.5 font-medium">总 Tokens</th>
                  <th class="px-3 py-1.5 font-medium">墙钟耗时</th>
                  <th class="px-3 py-1.5 font-medium">成功率</th>
                  ${hasDflash ? '<th class="px-3 py-1.5 font-medium">DFlash2</th>' : ''}
                </tr>
              </thead>
              <tbody>${tableRows}</tbody>
            </table>
          </div>
        </div>
      </div>
    `;

    panel.querySelector('#cb-ladder-clear')?.addEventListener('click', () => {
      this._ladderRuns = [];
      this._renderLadderPanel();
      this._syncControls();
    });
  }

  _buildLadderSvg(runs) {
    const W = 560;
    const H = 200;
    const padL = 44;
    const padR = 44;
    const padT = 28;
    const padB = 42;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const getAgg = (r) => r.summary?.decodeAggTps || r.summary?.wallAggTps || 0;
    const maxAgg = Math.max(10, ...runs.map(getAgg)) * 1.18;
    const maxPer = Math.max(5, ...runs.map((r) => r.summary?.avgPerUserTps || 0)) * 1.25;

    const stepW = plotW / Math.max(1, runs.length);
    const barW = Math.min(54, stepW * 0.44);

    const gridLines = [0, 0.5, 1].map((frac) => {
      const y = padT + plotH * (1 - frac);
      const val = Math.round(maxAgg * frac);
      return `
        <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--c-bd)" stroke-dasharray="${frac === 0 ? '' : '3 3'}" />
        <text x="${padL - 6}" y="${(y + 3).toFixed(1)}" text-anchor="end" font-size="9.5" fill="var(--c-tx3)" font-family="var(--code-font)">${val}</text>
      `;
    }).join('');

    const rightTicks = [0, 0.5, 1].map((frac) => {
      const y = padT + plotH * (1 - frac);
      const val = Math.round(maxPer * frac);
      return `<text x="${W - padR + 6}" y="${(y + 3).toFixed(1)}" text-anchor="start" font-size="9.5" fill="#10b981" font-family="var(--code-font)">${val}</text>`;
    }).join('');

    const barEls = [];
    const linePts = [];
    const dotEls = [];
    const xLabels = [];

    runs.forEach((run, idx) => {
      const cx = padL + stepW * (idx + 0.5);
      const agg = getAgg(run);
      const per = run.summary?.avgPerUserTps || 0;
      const p50 = run.summary?.ttftP50Ms;

      const barH = Math.max(2, (agg / maxAgg) * plotH);
      const bx = cx - barW / 2;
      const by = padT + plotH - barH;
      barEls.push(`
        <rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${barW.toFixed(1)}" height="${barH.toFixed(1)}" rx="4" fill="url(#cb-bar-grad)" opacity="0.9" />
        <text x="${cx.toFixed(1)}" y="${Math.max(14, by - 5).toFixed(1)}" text-anchor="middle" font-size="10.5" font-weight="600" fill="var(--c-tx)" font-family="var(--code-font)">${agg > 0 ? agg.toFixed(0) : '0'}</text>
      `);

      const py = padT + plotH - (per / maxPer) * plotH;
      linePts.push(`${cx.toFixed(1)},${py.toFixed(1)}`);
      dotEls.push(`
        <circle cx="${cx.toFixed(1)}" cy="${py.toFixed(1)}" r="4" fill="#10b981" stroke="var(--c-card)" stroke-width="1.5" />
        <text x="${cx.toFixed(1)}" y="${(py + (py < padT + 18 ? 14 : -8)).toFixed(1)}" text-anchor="middle" font-size="9.5" font-weight="600" fill="#10b981" font-family="var(--code-font)">${per > 0 ? per.toFixed(1) : '0'}</text>
      `);

      xLabels.push(`
        <text x="${cx.toFixed(1)}" y="${H - 22}" text-anchor="middle" font-size="11" font-weight="600" fill="var(--c-tx2)">${run.concurrency} 路</text>
        <text x="${cx.toFixed(1)}" y="${H - 8}" text-anchor="middle" font-size="9.5" fill="var(--c-tx3)" font-family="var(--code-font)">P50 ${p50 != null ? formatMs(p50) : '—'}</text>
      `);
    });

    const polyline = linePts.length >= 2
      ? `<polyline points="${linePts.join(' ')}" fill="none" stroke="#10b981" stroke-width="2" stroke-linejoin="round" />`
      : '';

    return `
      <svg viewBox="0 0 ${W} ${H}" class="w-full h-auto cb-ladder-svg" role="img" aria-label="并发扩展性吞吐柱状图与单路速度折线图">
        <defs>
          <linearGradient id="cb-bar-grad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#3b82f6" />
            <stop offset="100%" stop-color="#6366f1" stop-opacity="0.72" />
          </linearGradient>
        </defs>
        <!-- Legend -->
        <g font-size="9.5" fill="var(--c-tx3)">
          <rect x="${padL}" y="6" width="9" height="9" rx="2" fill="#3b82f6" />
          <text x="${padL + 13}" y="14">聚合解码 (tok/s)</text>
          <circle cx="${padL + 114}" cy="10.5" r="3.5" fill="#10b981" />
          <text x="${padL + 122}" y="14">单路均速 (tok/s)</text>
          <text x="${W - padR}" y="14" text-anchor="end">底注: TTFT P50</text>
        </g>
        ${gridLines}
        ${rightTicks}
        ${barEls.join('')}
        ${polyline}
        ${dotEls.join('')}
        ${xLabels.join('')}
      </svg>
    `;
  }

  openSlotDetail(slotIndex) {
    const slot = this._slots[slotIndex];
    if (!slot) return;
    this.closeSlotDetail();

    const m = computeSlotMetrics(slot, performance.now());
    const badge = statusBadgeMeta(slot.status);
    const { thinkText, mainText } = parseThinkStream(slot.text || '');

    const thinkHtml = thinkText
      ? `<details class="think-block mb-3"><summary><span class="think-streaming-icon">${icon('brain', 'w-3.5 h-3.5')}</span><span>思考过程</span><span class="think-chevron">${icon('chevronDown')}</span></summary><div class="think-block-content">${renderMarkdown(thinkText)}</div></details>`
      : '';

    const renderedBody = mainText
      ? `<div class="prose-dark msg-text">${renderMarkdown(mainText)}</div>`
      : slot.error
        ? `<div class="text-rose-500 font-mono text-[12px]">[错误] ${escapeHtml(slot.error)}</div>`
        : `<div class="text-[var(--c-tx3)] text-[13px] italic">暂无输出内容</div>`;

    const statPills = [
      `TTFT ${formatMs(m.ttftMs)}`,
      `TG ${m.tgTps != null ? `${formatTpsNum(m.tgTps)} tok/s` : '—'}`,
      m.prefillTps != null ? `Prefill ${formatTpsNum(m.prefillTps)} tok/s` : null,
      `输出 ${m.tokens} tok`,
      m.promptTokens != null ? `输入 ${m.promptTokens} tok` : null,
      m.cachedTokens != null && m.cachedTokens > 0 ? `缓存命中 ${m.cachedTokens} tok` : null,
      m.draftAcceptPct != null ? `DFlash2 acc ${m.draftAcceptPct.toFixed(1)}%` : null,
      `耗时 ${formatSeconds(m.elapsedMs)}`,
    ].filter(Boolean);

    const backdrop = document.createElement('div');
    backdrop.id = 'cb-detail-modal';
    backdrop.className = 'modal-backdrop fixed inset-0 z-50 bg-black/55 backdrop-blur-[2px] flex items-center justify-center p-4';
    backdrop.innerHTML = `
      <div class="modal-panel w-full max-w-3xl max-h-[86vh] flex flex-col rounded-2xl border border-[var(--c-bd)] bg-[var(--c-card)] text-[var(--c-tx)] shadow-2xl overflow-hidden" role="dialog" aria-modal="true" aria-label="槽位详情">
        <div class="flex items-center justify-between gap-3 px-5 py-3.5 border-b border-[var(--c-bd)] bg-[var(--c-top)]">
          <div class="flex items-center gap-2 min-w-0">
            <span class="px-2 py-0.5 rounded-md text-[12px] font-mono font-semibold bg-[var(--c-hi)]">#${slotIndex + 1}</span>
            <span class="text-[14px] font-semibold truncate">${escapeHtml(slot.role)} · ${escapeHtml(slot.title)}</span>
            <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[11px] font-medium shrink-0 ${badge.cls}">
              <span class="w-1.5 h-1.5 rounded-full ${badge.dot}"></span>${badge.label}
            </span>
          </div>
          <div class="flex items-center gap-1.5 shrink-0">
            <button type="button" id="cb-detail-copy" class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-[var(--c-bd)] text-[11.5px] text-[var(--c-tx2)] hover:text-[var(--c-tx)] hover:bg-[var(--c-hi)] transition-colors">
              ${icon('copy', 'w-3.5 h-3.5')}
              <span>复制回答</span>
            </button>
            <button type="button" id="cb-detail-close" class="p-1.5 rounded-lg text-[var(--c-tx3)] hover:text-[var(--c-tx)] hover:bg-[var(--c-hi)] transition-colors" aria-label="关闭">
              ${icon('x')}
            </button>
          </div>
        </div>

        <!-- Timing stats strip -->
        <div class="flex flex-wrap items-center gap-1.5 px-5 py-2 border-b border-[var(--c-bd)] bg-[var(--c-bg)]">
          ${statPills.map((p) => `<span class="px-2 py-0.5 rounded-md border border-[var(--c-bd)] bg-[var(--c-card)] text-[11px] font-mono text-[var(--c-tx2)]">${escapeHtml(p)}</span>`).join('')}
        </div>

        <div class="flex-1 min-h-0 overflow-y-auto px-5 py-4 space-y-4">
          <div class="rounded-xl border border-[var(--c-bd)] bg-[var(--c-bg)] p-3.5">
            <div class="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[var(--c-tx3)] mb-1.5">
              <span>Prompt</span>
              ${slot.hasSharedContext ? '<span class="text-blue-500 font-normal normal-case">已注入共享 RAG 系统文档前缀</span>' : ''}
            </div>
            <div class="text-[13px] text-[var(--c-tx2)] whitespace-pre-wrap break-words leading-relaxed">${escapeHtml(slot.prompt)}</div>
          </div>

          <div id="cb-detail-answer">
            <div class="text-[11px] font-semibold uppercase tracking-wider text-[var(--c-tx3)] mb-2">Rendered Response</div>
            ${thinkHtml}
            ${renderedBody}
          </div>
        </div>
      </div>
    `;

    attachCopyButtons(backdrop);

    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) this.closeSlotDetail();
    });
    backdrop.querySelector('#cb-detail-close')?.addEventListener('click', () => this.closeSlotDetail());
    backdrop.querySelector('#cb-detail-copy')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const ok = await copyToClipboard(slot.text || '');
      const span = btn.querySelector('span');
      if (span) span.textContent = ok ? '已复制' : '复制失败';
      setTimeout(() => { if (span) span.textContent = '复制回答'; }, 1600);
    });

    document.body.appendChild(backdrop);
    this._detailModalEl = backdrop;
  }

  closeSlotDetail() {
    if (this._detailModalEl) {
      this._detailModalEl.remove();
      this._detailModalEl = null;
    }
  }

  openPromptEditor() {
    this.closePromptEditor();
    const specs = this._buildCurrentSlotSpecs(this._concurrency);
    const pack = getPresetPack(this._presetId);

    const backdrop = document.createElement('div');
    backdrop.id = 'cb-editor-modal';
    backdrop.className = 'modal-backdrop fixed inset-0 z-50 bg-black/55 backdrop-blur-[2px] flex items-center justify-center p-4';

    const buildRowsHtml = (items) => items.map((item, i) => `
      <div class="rounded-xl border border-[var(--c-bd)] bg-[var(--c-bg)] p-3 space-y-1.5" data-editor-row="${i}">
        <div class="flex items-center gap-2">
          <span class="px-1.5 py-0.5 rounded text-[11px] font-mono font-semibold bg-[var(--c-hi)] text-[var(--c-tx)]">#${i + 1}</span>
          <input type="text" class="cb-ed-role flex-1 px-2 py-1 text-[12px] rounded-md border border-[var(--c-bd)] bg-[var(--c-card)] text-[var(--c-tx)]" value="${escapeHtml(item.role)}" placeholder="角色/标签" />
        </div>
        <textarea rows="2" class="cb-ed-prompt w-full px-2.5 py-1.5 text-[12px] rounded-md border border-[var(--c-bd)] bg-[var(--c-card)] text-[var(--c-tx)] focus:outline-none focus:border-[var(--c-bd-hi)]">${escapeHtml(item.prompt)}</textarea>
      </div>
    `).join('');

    backdrop.innerHTML = `
      <div class="modal-panel w-full max-w-3xl max-h-[86vh] flex flex-col rounded-2xl border border-[var(--c-bd)] bg-[var(--c-card)] text-[var(--c-tx)] shadow-2xl overflow-hidden" role="dialog" aria-modal="true" aria-label="编辑与预览并发 Prompt">
        <div class="flex items-center justify-between gap-3 px-5 py-3.5 border-b border-[var(--c-bd)] bg-[var(--c-top)]">
          <div>
            <h3 class="text-[14px] font-semibold">编辑 / 预览 Prompt（${escapeHtml(pack.shortName)} · ${specs.length} 路）</h3>
            <p class="text-[11px] text-[var(--c-tx3)] mt-0.5">支持逐路修改或直接导入 JSON（数组/对象）与 TXT（空行或换行分隔）文件。</p>
          </div>
          <button type="button" id="cb-ed-close" class="p-1.5 rounded-lg text-[var(--c-tx3)] hover:text-[var(--c-tx)] hover:bg-[var(--c-hi)]" aria-label="关闭">
            ${icon('x')}
          </button>
        </div>

        <div class="flex flex-wrap items-center gap-2 px-5 py-2.5 border-b border-[var(--c-bd)] bg-[var(--c-bg)]">
          <label class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-[var(--c-bd)] bg-[var(--c-card)] text-[12px] text-[var(--c-tx2)] hover:bg-[var(--c-hi)] cursor-pointer transition-colors">
            ${icon('upload', 'w-3.5 h-3.5')}
            <span>导入 JSON / TXT 文件</span>
            <input type="file" id="cb-ed-file" accept=".json,.txt,application/json,text/plain" class="hidden" />
          </label>
          <button type="button" id="cb-ed-reset" class="px-2.5 py-1 rounded-lg border border-[var(--c-bd)] bg-[var(--c-card)] text-[12px] text-[var(--c-tx2)] hover:bg-[var(--c-hi)] transition-colors">
            恢复预设默认
          </button>
          <span id="cb-ed-msg" class="text-[11px] text-emerald-600 dark:text-emerald-400 ml-auto"></span>
        </div>

        <div id="cb-ed-list" class="flex-1 min-h-0 overflow-y-auto px-5 py-3 space-y-2.5">
          ${buildRowsHtml(specs)}
        </div>

        <div class="flex items-center justify-end gap-2 px-5 py-3 border-t border-[var(--c-bd)] bg-[var(--c-top)]">
          <button type="button" id="cb-ed-cancel" class="px-3.5 py-1.5 rounded-xl border border-[var(--c-bd)] text-[12px] text-[var(--c-tx2)] hover:bg-[var(--c-hi)]">取消</button>
          <button type="button" id="cb-ed-save" class="px-4 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-[12px] font-semibold">保存应用</button>
        </div>
      </div>
    `;

    const listEl = backdrop.querySelector('#cb-ed-list');
    const msgEl = backdrop.querySelector('#cb-ed-msg');

    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) this.closePromptEditor();
    });
    backdrop.querySelector('#cb-ed-close')?.addEventListener('click', () => this.closePromptEditor());
    backdrop.querySelector('#cb-ed-cancel')?.addEventListener('click', () => this.closePromptEditor());

    backdrop.querySelector('#cb-ed-file')?.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const text = await file.text().catch(() => '');
      const imported = parseImportedPrompts(text, file.name);
      if (imported.length === 0) {
        if (msgEl) msgEl.textContent = '未解析到有效 Prompt';
        return;
      }
      const padded = Array.from({ length: this._concurrency }, (_, i) => imported[i % imported.length]);
      if (listEl) listEl.innerHTML = buildRowsHtml(padded);
      if (msgEl) msgEl.textContent = `已导入 ${imported.length} 条 Prompt`;
      e.target.value = '';
    });

    backdrop.querySelector('#cb-ed-reset')?.addEventListener('click', () => {
      this._customSlotsByPack.delete(this._presetId);
      const defaults = this._buildCurrentSlotSpecs(this._concurrency);
      if (listEl) listEl.innerHTML = buildRowsHtml(defaults);
      if (msgEl) msgEl.textContent = '已恢复当前预设默认 Prompt';
    });

    backdrop.querySelector('#cb-ed-save')?.addEventListener('click', () => {
      const rows = [...backdrop.querySelectorAll('[data-editor-row]')];
      const nextCustom = rows.map((row, idx) => {
        const role = row.querySelector('.cb-ed-role')?.value?.trim() || `槽位 #${idx + 1}`;
        const prompt = row.querySelector('.cb-ed-prompt')?.value?.trim() || '';
        return { title: role, role, prompt };
      }).filter((item) => item.prompt.length > 0);

      if (nextCustom.length > 0) {
        this._customSlotsByPack.set(this._presetId, nextCustom);
        if (!this._running) {
          this._slots = this._buildCurrentSlotSpecs(this._concurrency).map((spec, i) => createSlotState(spec, i));
          this._rebuildGrid();
        }
      }
      this.closePromptEditor();
    });

    document.body.appendChild(backdrop);
    this._editorModalEl = backdrop;
  }

  closePromptEditor() {
    if (this._editorModalEl) {
      this._editorModalEl.remove();
      this._editorModalEl = null;
    }
  }

  _buildReportPayload() {
    const cfg = this._apiConfig();
    const pack = getPresetPack(this._presetId);
    return {
      model: this._getModel(),
      baseUrl: cfg.baseUrl,
      detectedServerSlots: this._detectedServerSlots,
      config: {
        concurrency: this._concurrency,
        preset_id: pack.id,
        preset_name: pack.name,
        max_tokens: this._maxTokens,
        thinking: this._thinking,
      },
      currentRun: this._lastRunResult,
      ladderRuns: this._ladderRuns,
    };
  }

  _triggerDownload(filename, content, mimeType) {
    const blob = new Blob([content], { type: mimeType });
    const url = typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
      ? URL.createObjectURL(blob)
      : '';
    if (!url) return;
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url);
  }

  exportJson() {
    const payload = buildReportJson(this._buildReportPayload());
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    this._triggerDownload(
      `concurrent-bench-${stamp}.json`,
      JSON.stringify(payload, null, 2),
      'application/json;charset=utf-8',
    );
    return payload;
  }

  exportCsv() {
    const csv = buildReportCsv(this._buildReportPayload());
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    this._triggerDownload(
      `concurrent-bench-${stamp}.csv`,
      csv,
      'text/csv;charset=utf-8',
    );
    return csv;
  }

  destroy() {
    this.stop();
    this._stopHudTicker();
    if (this._rafId !== null) {
      if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(this._rafId);
      } else {
        clearTimeout(this._rafId);
      }
      this._rafId = null;
    }
    this.closeSlotDetail();
    this.closePromptEditor();
    document.removeEventListener('keydown', this._onKeyDown);
  }
}
