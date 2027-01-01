import {
  DEFAULT_THINKING_MODE,
  normalizeReasoningEffort,
  normalizeThinkingMode,
  sanitizeGenerationParameters,
} from './generation-parameters.js';
import { DEFAULT_CONTEXT_LIMIT_TOKENS, normalizeContextLimitTokens } from './context.js';

// LocalStorage keys
const KEYS = {
  MODEL_GENERATION: 'lw_model_generation_v1',
  SETTINGS: 'lw_settings',
  CONVERSATIONS: 'lw_conversations',
  CURRENT_CONV: 'lw_current_conv',
  MODEL_CAPS: 'lw_model_caps',
  AVAILABLE_MODELS: 'lw_available_models',
  MODEL_SELECTIONS: 'lw_model_selections',
  ENDPOINTS: 'lw_endpoints',
  ACTIVE_ENDPOINT: 'lw_active_endpoint',
  PROMPTS: 'lw_prompts',
  CONCURRENT_LAUNCH: 'lw_concurrent_launch',
};

const DEFAULT_SETTINGS = {
  apiKey: '',
  baseUrl: 'http://127.0.0.1:8000',
  theme: 'light',
  contextLimitTokens: DEFAULT_CONTEXT_LIMIT_TOKENS,
  // Follow the runtime's real n_ctx from /props until the user overrides it.
  contextLimitAuto: true,
  contextResetThresholdPercent: 85,
  temperature: null,
  maxTokens: null,
  topP: null,
  systemPrompt: '',
  // Multimodal video: the browser samples N stills and sends them as images
  videoFrames: 8,
  videoFrameMaxSide: 448,
  // 0 = auto: sized from the model context window.
  documentMaxChars: 0,
  // VoxCPM2-style raw PCM streaming. Non-streaming WAV remains the fallback.
  streamTTS: true,
  // Thinking controls: 'off' is the product default; 'auto' sends nothing.
  thinkingMode: DEFAULT_THINKING_MODE,
  reasoningEffort: 'default',
  // Chat status strip: always-visible device/model telemetry.
  showStatusStrip: true,
  statusStripCollapsed: false,
  // Optional read-only AX8860 aggregator, e.g. http://192.0.2.20:8888/api/all
  deviceMetricsUrl: '',
};

// /props capability lookups are per endpoint and stable for a server session.
const effortSupportCache = new Map();
// Server-advertised modalities (from /v1/models or /props) scoped by normalized baseUrl.
const detectedModelCapsCache = new Map();

const DEFAULT_PROMPTS = [
  {
    id: 'builtin-code-review',
    name: 'Code review',
    content: 'Please review the following code. Focus on correctness, security, performance, maintainability, and edge cases. Give concrete patches or pseudocode for each issue.',
    builtin: true,
  },
  {
    id: 'builtin-explain',
    name: 'Explain simply',
    content: 'Explain the following concept step by step for a developer. Use analogies where useful, then finish with a short summary and three self-check questions.',
    builtin: true,
  },
  {
    id: 'builtin-refactor',
    name: 'Refactor plan',
    content: 'Refactor the following implementation. Preserve behavior, explain the design tradeoffs, and provide the complete refactored version plus tests you would add.',
    builtin: true,
  },
  {
    id: 'builtin-maclaurin-spec',
    name: 'Maclaurin series (Spec Decode)',
    content: 'Derive the Maclaurin series up to the x^7 term for e^x, sin(x), cos(x), and ln(1+x) step by step, then use them to evaluate lim_{x->0} (sin(x) - x + x^3/6) / x^5.',
    builtin: true,
  },
];

export function normalizeBaseUrl(baseUrl) {
  const raw = String(baseUrl || '').trim();
  if (!raw) return DEFAULT_SETTINGS.baseUrl;
  // OpenAI-compatible UIs are frequently given a copied Base URL ending in /v1.
  // LiteWebUI appends /v1/... itself, so normalize both styles to the server root.
  return raw
    .replace(/\/+$/, '')
    .replace(/\/v1$/i, '');
}

