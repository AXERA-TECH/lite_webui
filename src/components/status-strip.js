// Always-visible device/model status strip for the chat page.
// Reuses the same tempmon/monitor payload as the Health Panel so customers can
// watch temperature, load and memory without leaving the conversation.
import { store } from '../store.js';
import { icon } from '../icons.js';
import { fetchDeviceMetrics, statusStripValues } from '../device-metrics.js';

const REFRESH_MS = 1000;

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function shortModelName(name) {
  const raw = String(name || '').trim();
  if (!raw) return '';
  const base = raw.split('/').pop().replace(/\.gguf$/i, '');
  return base || raw;
}

function formatContext(tokens) {
  const value = Number(tokens);
  if (!Number.isFinite(value) || value <= 0) return '';
  if (value >= 1024) {
    const k = value / 1024;
    return `${Number.isInteger(k) ? k : k.toFixed(1)}K`;
  }
  return String(value);
}

function formatGb(value, digits = 1) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return '—';
  return digits === 0 ? number.toFixed(0) : number.toFixed(digits);
}

export class StatusStrip {
  constructor() {
    this.el = null;
    this._timer = null;
    this._pollingUrl = '';
    this._inFlight = false;
    this._values = null;
    this._peak = { npu: null, temp: null };
    this._error = '';
    this._noBoard = false;
    this._onVisibility = () => {
      if (document.hidden) this._stop();
      else this._start();
    };
    this._onSettings = () => this._syncSettings();
    this._onModelChanged = () => {
      this._peak = { npu: null, temp: null };
      this._renderHeader();
    };
    this._onSend = (event) => {
      const text = String(event?.detail?.text || '').trim();
      if (text === '/reset' || text === '/clean') this._peak = { npu: null, temp: null };
      this._renderValues();
    };
  }

  render() {
    this.el = document.createElement('div');
    this.el.className = 'status-strip flex flex-wrap md:flex-nowrap items-center gap-x-2 gap-y-1 px-4 py-1.5 border-b border-[var(--c-bd)] bg-[var(--c-card)] flex-shrink-0 whitespace-nowrap';
    this.el.innerHTML = this._template();
    this._bind();
    this._syncSettings();
    return this.el;
  }

  _template() {
    return `
      <div class="status-strip-model flex items-center gap-1.5 shrink-0 min-w-0"></div>
      <span class="w-px h-3.5 bg-[var(--c-bd)] shrink-0 hidden sm:block"></span>
      <div class="status-strip-metrics flex items-center gap-3 min-w-0 overflow-x-auto basis-full md:basis-auto md:flex-1 order-last md:order-none">
        <div class="status-strip-chips flex items-center gap-3">
          ${this._chip('cpu', 'CPU', 'text-sky-600 dark:text-sky-400')}
          ${this._chip('npu', 'NPU', 'text-violet-600 dark:text-violet-400', true)}
          ${this._chip('cmm', 'CMM', 'text-emerald-600 dark:text-emerald-400')}
          ${this._chip('os', 'OS', 'text-amber-600 dark:text-amber-400', false, 'hidden md:flex')}
          ${this._chip('temp', 'SoC', 'text-rose-600 dark:text-rose-400', true)}
          ${this._chip('ddr', 'DDR', 'text-sky-500 dark:text-sky-300', false, 'hidden lg:flex')}
        </div>
        <button type="button" class="status-strip-setup hidden items-center gap-1 rounded-md border border-dashed border-[var(--c-bd)] px-2 py-0.5 text-[10px] text-[var(--c-tx3)] hover:text-[var(--c-tx2)] hover:bg-[var(--c-hi)] transition-colors" title="Configure a read-only tempmon/monitor URL">
          状态源未配置 · 设置
        </button>
      </div>
      <div class="flex items-center gap-2 ml-auto pl-2 shrink-0">
        <span class="flex items-center gap-1 text-[10px] font-mono text-[var(--c-tx3)]" title="Live device status">
          <span class="status-strip-live w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>LIVE
        </span>
        <button type="button" class="status-strip-toggle rounded p-0.5 text-[var(--c-tx3)] hover:text-[var(--c-tx2)] hover:bg-[var(--c-hi)] transition-colors" aria-label="Collapse status strip" title="折叠 / 展开">
          ${icon('chevronDown')}
        </button>
        <button type="button" class="status-strip-detail rounded-md border border-[var(--c-bd)] px-2 py-0.5 text-[10px] text-[var(--c-tx2)] hover:bg-[var(--c-hi)] transition-colors" title="打开完整状态面板">详情</button>
      </div>
    `;
  }

  _chip(key, label, colorClass, peak = false, extraClass = '') {
    const responsiveAttr = extraClass ? ' data-responsive-hidden="1"' : '';
    const displayClass = extraClass || 'flex';
    return `<span class="items-center gap-1 ${displayClass}" data-chip="${key}"${responsiveAttr}>
      <span class="text-[10px] text-[var(--c-tx3)]">${label}</span>
      <span class="text-[11px] font-mono font-medium ${colorClass}" data-value="${key}">—</span>
      ${peak ? `<span class="text-[9px] font-mono text-[var(--c-tx3)]" data-peak="${key}"></span>` : ''}
    </span>`;
  }

  _bind() {
    this.el.querySelector('.status-strip-toggle')?.addEventListener('click', () => {
      const settings = store.getSettings();
      settings.statusStripCollapsed = !settings.statusStripCollapsed;
      store.saveSettings(settings);
      this._syncSettings();
    });
    this.el.querySelector('.status-strip-detail')?.addEventListener('click', () => {
      document.querySelector('#health-toggle-btn')?.click();
    });
    this.el.querySelector('.status-strip-setup')?.addEventListener('click', () => {
      document.querySelector('#settings-btn')?.click();
    });
    document.addEventListener('visibilitychange', this._onVisibility);
    document.addEventListener('settings:changed', this._onSettings);
    document.addEventListener('model:changed', this._onModelChanged);
    document.addEventListener('inputbar:send', this._onSend);
  }

  _syncSettings() {
    if (!this.el) return;
    const settings = store.getSettings();
    const visible = settings.showStatusStrip !== false;
    this.el.classList.toggle('hidden', !visible);
    const metrics = this.el.querySelector('.status-strip-metrics');
    const collapsed = settings.statusStripCollapsed === true;
    metrics?.classList.toggle('hidden', collapsed);
    this.el.querySelector('.status-strip-toggle')?.setAttribute('aria-label', collapsed ? 'Expand status strip' : 'Collapse status strip');
    this._renderHeader();
    this._renderSourceState();
    this._renderValues();

    const url = settings.deviceMetricsUrl;
    if (!visible || !url || document.hidden) {
      this._stop();
      this._pollingUrl = '';
    } else if (!this._timer || this._pollingUrl !== url) {
      this._pollingUrl = url;
      this._start();
    }
  }

  _renderHeader() {
    const mount = this.el?.querySelector('.status-strip-model');
    if (!mount) return;
    const params = new URLSearchParams(window.location.search);
    const conv = store.getCurrentConversation();
    const activeEp = store.getActiveEndpoint();
    const selectedModel = activeEp ? store.getCurrentModel(activeEp.baseUrl) : store.getCurrentModel();
    const model = params.get('modelName')
      || shortModelName(selectedModel)
      || shortModelName(conv?.model)
      || shortModelName(params.get('model'));
    const context = Number(params.get('ctx') || params.get('context')) || Number(store.getSettings().contextLimitTokens);
    const mtp = params.get('mtp');
    const reasoning = params.get('reasoning');
    const chips = [];
    const contextLabel = formatContext(context);
    if (contextLabel) chips.push(`<span class="text-[10px] font-mono text-[var(--c-tx3)] border border-[var(--c-bd)] rounded px-1 py-px">${escapeHtml(contextLabel)}</span>`);
    if (mtp === '1' || mtp === '0') chips.push(`<span class="text-[10px] font-mono text-[var(--c-tx3)] border border-[var(--c-bd)] rounded px-1 py-px">MTP ${mtp === '1' ? 'on' : 'off'}</span>`);
    if (reasoning) chips.push(`<span class="text-[10px] font-mono text-[var(--c-tx3)] border border-[var(--c-bd)] rounded px-1 py-px">Reasoning ${escapeHtml(reasoning)}</span>`);
    mount.innerHTML = `
      <span class="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0"></span>
      <span class="text-[11px] font-medium text-[var(--c-tx2)] truncate max-w-[220px]" title="${escapeHtml(model)}">${escapeHtml(model || 'No model')}</span>
      ${chips.join('')}
    `;
  }