function normalizeDeviceMetricsUrl(value) {
  const raw = String(value || '').trim();
  if (!/^https?:\/\//i.test(raw)) return '';
  return raw.replace(/\/+$/, '');
}

export function normalizeRelayUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw.replace(/\/+$/, '');
  if (raw.startsWith('/') && !raw.startsWith('//')) return raw.replace(/\/+$/, '') || '/';
  return '';
}

function normalizeParallelCount(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 1) return null;
  return Math.min(16, Math.max(1, Math.round(num)));
}

function isCapabilityRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return ['text', 'image', 'audio', 'imageGen', 'tts'].some((key) => key in value);
}

function isLegacyCapabilityMap(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = Object.values(value);
  return entries.length > 0 && entries.every(isCapabilityRecord);
}

function normalizeSettings(settings = {}) {
  const merged = { ...DEFAULT_SETTINGS, ...settings };
  const contextResetThresholdPercent = Number(merged.contextResetThresholdPercent);
  const temperature = merged.temperature === '' || merged.temperature === null || merged.temperature === undefined
    ? null : Number(merged.temperature);
  const maxTokens = merged.maxTokens === '' || merged.maxTokens === null || merged.maxTokens === undefined
    ? null : Number(merged.maxTokens);
  const topP = merged.topP === '' || merged.topP === null || merged.topP === undefined
    ? null : Number(merged.topP);

  merged.baseUrl = normalizeBaseUrl(merged.baseUrl);
  merged.contextLimitTokens = normalizeContextLimitTokens(merged.contextLimitTokens);

  merged.contextResetThresholdPercent = Number.isFinite(contextResetThresholdPercent)
    ? Math.min(95, Math.max(50, Math.round(contextResetThresholdPercent)))
    : DEFAULT_SETTINGS.contextResetThresholdPercent;

  merged.temperature = Number.isFinite(temperature) && temperature >= 0 && temperature <= 2
    ? temperature : DEFAULT_SETTINGS.temperature;
  merged.maxTokens = Number.isFinite(maxTokens) && maxTokens > 0
    ? Math.round(maxTokens) : DEFAULT_SETTINGS.maxTokens;
  merged.topP = Number.isFinite(topP) && topP >= 0 && topP <= 1
    ? topP : DEFAULT_SETTINGS.topP;
  merged.systemPrompt = typeof merged.systemPrompt === 'string' ? merged.systemPrompt : '';

  const videoFrames = Number(merged.videoFrames);
  merged.videoFrames = Number.isFinite(videoFrames) && videoFrames >= 1
    ? Math.min(32, Math.round(videoFrames))
    : DEFAULT_SETTINGS.videoFrames;

  merged.streamTTS = merged.streamTTS !== false;
  merged.thinkingMode = normalizeThinkingMode(merged.thinkingMode);
  merged.reasoningEffort = normalizeReasoningEffort(merged.reasoningEffort);
  merged.showStatusStrip = merged.showStatusStrip !== false;
  merged.statusStripCollapsed = merged.statusStripCollapsed === true;
  merged.deviceMetricsUrl = normalizeDeviceMetricsUrl(merged.deviceMetricsUrl);

  const videoFrameMaxSide = Number(merged.videoFrameMaxSide);
  merged.videoFrameMaxSide = Number.isFinite(videoFrameMaxSide) && videoFrameMaxSide >= 64
    ? Math.min(1024, Math.round(videoFrameMaxSide))
    : DEFAULT_SETTINGS.videoFrameMaxSide;

  const documentMaxChars = Number(merged.documentMaxChars);
  merged.documentMaxChars = Number.isFinite(documentMaxChars) && documentMaxChars >= 1000
    ? Math.min(2000000, Math.round(documentMaxChars))
    : 0;

  return merged;
}

function normalizePrompt(prompt = {}, index = 0) {
  const name = typeof prompt.name === 'string' && prompt.name.trim()
    ? prompt.name.trim().slice(0, 80)
    : `Prompt ${index + 1}`;
  const content = typeof prompt.content === 'string' ? prompt.content : '';
  return {
    id: typeof prompt.id === 'string' && prompt.id ? prompt.id : uuid(),
    name,
    content,
    builtin: prompt.builtin === true,
  };
}

function normalizePrompts(prompts) {
  if (!Array.isArray(prompts)) return [];
  const seen = new Set();
  return prompts
    .map((prompt, index) => normalizePrompt(prompt, index))
    .filter((prompt) => {
      if (!prompt.content.trim() || seen.has(prompt.id)) return false;
      seen.add(prompt.id);
      return true;
    });
}

function load(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function save(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (e) {
    if (e?.name === 'QuotaExceededError' || e?.code === 22) {
      console.warn('[store] localStorage quota exceeded — conversation not persisted');
    } else {
      throw e;
    }
  }
}

function uuid() {
  return crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2) + Date.now().toString(36);
}

export const store = {
  getModelGenerationConfig(baseUrl, modelId) {
    const profiles = load(KEYS.MODEL_GENERATION, {});
    const models = profiles?.[normalizeBaseUrl(baseUrl)];
    const profile = models && Object.hasOwn(models, modelId) ? models[modelId] : null;
    if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
      return { enabled: false, parameters: {}, exists: false };
    }
    return { enabled: profile.enabled === true, parameters: sanitizeGenerationParameters(profile.parameters), exists: true };
  },

  saveModelGenerationConfig(baseUrl, modelId, config) {
    if (!modelId) return;
    const saved = load(KEYS.MODEL_GENERATION, {});
    const profiles = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
    const url = normalizeBaseUrl(baseUrl);
    const models = profiles[url] && typeof profiles[url] === 'object' && !Array.isArray(profiles[url]) ? profiles[url] : {};
    const previous = this.getModelGenerationConfig(url, modelId);
    const parameters = config?.parameters === undefined ? previous.parameters : config.parameters;
    save(KEYS.MODEL_GENERATION, { ...profiles, [url]: { ...models, [modelId]: {
      enabled: config?.enabled === true,
      parameters: sanitizeGenerationParameters(parameters),
    } } });
  },

  getGenerationParameters(baseUrl, modelId) {
    const profile = this.getModelGenerationConfig(baseUrl, modelId);
    if (profile.enabled) return profile.parameters;
    const { temperature, topP, maxTokens } = this.getSettings();
    return sanitizeGenerationParameters({ temperature, topP, maxTokens });
  },

  getSettings() {
    return normalizeSettings(load(KEYS.SETTINGS, {}));
  },

  saveSettings(settings) {
    save(KEYS.SETTINGS, normalizeSettings(settings));
  },

  getThinkingParameters() {
    const { thinkingMode, reasoningEffort } = this.getSettings();
    return { thinkingMode, reasoningEffort };
  },

  setThinkingMode(mode) {
    const settings = this.getSettings();
    settings.thinkingMode = normalizeThinkingMode(mode);
    this.saveSettings(settings);
    return settings.thinkingMode;
  },

  setReasoningEffort(level) {
    const settings = this.getSettings();
    settings.reasoningEffort = normalizeReasoningEffort(level);
    this.saveSettings(settings);
    return settings.reasoningEffort;
  },

  getConversations() {
    return load(KEYS.CONVERSATIONS, []);
  },

  saveConversations(conversations) {
    save(KEYS.CONVERSATIONS, conversations);
  },

  getCurrentConversationId() {
    try {
      return localStorage.getItem(KEYS.CURRENT_CONV) || null;
    } catch {
      return null;
    }
  },

  setCurrentConversationId(id) {
    try {
      if (id) {
        localStorage.setItem(KEYS.CURRENT_CONV, id);
      } else {
        localStorage.removeItem(KEYS.CURRENT_CONV);
      }
    } catch {
      // Ignore storage errors in restricted environments
    }
  },

  getCurrentConversation() {
    const id = this.getCurrentConversationId();
    if (!id) return null;
    const convs = this.getConversations();
    return convs.find(c => c.id === id) || null;
  },

  getAvailableModels(baseUrl = this.getSettings().baseUrl) {
    const catalogs = load(KEYS.AVAILABLE_MODELS, {});
    const list = catalogs[normalizeBaseUrl(baseUrl)];
    return Array.isArray(list) ? [...new Set(list.filter(Boolean))].sort() : [];
  },

  saveAvailableModels(baseUrl, models) {
    const catalogs = load(KEYS.AVAILABLE_MODELS, {});
    catalogs[normalizeBaseUrl(baseUrl)] = Array.isArray(models)
      ? [...new Set(models.filter(Boolean))].sort()
      : [];
    save(KEYS.AVAILABLE_MODELS, catalogs);
  },

  getCurrentModel(baseUrl = this.getSettings().baseUrl) {
    const selections = load(KEYS.MODEL_SELECTIONS, {});
    const selected = selections[normalizeBaseUrl(baseUrl)];
    return typeof selected === 'string' ? selected : '';
  },

  setCurrentModel(baseUrl, modelId) {
    const selections = load(KEYS.MODEL_SELECTIONS, {});
    const normalizedUrl = normalizeBaseUrl(baseUrl);
    if (modelId) {
      selections[normalizedUrl] = modelId;
    } else {
      delete selections[normalizedUrl];
    }
    save(KEYS.MODEL_SELECTIONS, selections);
  },

  setDetectedModelCapabilities(baseUrl, capsByModel = {}) {
    const base = normalizeBaseUrl(baseUrl);
    if (!base || !capsByModel || typeof capsByModel !== 'object') return false;
    const prev = detectedModelCapsCache.get(base) || {};
    let changed = false;
    const next = { ...prev };
    for (const [modelId, caps] of Object.entries(capsByModel)) {
      if (!modelId || !caps || typeof caps !== 'object') continue;
      const merged = { ...(prev[modelId] || {}), ...caps };
      if (JSON.stringify(prev[modelId] || {}) !== JSON.stringify(merged)) {
        next[modelId] = merged;
        changed = true;
      }
    }
    if (changed) detectedModelCapsCache.set(base, next);
    return changed;
  },

  getDetectedModelCapabilities(baseUrl = (this.getActiveEndpoint()?.baseUrl || this.getSettings().baseUrl)) {
    const base = normalizeBaseUrl(baseUrl);
    return detectedModelCapsCache.get(base) || {};
  },

  getUserModelCapabilities(baseUrl = (this.getActiveEndpoint()?.baseUrl || this.getSettings().baseUrl)) {
    const raw = load(KEYS.MODEL_CAPS, {});
    if (isLegacyCapabilityMap(raw)) return raw;
    const caps = raw[normalizeBaseUrl(baseUrl)];
    return caps && typeof caps === 'object' && !Array.isArray(caps) ? caps : {};
  },

  getModelCapabilities(baseUrl = (this.getActiveEndpoint()?.baseUrl || this.getSettings().baseUrl)) {
    const userCaps = this.getUserModelCapabilities(baseUrl);
    const detected = this.getDetectedModelCapabilities(baseUrl);
    if (!Object.keys(detected).length) return userCaps;
    const merged = { ...detected };
    for (const [modelId, override] of Object.entries(userCaps)) {
      merged[modelId] = { ...(merged[modelId] || {}), ...override };
    }
    return merged;
  },

  saveModelCapabilities(baseUrlOrCaps, maybeCaps) {
    if (maybeCaps === undefined) {
      save(KEYS.MODEL_CAPS, baseUrlOrCaps);
      return;
    }

    const raw = load(KEYS.MODEL_CAPS, {});
    const nested = isLegacyCapabilityMap(raw) ? {} : raw;
    nested[normalizeBaseUrl(baseUrlOrCaps)] = maybeCaps;
    save(KEYS.MODEL_CAPS, nested);
  },

  getEndpoints() {
    const saved = load(KEYS.ENDPOINTS, null);
    if (Array.isArray(saved) && saved.length > 0) return saved;
    const settings = this.getSettings();
    return [{ id: 'default', name: 'Default', baseUrl: settings.baseUrl, apiKey: settings.apiKey }];
  },

  saveEndpoints(endpoints) {
    if (!Array.isArray(endpoints) || endpoints.length === 0) return;
    const normalized = endpoints.map(ep => ({
      ...ep,
      baseUrl: normalizeBaseUrl(ep.baseUrl),
    }));
    save(KEYS.ENDPOINTS, normalized);
  },

  getActiveEndpointId() {
    try {
      const saved = localStorage.getItem(KEYS.ACTIVE_ENDPOINT);
      if (saved) return saved;
    } catch {
      // Fall back to first endpoint
    }
    return this.getEndpoints()[0]?.id || 'default';
  },

  setActiveEndpointId(id) {
    try {
      localStorage.setItem(KEYS.ACTIVE_ENDPOINT, id);
    } catch {
      // Ignore storage errors in restricted environments
    }
  },

  getConcurrentLaunchConfig() {
    const saved = load(KEYS.CONCURRENT_LAUNCH, null);
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
      return { mode: null, parallel: null, relayUrl: '' };
    }
    return {
      mode: saved.mode === 'concurrent' || saved.mode === 'chat' ? saved.mode : null,
      parallel: normalizeParallelCount(saved.parallel),
      relayUrl: normalizeRelayUrl(saved.relayUrl),
    };
  },

  saveConcurrentLaunchConfig(patch = {}) {
    const prev = this.getConcurrentLaunchConfig();
    const next = {
      mode: patch.mode !== undefined
        ? (patch.mode === 'concurrent' || patch.mode === 'chat' ? patch.mode : null)
        : prev.mode,
      parallel: patch.parallel !== undefined
        ? normalizeParallelCount(patch.parallel)
        : prev.parallel,
      relayUrl: patch.relayUrl !== undefined
        ? normalizeRelayUrl(patch.relayUrl)
        : prev.relayUrl,
    };
    save(KEYS.CONCURRENT_LAUNCH, next);
    return next;
  },

  getConcurrentRelayUrl() {
    return this.getConcurrentLaunchConfig().relayUrl;
  },

  setConcurrentRelayUrl(relayUrl) {
    return this.saveConcurrentLaunchConfig({ relayUrl }).relayUrl;
  },

  applyLaunchParameters(params = new URLSearchParams(window.location.search)) {
    const rawMode = String(params.get('mode') || '').trim().toLowerCase();
    const mode = rawMode === 'concurrent' || rawMode === 'chat' ? rawMode : null;
    const parallel = normalizeParallelCount(params.get('parallel'));
    const relayUrl = normalizeRelayUrl(params.get('relay'));

    if (mode || parallel !== null || relayUrl) {
      const patch = {};
      if (mode) patch.mode = mode;
      if (parallel !== null) patch.parallel = parallel;
      if (relayUrl) patch.relayUrl = relayUrl;
      this.saveConcurrentLaunchConfig(patch);
    }

    const rawBaseUrl = params.get('api') || params.get('apiBaseUrl') || params.get('endpoint');
    const hasValidBaseUrl = Boolean(rawBaseUrl && /^https?:\/\//i.test(rawBaseUrl));

    if (!hasValidBaseUrl) {
      // Allow standalone ?metrics=... when launching concurrent mode without ?api=...
      const rawMetricsOnly = params.get('metrics') || params.get('deviceMetrics');
      if (rawMetricsOnly && /^https?:\/\//i.test(rawMetricsOnly)) {
        const settings = this.getSettings();
        settings.deviceMetricsUrl = rawMetricsOnly.replace(/\/+$/, '');
        this.saveSettings(settings);
      }
      if (!mode && parallel === null && !relayUrl) return null;
      return {
        baseUrl: null,
        modelId: params.get('model') || null,
        endpointId: null,
        contextTokens: NaN,
        mode,
        parallel,
        relayUrl: relayUrl || null,
      };
    }

    const baseUrl = normalizeBaseUrl(rawBaseUrl);
    if (!baseUrl) return null;

    const endpoints = this.getEndpoints();
    const existing = endpoints.find(endpoint => endpoint.baseUrl === baseUrl);
    let endpointId = existing?.id;
    if (!existing) {
      endpointId = uuid();
      endpoints.push({
        id: endpointId,
        name: params.get('apiName') || 'Launched endpoint',
        baseUrl,
        apiKey: '',
      });
    }
    this.saveEndpoints(endpoints);
    this.setActiveEndpointId(endpointId);

    const modelId = params.get('model');
    if (modelId) {
      this.saveAvailableModels(baseUrl, [modelId]);
      this.setCurrentModel(baseUrl, modelId);
    }

    // Model Manager knows the runtime's real context window; honour it so the
    // client-side limit matches the server instead of the 8K default.
    const contextTokens = Number(params.get('ctx') || params.get('context'));
    const rawMetrics = params.get('metrics') || params.get('deviceMetrics');
    if ((Number.isFinite(contextTokens) && contextTokens > 0) || (rawMetrics && /^https?:\/\//i.test(rawMetrics))) {
      const settings = this.getSettings();
      if (Number.isFinite(contextTokens) && contextTokens > 0) {
        settings.contextLimitTokens = normalizeContextLimitTokens(contextTokens);
        settings.contextLimitAuto = false;
      }
      if (rawMetrics && /^https?:\/\//i.test(rawMetrics)) {
        settings.deviceMetricsUrl = rawMetrics.replace(/\/+$/, '');
      }
      this.saveSettings(settings);
    }

    return {
      baseUrl,
      modelId: modelId || null,
      endpointId,
      contextTokens,
      mode,
      parallel,
      relayUrl: relayUrl || null,
    };
  },

  /**
   * Ask the runtime for its real context window. llama-server exposes it at
   * /props -> default_generation_settings.n_ctx, which reflects the actual -c.
   */
  async detectServerContext(baseUrl, apiKey = '') {
    const raw = String(baseUrl || '').trim();
    if (!raw) return null;
    const base = normalizeBaseUrl(raw);
    if (!base) return null;
    const key = apiKey || this.getEndpoints().find(ep => ep.baseUrl === base)?.apiKey || '';
    const options = key
      ? { cache: 'no-store', headers: { Authorization: `Bearer ${key}` } }
      : { cache: 'no-store' };
    try {
      const response = await fetch(`${base}/props`, options);
      if (!response.ok) return null;
      const payload = await response.json();
      // Also capture server-advertised modalities from /props (llama-server exposes
      // modalities: { vision, video, audio } alongside model_alias / model_path).
      const mods = payload?.modalities;
      if (mods && typeof mods === 'object') {
        const capRecord = {};
        if (typeof mods.vision === 'boolean' || typeof mods.video === 'boolean') {
          capRecord.image = Boolean(mods.vision || mods.video);
        }
        if (typeof mods.audio === 'boolean') {
          capRecord.audio = mods.audio;
        }
        if (Object.keys(capRecord).length) {
          const targets = new Set([
            payload.model_alias,
            payload.model_path,
            this.getCurrentModel(base),
          ].filter(Boolean));
          const capsMap = {};
          for (const id of targets) capsMap[id] = capRecord;
          if (this.setDetectedModelCapabilities(base, capsMap) && typeof document !== 'undefined') {
            document.dispatchEvent(new CustomEvent('caps:changed'));
          }
        }
      }
      const nCtx = Number(payload?.default_generation_settings?.n_ctx);
      return Number.isFinite(nCtx) && nCtx > 0 ? normalizeContextLimitTokens(nCtx) : null;
    } catch {
      return null;
    }
  },

  /** Whether the server's chat template understands reasoning_effort (null = unknown). */
  async detectReasoningEffortSupport(baseUrl, modelId = '', apiKey = '') {
    const raw = String(baseUrl || '').trim();
    if (!raw) return null;
    const base = normalizeBaseUrl(raw);
    if (!base) return null;
    // Router-mode servers expose per-model caps, so keep the model in the key.
    const cacheKey = `${base}|${modelId || ''}`;
    if (effortSupportCache.has(cacheKey)) return effortSupportCache.get(cacheKey);
    const key = apiKey || this.getEndpoints().find(ep => ep.baseUrl === base)?.apiKey || '';
    const options = key
      ? { cache: 'no-store', headers: { Authorization: `Bearer ${key}` } }
      : { cache: 'no-store' };
    let supported = null;
    try {
      const response = await fetch(`${base}/props`, options);
      if (response.ok) {
        const payload = await response.json();
        const caps = payload?.chat_template_caps;
        if (caps && typeof caps === 'object' && 'supports_reasoning_effort' in caps) {
          supported = caps.supports_reasoning_effort === true;
        }
      }
    } catch {
      supported = null;
    }
    // Only cache definitive server answers so transient errors can be retried.
    if (supported !== null) effortSupportCache.set(cacheKey, supported);
    return supported;
  },

  /** Apply a detected context window unless the user pinned one manually. */
  applyDetectedContext(nCtx) {
    if (!Number.isFinite(nCtx) || nCtx <= 0) return false;
    const settings = this.getSettings();
    if (settings.contextLimitAuto === false) return false;
    if (settings.contextLimitTokens === nCtx) return false;
    settings.contextLimitTokens = nCtx;
    this.saveSettings(settings);
    return true;
  },

  getActiveEndpoint() {
    const id = this.getActiveEndpointId();
    const eps = this.getEndpoints();
    return eps.find(ep => ep.id === id) || eps[0] || null;
  },

  getPrompts() {
    const saved = load(KEYS.PROMPTS, null);
    const custom = normalizePrompts(saved);
    // Built-ins are not persisted, so future releases can update them without
    // migrating every browser's localStorage.
    if (custom.length === 0) return [...DEFAULT_PROMPTS];
    const builtin = DEFAULT_PROMPTS.filter((prompt) => !custom.some((item) => item.id === prompt.id));
    return [...builtin, ...custom];
  },

  savePrompt({ id, name, content }) {
    const prompts = this.getPrompts();
    const normalized = normalizePrompt({
      id,
      name,
      content,
      builtin: prompts.find((prompt) => prompt.id === id)?.builtin === true,
    });
    if (!normalized.content.trim()) return null;

    const existing = prompts.find((prompt) => prompt.id === normalized.id);
    const next = existing
      ? prompts.map((prompt) => (prompt.id === normalized.id ? { ...prompt, ...normalized } : prompt))
      : [...prompts, normalized];
    save(KEYS.PROMPTS, next.filter((prompt) => !prompt.builtin));
    return normalized;
  },

  deletePrompt(id) {
    const prompts = this.getPrompts();
    const target = prompts.find((prompt) => prompt.id === id);
    if (!target || target.builtin) return false;
    save(KEYS.PROMPTS, prompts.filter((prompt) => prompt.id !== id && !prompt.builtin));
    return true;
  },

  createConversation(model) {
    const conv = {
      id: uuid(),
      title: 'New Chat',
      model: model || '',
      messages: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const convs = this.getConversations();
    convs.unshift(conv);
    this.saveConversations(convs);
    return conv;
  },

  addMessage(convId, message) {
    const convs = this.getConversations();
    const idx = convs.findIndex(c => c.id === convId);
    if (idx === -1) return;
    convs[idx].messages.push(message);
    convs[idx].updatedAt = new Date().toISOString();
    this.saveConversations(convs);
  },

  updateLastAssistantMessage(convId, content) {
    const convs = this.getConversations();
    const idx = convs.findIndex(c => c.id === convId);
    if (idx === -1) return;
    const msgs = convs[idx].messages;
    // Find last assistant message
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].role === 'assistant') {
        msgs[i].content = content;
        msgs[i].timestamp = new Date().toISOString();
        break;
      }
    }
    convs[idx].updatedAt = new Date().toISOString();
    this.saveConversations(convs);
  },

  updateMessage(convId, timestamp, updates) {
    const convs = this.getConversations();
    const idx = convs.findIndex(c => c.id === convId);
    if (idx === -1) return;
    const msgIdx = convs[idx].messages.findIndex(m => m.timestamp === timestamp);
    if (msgIdx === -1) return;
    convs[idx].messages[msgIdx] = { ...convs[idx].messages[msgIdx], ...updates };
    convs[idx].updatedAt = new Date().toISOString();
    this.saveConversations(convs);
  },

  clearMessages(convId) {
    const convs = this.getConversations();
    const idx = convs.findIndex(c => c.id === convId);
    if (idx === -1) return;
    convs[idx].messages = [];
    convs[idx].updatedAt = new Date().toISOString();
    this.saveConversations(convs);
  },

  removeLastMessage(convId) {
    const convs = this.getConversations();
    const idx = convs.findIndex(c => c.id === convId);
    if (idx === -1) return;
    convs[idx].messages.pop();
    convs[idx].updatedAt = new Date().toISOString();
    this.saveConversations(convs);
  },

  replaceMessages(convId, messages) {
    const convs = this.getConversations();
    const idx = convs.findIndex(c => c.id === convId);
    if (idx === -1 || !Array.isArray(messages)) return;
    convs[idx].messages = messages.filter(message => message && typeof message === 'object');
    convs[idx].updatedAt = new Date().toISOString();
    this.saveConversations(convs);
  },

  saveConversationBranch(convId, label, messages = []) {
    const convs = this.getConversations();
    const idx = convs.findIndex(c => c.id === convId);
    if (idx === -1 || !Array.isArray(messages)) return null;

    const branch = {
      id: uuid(),
      label: String(label || 'Conversation branch').slice(0, 100),
      createdAt: new Date().toISOString(),
      messages: messages.filter(message => message && typeof message === 'object'),
    };
    const existing = Array.isArray(convs[idx].branches) ? convs[idx].branches : [];
    // Keep the newest branches. Old chat data (including media URLs) can grow
    // quickly, and localStorage is the only persistent store in LiteWebUI.
    convs[idx].branches = [...existing, branch].slice(-12);
    convs[idx].updatedAt = new Date().toISOString();
    this.saveConversations(convs);
    return branch;
  },

  restoreConversationBranch(convId, branchId) {
    const convs = this.getConversations();
    const idx = convs.findIndex(c => c.id === convId);
    if (idx === -1) return null;

    const branches = Array.isArray(convs[idx].branches) ? convs[idx].branches : [];
    const branch = branches.find(item => item.id === branchId);
    if (!branch) return null;

    // Snapshot the active path before restoring. Otherwise switching branches
    // would silently discard any response generated after that branch was saved.
    if (convs[idx].messages.length > 0) {
      const snapshot = {
        id: uuid(),
        label: `Active path · ${new Date().toLocaleString()}`,
        createdAt: new Date().toISOString(),
        messages: convs[idx].messages,
      };
      convs[idx].branches = [...branches, snapshot].slice(-12);
    }

    convs[idx].messages = Array.isArray(branch.messages) ? branch.messages : [];
    convs[idx].updatedAt = new Date().toISOString();
    this.saveConversations(convs);
    return branch;
  },

  deleteConversation(convId) {
    let convs = this.getConversations();
    convs = convs.filter(c => c.id !== convId);
    this.saveConversations(convs);
    if (this.getCurrentConversationId() === convId) {
      this.setCurrentConversationId(convs[0]?.id || null);
    }
  },

  updateConversationTitle(convId, title) {
    const convs = this.getConversations();
    const idx = convs.findIndex(c => c.id === convId);
    if (idx === -1) return;
    convs[idx].title = title;
    this.saveConversations(convs);
  },

  updateConversationModel(convId, model) {
    const convs = this.getConversations();
    const idx = convs.findIndex(c => c.id === convId);
    if (idx === -1) return;
    convs[idx].model = model;
    this.saveConversations(convs);
  },
};