  _renderSourceState() {
    const setup = this.el?.querySelector('.status-strip-setup');
    const metrics = this.el?.querySelector('.status-strip-metrics');
    if (!setup || !metrics) return;
    const hasSource = Boolean(store.getSettings().deviceMetricsUrl);
    setup.classList.toggle('hidden', hasSource);
    setup.classList.toggle('flex', !hasSource);
    const chipsWrapper = metrics.querySelector('.status-strip-chips');
    chipsWrapper?.classList.toggle('hidden', !hasSource);
    chipsWrapper?.classList.toggle('flex', hasSource);
    metrics.querySelectorAll('[data-chip]').forEach(chip => {
      if (!hasSource) {
        chip.classList.add('hidden');
      } else if (chip.dataset.responsiveHidden) {
        // Keep Tailwind responsive breakpoint classes (hidden md:flex / hidden lg:flex) intact
        chip.classList.add('hidden');
      } else {
        chip.classList.remove('hidden');
      }
    });
    const live = this.el.querySelector('.status-strip-live');
    if (live) {
      live.classList.remove('bg-emerald-500', 'bg-amber-400', 'bg-rose-500', 'animate-pulse');
      if (!hasSource) live.classList.add('bg-amber-400');
      else if (this._error && !this._values) live.classList.add('bg-rose-500');
      else live.classList.add('bg-emerald-500', 'animate-pulse');
      live.parentElement.title = !hasSource ? '未配置状态源' : this._error ? this._error : 'Live device status';
    }
  }

  _renderValues() {
    if (!this.el) return;
    const v = this._values;
    const set = (key, text) => {
      const el = this.el.querySelector(`[data-value="${key}"]`);
      if (el) el.textContent = text;
    };
    set('cpu', v?.cpu == null ? '—' : `${Math.round(v.cpu)}%`);
    set('npu', v?.npu == null ? '—' : `${Math.round(v.npu)}%`);
    set('cmm', v?.cmmTotalGb ? `${formatGb(v.cmmUsedGb, 1)}/${formatGb(v.cmmTotalGb, 0)}G` : '—');
    set('os', v?.osTotalGb ? `${formatGb(v.osUsedGb, 1)}/${formatGb(v.osTotalGb, 0)}G` : '—');
    set('temp', v?.temp == null ? '—' : `${v.temp.toFixed(1)}°C`);
    set('ddr', v?.ddr == null ? '—' : `${v.ddr.toFixed(1)}G/s`);
    const npuPeak = this.el.querySelector('[data-peak="npu"]');
    if (npuPeak) npuPeak.textContent = this._peak.npu == null ? '' : `↑${Math.round(this._peak.npu)}%`;
    const tempPeak = this.el.querySelector('[data-peak="temp"]');
    if (tempPeak) tempPeak.textContent = this._peak.temp == null ? '' : `↑${this._peak.temp.toFixed(1)}°`;
  }

  _start() {
    this._stop();
    const settings = store.getSettings();
    if (settings.showStatusStrip === false || !settings.deviceMetricsUrl) {
      this._renderSourceState();
      return;
    }
    this._pollingUrl = settings.deviceMetricsUrl;
    this._refresh();
    this._timer = setInterval(() => this._refresh(), REFRESH_MS);
  }

  _stop() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
  }

  async _refresh() {
    const url = store.getSettings().deviceMetricsUrl;
    if (!url || this._inFlight || document.hidden) return;
    this._inFlight = true;
    try {
      const payload = await fetchDeviceMetrics(url);
      const values = statusStripValues(payload, store.getActiveEndpoint()?.baseUrl);
      this._error = '';
      this._noBoard = !values;
      if (values) {
        this._values = values;
        if (values.npu != null) this._peak.npu = Math.max(this._peak.npu ?? 0, values.npu);
        if (values.temp != null) this._peak.temp = Math.max(this._peak.temp ?? 0, values.temp);
      }
    } catch (error) {
      this._error = error?.message || String(error);
    } finally {
      this._inFlight = false;
      this._renderSourceState();
      this._renderValues();
    }
  }

  destroy() {
    this._stop();
    document.removeEventListener('visibilitychange', this._onVisibility);
    document.removeEventListener('settings:changed', this._onSettings);
    document.removeEventListener('model:changed', this._onModelChanged);
    document.removeEventListener('inputbar:send', this._onSend);
  }
}
