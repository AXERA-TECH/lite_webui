import { apiEndpointPath, buildRequestConfig } from './api.js';
import {
  buildGenerationRequestParameters,
  normalizeReasoningEffortForModel,
} from './generation-parameters.js';
import { normalizeBaseUrl, normalizeRelayUrl } from './store.js';

export const CONCURRENT_RELAY_PATH = '/lw-concurrent-stream';

function defaultNowMs() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function toFinite(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

/**
 * Derives `<origin>/api/v1/concurrent-stream` when `deviceMetricsUrl` points to
 * ax-model-manager's `/api/v1/resources/public` endpoint.
 */
export function deriveManagerRelayUrl(deviceMetricsUrl) {
  const raw = String(deviceMetricsUrl || '').trim();
  if (!/^https?:\/\//i.test(raw)) return '';
  try {
    const parsed = new URL(raw);
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    if (cleanPath.toLowerCase() === '/api/v1/resources/public') {
      return `${parsed.origin}/api/v1/concurrent-stream`;
    }
  } catch {
    return '';
  }
  return '';
}

/**
 * Probes whether the same-origin Vite `/lw-concurrent-stream` relay middleware is active.
 */
export async function probeLocalRelay({
  url = CONCURRENT_RELAY_PATH,
  timeoutMs = 2000,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (typeof fetchImpl !== 'function') return false;
  const ctl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctl && timeoutMs > 0 ? setTimeout(() => ctl.abort(), timeoutMs) : null;
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      cache: 'no-store',
      ...(ctl ? { signal: ctl.signal } : {}),
    });
    if (!res?.ok) return false;
    const ct = String(res.headers?.get?.('content-type') || '').toLowerCase();
    if (!ct.includes('application/json')) return false;
    const json = await res.json().catch(() => null);
    return Boolean(json?.ok);
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Auto-selects the best concurrent transport in strict priority order:
 *  1. Explicit `?relay=...` URL (persisted in session/store)
 *  2. Auto-derived `<origin>/api/v1/concurrent-stream` from `deviceMetricsUrl` ending in `/api/v1/resources/public`
 *  3. Same-origin `/lw-concurrent-stream` (Vite dev / Vite preview)
 *  4. Direct browser `fetch()` fallback
 */
export function resolveConcurrentTransport({
  explicitRelayUrl = '',
  deviceMetricsUrl = '',
  localRelayAvailable = true,
  baseUrl = '',
} = {}) {
  const candidates = [];
  const cleanExplicit = normalizeRelayUrl(explicitRelayUrl);
  if (cleanExplicit) {
    candidates.push({
      mode: 'relay',
      source: 'explicit',
      url: cleanExplicit,
      label: '多路复用中继 (真 16 并发)',
    });
  }

  const derivedManager = deriveManagerRelayUrl(deviceMetricsUrl);
  if (derivedManager && derivedManager !== cleanExplicit) {
    candidates.push({
      mode: 'relay',
      source: 'manager',
      url: derivedManager,
      label: '多路复用中继 (真 16 并发)',
    });
  }

  if (localRelayAvailable) {
    const localUrl = CONCURRENT_RELAY_PATH;
    if (!candidates.some((c) => c.url === localUrl)) {
      candidates.push({
        mode: 'relay',
        source: 'vite',
        url: localUrl,
        label: '多路复用中继 (真 16 并发)',
      });
    }
  }

  const cleanBase = normalizeBaseUrl(baseUrl);
  const directTarget = `${cleanBase}${apiEndpointPath(cleanBase, '/chat/completions')}`;
  candidates.push({
    mode: 'direct',
    source: 'direct',
    url: directTarget,
    label: '浏览器直连',
  });

  return {
    primary: candidates[0],
    fallbacks: candidates.slice(1),
    candidates,
  };
}

/**
 * Detects active llama.cpp server `-np` slot count via `GET ${baseUrl}/slots`.
 * Gracefully returns null for non-llama.cpp backends (404/405/network errors).
 */
export async function detectServerSlots(
  baseUrl,
  apiKey = '',
  { timeoutMs = 3500, isDev = import.meta.env?.DEV, fetchImpl = globalThis.fetch } = {},
) {
  const cleanBase = normalizeBaseUrl(baseUrl);
  if (!cleanBase || typeof fetchImpl !== 'function') return null;

  const { urlBase, headers } = buildRequestConfig(cleanBase, apiKey, isDev, { contentType: null });
  const url = `${urlBase}/slots`;
  const ctl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctl && timeoutMs > 0 ? setTimeout(() => ctl.abort(), timeoutMs) : null;

  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      cache: 'no-store',
      headers,
      ...(ctl ? { signal: ctl.signal } : {}),
    });
    if (!res?.ok) return null;
    const data = await res.json().catch(() => null);
    const list = Array.isArray(data) ? data : Array.isArray(data?.slots) ? data.slots : null;
    if (!list || list.length === 0) return null;
    const firstCtx = toFinite(list[0]?.n_ctx);
    return {
      slots: list.length,
      nCtxPerSlot: firstCtx && firstCtx > 0 ? firstCtx : null,
    };
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Builds the OpenAI-compatible streaming request payload for one concurrent slot.
 * Properly respects Qwen4 `reasoning_effort` (`off` when thinking is off) as well as
 * `chat_template_kwargs.enable_thinking`.
 */
export function buildConcurrentRequestBody({
  model,
  messages,
  maxTokens = null,
  temperature = null,
  thinking = 'off',
  reasoningEffort = 'default',
} = {}) {
  const thinkingMode = thinking === 'on' ? 'on' : 'off';
  const normalizedMaxTokens = (maxTokens === null || maxTokens === undefined || maxTokens === '' || Number(maxTokens) <= 0)
    ? null
    : Math.round(Number(maxTokens));
  const normalizedTemp = (temperature === null || temperature === undefined || temperature === '')
    ? null
    : (Number.isFinite(Number(temperature)) ? Number(temperature) : null);
  const rawParams = {
    ...(normalizedMaxTokens ? { maxTokens: normalizedMaxTokens } : {}),
    ...(normalizedTemp !== null ? { temperature: normalizedTemp } : {}),
    thinkingMode,
  };

  if (thinkingMode === 'off') {
    const offEffort = normalizeReasoningEffortForModel('off', model);
    if (offEffort !== 'default') {
      rawParams.reasoningEffort = offEffort;
    }
  } else if (reasoningEffort && reasoningEffort !== 'default' && reasoningEffort !== 'off') {
    const onEffort = normalizeReasoningEffortForModel(reasoningEffort, model);
    if (onEffort !== 'default') {
      rawParams.reasoningEffort = onEffort;
    }
  }

  const genParams = buildGenerationRequestParameters(rawParams);
  return {
    ...genParams,
    model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    timings_per_token: true,
  };
}

/**
 * Extracts speculative decoding / DFlash2 acceptance percentage (0..100) from server timings.
 */
export function extractDraftAcceptPct(timings) {
  if (!timings || typeof timings !== 'object') return null;

  const draftN = toFinite(timings.draft_n ?? timings.spec_draft_n);
  const draftAccepted = toFinite(timings.draft_n_accepted ?? timings.spec_draft_n_accepted);
  if (draftN != null && draftN > 0 && draftAccepted != null && draftAccepted >= 0) {
    return Math.min(100, Math.max(0, (draftAccepted / draftN) * 100));
  }

  const rawRate = toFinite(
    timings.dflash_accept_rate
    ?? timings.draft_accept_rate
    ?? timings.spec_accept_rate
    ?? timings.acceptance_rate
    ?? timings.accept_rate,
  );
  if (rawRate == null || rawRate < 0) return null;
  const pct = rawRate <= 1 ? rawRate * 100 : rawRate;
  return Math.min(100, Math.max(0, pct));
}

/**
 * Linear-interpolated percentile helper (e.g. p = 50 or p = 95).
 */
export function percentile(values, p) {
  const clean = (values || [])
    .map(toFinite)
    .filter((v) => v !== null)
    .sort((a, b) => a - b);
  if (clean.length === 0) return null;
  if (clean.length === 1) return clean[0];
  const clamped = Math.min(100, Math.max(0, Number(p) || 0));
  const pos = (clamped / 100) * (clean.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return clean[lo];
  const frac = pos - lo;
  return clean[lo] + (clean[hi] - clean[lo]) * frac;
}

export function createSlotState(spec, index) {
  return {
    slot: Number.isInteger(spec?.slot) ? spec.slot : index,
    title: spec?.title || `任务 #${index + 1}`,
    role: spec?.role || `用户 #${index + 1}`,
    prompt: spec?.prompt || '',
    messages: spec?.messages || [],
    hasSharedContext: Boolean(spec?.hasSharedContext),
    status: 'waiting', // waiting | prefill | streaming | done | error | aborted
    text: '',
    reasoning: '',
    displayText: '',
    error: '',
    httpStatus: null,
    startedAtMs: null,
    firstTokenAtMs: null,
    endedAtMs: null,
    serverElapsedMs: null,
    serverTtftMs: null,
    serverPrefillTps: null,
    serverDecodeTps: null,
    serverPredictedN: null,
    serverPredictedMs: null,
    promptTokens: null,
    completionTokens: null,
    cachedTokens: null,
    draftAcceptPct: null,
    clientChunkTokens: 0,
    reasoningOpen: false,
    dirty: true,
  };
}

/**
 * Applies one OpenAI SSE chunk (or non-streaming completion JSON) onto a slot state.
 */
export function applyOpenAiChunkToSlot(slot, json, nowMs = defaultNowMs()) {
  if (!slot || !json || typeof json !== 'object') return false;

  if (json.error) {
    slot.status = 'error';
    slot.error = String(json.error?.message || json.error || 'Server stream error');
    slot.endedAtMs = nowMs;
    slot.dirty = true;
    return true;
  }

  let changed = false;

  // Capture usage
  const usage = json.usage && typeof json.usage === 'object' ? json.usage : null;
  if (usage) {
    const pt = toFinite(usage.prompt_tokens ?? usage.input_tokens);
    const ct = toFinite(usage.completion_tokens ?? usage.output_tokens);
    const cached = toFinite(usage.prompt_tokens_details?.cached_tokens);
    const uTtft = toFinite(usage.ttft_ms ?? usage.time_to_first_token_ms);
    const uPrefill = toFinite(usage.prefill_tps ?? usage.prefill_tokens_per_second);
    const uDecode = toFinite(usage.decode_tps ?? usage.tokens_per_second);
    if (pt != null && pt >= 0) slot.promptTokens = pt;
    if (ct != null && ct >= 0) slot.completionTokens = ct;
    if (cached != null && cached >= 0) slot.cachedTokens = cached;
    if (uTtft != null && uTtft >= 0) slot.serverTtftMs = uTtft;
    if (uPrefill != null && uPrefill > 0) slot.serverPrefillTps = uPrefill;
    if (uDecode != null && uDecode > 0) slot.serverDecodeTps = uDecode;
    changed = true;
  }

  // Capture llama.cpp timings (either top-level or inside usage.timings)
  const timings = (json.timings && typeof json.timings === 'object')
    ? json.timings
    : (usage?.timings && typeof usage.timings === 'object' ? usage.timings : null);
  if (timings) {
    const promptMs = toFinite(timings.prompt_ms);
    const promptPerSec = toFinite(timings.prompt_per_second);
    const predN = toFinite(timings.predicted_n);
    const predMs = toFinite(timings.predicted_ms);
    const predPerSec = toFinite(timings.predicted_per_second);
    const cacheN = toFinite(timings.cache_n);
    const promptN = toFinite(timings.prompt_n);
    if (promptMs != null && promptMs >= 0) slot.serverTtftMs = promptMs;
    if (promptPerSec != null && promptPerSec > 0) slot.serverPrefillTps = promptPerSec;
    if (predN != null && predN > 0) slot.serverPredictedN = predN;
    if (predMs != null && predMs > 0) slot.serverPredictedMs = predMs;
    if (predPerSec != null && predPerSec > 0) {
      slot.serverDecodeTps = predPerSec;
    } else if (predN != null && predN > 0 && predMs != null && predMs > 0) {
      slot.serverDecodeTps = (predN / predMs) * 1000;
    }
    if (cacheN != null && cacheN >= 0 && slot.cachedTokens == null) slot.cachedTokens = cacheN;
    if (promptN != null && promptN > 0 && slot.promptTokens == null) {
      slot.promptTokens = promptN + (cacheN || 0);
    }
    const accPct = extractDraftAcceptPct(timings);
    if (accPct != null) slot.draftAcceptPct = accPct;
    changed = true;
  }

  // Extract streaming delta or non-streaming message
  const choice = json.choices?.[0];
  const delta = choice?.delta || choice?.message;
  if (delta && typeof delta === 'object') {
    const reasoningDelta = delta.reasoning_content ?? delta.reasoning ?? '';
    const contentDelta = delta.content ?? '';
    let addedText = '';

    if (reasoningDelta) {
      if (!slot.reasoningOpen) {
        slot.reasoningOpen = true;
        addedText += '<think>';
      }
      slot.reasoning += reasoningDelta;
      addedText += reasoningDelta;
    }
    if (contentDelta) {
      if (slot.reasoningOpen) {
        slot.reasoningOpen = false;
        addedText += '</think>';
      }
      addedText += contentDelta;
    }

    if (addedText) {
      if (slot.startedAtMs == null) slot.startedAtMs = nowMs;
      if (slot.firstTokenAtMs == null) slot.firstTokenAtMs = nowMs;
      if (slot.status === 'waiting' || slot.status === 'prefill') {
        slot.status = 'streaming';
      }
      slot.text += addedText;
      // Display plain readable text in streaming tile (cleanly separating thinking if any)
      if (contentDelta) {
        if (slot.displayText.startsWith('[思考中] ')) {
          slot.displayText = contentDelta;
        } else {
          slot.displayText += contentDelta;
        }
      } else if (reasoningDelta && (!slot.displayText || slot.displayText.startsWith('[思考中] '))) {
        slot.displayText = `[思考中] ${slot.reasoning}`;
      }
      slot.clientChunkTokens += 1;
      slot.dirty = true;
      changed = true;
    }
  }

  return changed;
}

/**
 * Computes per-slot display metrics, preferring server-reported timings where available
 * and falling back to honest client-measured values.
 */
export function computeSlotMetrics(slot, nowMs = defaultNowMs()) {
  const tokens = slot.completionTokens != null && slot.completionTokens > 0
    ? slot.completionTokens
    : slot.serverPredictedN != null && slot.serverPredictedN > 0
      ? slot.serverPredictedN
      : slot.clientChunkTokens;

  const clientTtftMs = (slot.startedAtMs != null && slot.firstTokenAtMs != null)
    ? Math.max(0, slot.firstTokenAtMs - slot.startedAtMs)
    : null;

  let ttftMs = null;
  if (slot.serverTtftMs != null && (clientTtftMs == null || clientTtftMs < slot.serverTtftMs)) {
    ttftMs = slot.serverTtftMs;
  } else if (clientTtftMs != null) {
    ttftMs = clientTtftMs;
  }

  let tgTps = null;
  let tgSource = null;
  if (slot.serverDecodeTps != null && slot.serverDecodeTps > 0) {
    tgTps = slot.serverDecodeTps;
    tgSource = 'server';
  } else if (slot.serverPredictedN > 0 && slot.serverPredictedMs > 0) {
    tgTps = (slot.serverPredictedN / slot.serverPredictedMs) * 1000;
    tgSource = 'server';
  } else if (slot.firstTokenAtMs != null && tokens > 0) {
    const endRef = slot.endedAtMs ?? nowMs;
    const decodeMs = Math.max(0, endRef - slot.firstTokenAtMs);
    if (decodeMs > 0) {
      tgTps = tokens / (decodeMs / 1000);
      tgSource = 'client';
    }
  }

  const clientElapsedMs = slot.startedAtMs != null
    ? Math.max(0, (slot.endedAtMs ?? nowMs) - slot.startedAtMs)
    : 0;
  const elapsedMs = slot.serverElapsedMs != null && slot.serverElapsedMs > 0
    ? slot.serverElapsedMs
    : clientElapsedMs;

  return {
    tokens,
    ttftMs,
    tgTps,
    tgSource,
    elapsedMs,
    prefillTps: slot.serverPrefillTps,
    promptTokens: slot.promptTokens,
    cachedTokens: slot.cachedTokens,
    draftAcceptPct: slot.draftAcceptPct,
  };
}

/**
 * Computes aggregate metrics across all slots in a concurrent run:
 * - Wall-Clock Effective Agg TPS = total_generated_tokens / wall_elapsed_s
 * - Live rolling instantaneous Agg TPS from recent global token samples
 * - Avg Per-User TPS (mean of per-slot tgTps)
 * - TTFT P50 / P95 (ms)
 * - Status breakdown & DFlash2 average acceptance rate
 */
export function computeAggregateMetrics(slots = [], runMeta = {}, nowMs = defaultNowMs()) {
  const list = Array.isArray(slots) ? slots : [];
  const startedAtMs = runMeta.startedAtMs ?? null;
  const endedAtMs = runMeta.endedAtMs ?? null;

  let totalTokens = 0;
  const tgValues = [];
  let serverTgCount = 0;
  const ttftValues = [];
  const accValues = [];

  const counts = {
    total: list.length,
    waiting: 0,
    prefill: 0,
    streaming: 0,
    active: 0,
    done: 0,
    error: 0,
    aborted: 0,
  };

  for (const slot of list) {
    const status = slot.status || 'waiting';
    if (status in counts) counts[status] += 1;
    if (status === 'prefill' || status === 'streaming') counts.active += 1;

    const m = computeSlotMetrics(slot, nowMs);
    totalTokens += m.tokens;
    if (m.tgTps != null && m.tgTps > 0) {
      tgValues.push(m.tgTps);
      if (m.tgSource === 'server') serverTgCount += 1;
    }
    if (m.ttftMs != null && m.ttftMs >= 0) {
      ttftValues.push(m.ttftMs);
    }
    if (m.draftAcceptPct != null) {
      accValues.push(m.draftAcceptPct);
    }
  }

  const clientWallMs = startedAtMs != null ? Math.max(0, (endedAtMs ?? nowMs) - startedAtMs) : 0;
  const serverWallMs = toFinite(runMeta.serverWallElapsedMs);
  const wallElapsedMs = (endedAtMs != null && serverWallMs != null && serverWallMs > 0)
    ? serverWallMs
    : clientWallMs;

  const wallAggTps = wallElapsedMs > 0 && totalTokens > 0
    ? totalTokens / (wallElapsedMs / 1000)
    : 0;

  // Compute live rolling instantaneous aggregate TPS over a >=500ms..1200ms sliding window.
  // Requiring dt >= 500ms prevents sub-millisecond SSE chunk bursts from causing absurd TPS spikes.
  let instantAggTps = 0;
  const samples = Array.isArray(runMeta.tokenSamples) ? runMeta.tokenSamples : [];
  if (samples.length >= 2) {
    const latest = samples[samples.length - 1];
    const cutoff = latest.t - 1200;
    let base = samples[0];
    for (let i = samples.length - 2; i >= 0; i--) {
      base = samples[i];
      if (samples[i].t <= cutoff) break;
    }
    const dt = latest.t - base.t;
    const dn = latest.tokens - base.tokens;
    if (dt >= 500 && dn >= 0) {
      instantAggTps = dn / (dt / 1000);
    }
  }

  // Server-backed concurrent decode aggregate TPS = sum of per-slot decode TPS (= avgPerUserTps * active/done slots).
  // Immune to browser UI jank, network latency, and prefill/TTFT overhead.
  const decodeAggTps = tgValues.length > 0
    ? tgValues.reduce((sum, v) => sum + v, 0)
    : 0;

  const avgPerUserTps = tgValues.length > 0
    ? decodeAggTps / tgValues.length
    : 0;

  const ttftP50Ms = percentile(ttftValues, 50);
  const ttftP95Ms = percentile(ttftValues, 95);
  const avgDraftAcceptPct = accValues.length > 0
    ? accValues.reduce((sum, v) => sum + v, 0) / accValues.length
    : null;

  const rawPeakInstant = Math.max(runMeta.peakInstantAggTps || 0, instantAggTps);
  const peakInstantAggTps = rawPeakInstant > 0 ? rawPeakInstant : (endedAtMs != null ? wallAggTps : 0);

  return {
    wallElapsedMs,
    totalTokens,
    decodeAggTps,
    wallAggTps,
    instantAggTps,
    peakInstantAggTps,
    avgPerUserTps,
    tgSource: serverTgCount > 0 ? 'server' : (tgValues.length > 0 ? 'client' : null),
    ttftP50Ms,
    ttftP95Ms,
    avgDraftAcceptPct,
    counts,
  };
}

function recordTokenSample(runMeta, slots, nowMs) {
  let totalTokens = 0;
  for (const s of slots) {
    const t = s.completionTokens != null && s.completionTokens > 0
      ? s.completionTokens
      : s.serverPredictedN != null && s.serverPredictedN > 0
        ? s.serverPredictedN
        : s.clientChunkTokens;
    totalTokens += t;
  }
  const samples = runMeta.tokenSamples;
  const last = samples[samples.length - 1];
  // Bucket samples to >=100ms intervals (keeping ~6s of history) so rapid 16-stream
  // SSE bursts never collapse the rolling window to sub-millisecond spans.
  if (!last || nowMs - last.t >= 100) {
    samples.push({ t: nowMs, tokens: totalTokens });
    if (samples.length > 60) samples.splice(0, samples.length - 60);
  } else if (totalTokens > last.tokens) {
    last.tokens = totalTokens;
  }
  const agg = computeAggregateMetrics(slots, runMeta, nowMs);
  if (agg.instantAggTps > (runMeta.peakInstantAggTps || 0)) {
    runMeta.peakInstantAggTps = agg.instantAggTps;
  }
}

function stripNonStandardDirectFields(bodyObj, status, errText) {
  if (status !== 400 && status !== 422) return null;
  const lower = String(errText || '').toLowerCase();
  const next = { ...bodyObj };
  let changed = false;

  if (/unexpected reasoning effort/i.test(lower) && 'reasoning_effort' in next) {
    delete next.reasoning_effort;
    changed = true;
  }
  const isUnknown = /unknown|unrecognized|extra[_ ]?(?:inputs?|fields?)|not permitted|unsupported|invalid.*parameter|unexpected keyword/i.test(lower);
  if ((lower.includes('timings_per_token') || isUnknown) && 'timings_per_token' in next) {
    delete next.timings_per_token;
    changed = true;
  }
  if ((lower.includes('chat_template_kwargs') || isUnknown) && 'chat_template_kwargs' in next) {
    delete next.chat_template_kwargs;
    changed = true;
  }
  if (lower.includes('stream_options') && 'stream_options' in next) {
    delete next.stream_options;
    changed = true;
  }
  if (lower.includes('reasoning_effort') && 'reasoning_effort' in next) {
    delete next.reasoning_effort;
    changed = true;
  }
  return changed ? next : null;
}

/**
 * Runs a batch through a multiplexed SSE relay endpoint (`POST /lw-concurrent-stream`
 * or ax-model-manager `POST /api/v1/concurrent-stream`).
 */
async function executeRelayBatch({
  relayUrl,
  targetUrl,
  apiKey,
  slotStates,
  requests,
  runMeta,
  signal,
  onUpdate,
  fetchImpl,
  nowFn,
}) {
  const res = await fetchImpl(relayUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    },
    body: JSON.stringify({
      target_url: targetUrl,
      api_key: apiKey || '',
      requests,
    }),
    signal,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const err = new Error(`Relay error (${res.status}): ${errText.slice(0, 200) || res.statusText || 'Unavailable'}`);
    err.status = res.status;
    err.isRelayUnavailable = res.status === 404 || res.status === 405 || res.status === 501;
    throw err;
  }

  if (!res.body || typeof res.body.getReader !== 'function') {
    const err = new Error('Relay response is not streamable');
    err.isRelayUnavailable = true;
    throw err;
  }

  const slotById = new Map(slotStates.map((s) => [s.slot, s]));
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let streamCompleted = false;

  const handleEvent = (evt) => {
    if (!evt || typeof evt !== 'object') return;
    const now = nowFn();

    if (evt.type === 'all_done') {
      const elapsed = toFinite(evt.elapsed_ms);
      if (elapsed != null && elapsed >= 0) runMeta.serverWallElapsedMs = elapsed;
      for (const s of slotStates) {
        if (s.status === 'waiting' || s.status === 'prefill' || s.status === 'streaming') {
          if (s.reasoningOpen) {
            s.reasoningOpen = false;
            s.text += '</think>';
          }
          s.status = 'done';
          s.endedAtMs = s.endedAtMs ?? now;
          s.dirty = true;
        }
      }
      recordTokenSample(runMeta, slotStates, now);
      onUpdate?.(slotStates, runMeta, true);
      return;
    }

    const slot = slotById.get(evt.slot);
    if (!slot) return;

    if (evt.type === 'start') {
      slot.startedAtMs = now;
      slot.status = 'prefill';
      slot.dirty = true;
      onUpdate?.(slotStates, runMeta, false);
      return;
    }

    if (evt.type === 'chunk') {
      if (slot.startedAtMs == null) slot.startedAtMs = now;
      applyOpenAiChunkToSlot(slot, evt.data, now);
      recordTokenSample(runMeta, slotStates, now);
      onUpdate?.(slotStates, runMeta, false);
      return;
    }

    if (evt.type === 'done') {
      if (slot.reasoningOpen) {
        slot.reasoningOpen = false;
        slot.text += '</think>';
      }
      const elapsed = toFinite(evt.elapsed_ms);
      if (elapsed != null && elapsed >= 0) slot.serverElapsedMs = elapsed;
      if (slot.status !== 'error') {
        slot.status = 'done';
      }
      slot.endedAtMs = now;
      slot.dirty = true;
      recordTokenSample(runMeta, slotStates, now);
      onUpdate?.(slotStates, runMeta, true);
      return;
    }

    if (evt.type === 'error') {
      slot.status = 'error';
      slot.httpStatus = toFinite(evt.status);
      slot.error = String(evt.message || `HTTP ${evt.status || 502}`);
      slot.endedAtMs = now;
      slot.dirty = true;
      onUpdate?.(slotStates, runMeta, true);
    }
  };

  const processLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('data:')) return false;
    const data = trimmed.slice(5).trimStart();
    if (!data) return false;
    if (data === '[DONE]') return true;
    try {
      handleEvent(JSON.parse(data));
    } catch {
      // Ignore non-JSON SSE lines
    }
    return false;
  };

  try {
    let sawDone = false;
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        streamCompleted = true;
        buffer += decoder.decode();
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (processLine(line)) {
          sawDone = true;
          break;
        }
      }
      if (sawDone) break;
    }
    if (buffer.trim()) {
      for (const line of buffer.split('\n')) {
        if (processLine(line)) break;
      }
    }
  } finally {
    if (!streamCompleted) {
      try { await Promise.resolve(reader.cancel?.()).catch(() => {}); } catch {}
    }
    try { reader.releaseLock?.(); } catch {}
  }
}

/**
 * Direct browser `fetch()` fallback running all N slots concurrently.
 */
async function executeDirectBatch({
  baseUrl,
  apiKey,
  slotStates,
  requests,
  runMeta,
  signal,
  onUpdate,
  fetchImpl,
  nowFn,
  isDev,
}) {
  const { urlBase, headers } = buildRequestConfig(baseUrl, apiKey, isDev);
  const url = `${urlBase}${apiEndpointPath(baseUrl, '/chat/completions')}`;

  await Promise.all(requests.map(async (item, idx) => {
    const slot = slotStates[idx];
    if (!slot) return;
    if (signal?.aborted) {
      slot.status = 'aborted';
      slot.dirty = true;
      return;
    }

    slot.startedAtMs = nowFn();
    slot.status = 'prefill';
    slot.dirty = true;
    onUpdate?.(slotStates, runMeta, false);

    try {
      let bodyObj = item.body;
      let res = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(bodyObj),
        signal,
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        const fallbackBody = stripNonStandardDirectFields(bodyObj, res.status, errText);
        if (fallbackBody && !signal?.aborted) {
          bodyObj = fallbackBody;
          res = await fetchImpl(url, {
            method: 'POST',
            headers,
            body: JSON.stringify(bodyObj),
            signal,
          });
        } else {
          let msg = `API error (${res.status})`;
          try {
            const parsed = JSON.parse(errText);
            msg = parsed?.error?.message || msg;
          } catch {
            if (errText) msg += `: ${errText.slice(0, 200)}`;
          }
          slot.status = 'error';
          slot.httpStatus = res.status;
          slot.error = msg;
          slot.endedAtMs = nowFn();
          slot.dirty = true;
          onUpdate?.(slotStates, runMeta, true);
          return;
        }
      }

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        let msg = `API error (${res.status})`;
        try {
          const parsed = JSON.parse(errText);
          msg = parsed?.error?.message || msg;
        } catch {
          if (errText) msg += `: ${errText.slice(0, 200)}`;
        }
        slot.status = 'error';
        slot.httpStatus = res.status;
        slot.error = msg;
        slot.endedAtMs = nowFn();
        slot.dirty = true;
        onUpdate?.(slotStates, runMeta, true);
        return;
      }

      const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
      const isPlainJson = contentType.includes('application/json') && !contentType.includes('text/event-stream');
      if (!res.body || isPlainJson) {
        const json = await res.json().catch(() => null);
        const now = nowFn();
        if (json) applyOpenAiChunkToSlot(slot, json, now);
        if (slot.status !== 'error') slot.status = 'done';
        slot.endedAtMs = now;
        slot.dirty = true;
        recordTokenSample(runMeta, slotStates, now);
        onUpdate?.(slotStates, runMeta, true);
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      let streamCompleted = false;

      const parseLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data:')) return false;
        const data = trimmed.slice(5).trimStart();
        if (!data) return false;
        if (data === '[DONE]') return true;
        try {
          const parsed = JSON.parse(data);
          const now = nowFn();
          applyOpenAiChunkToSlot(slot, parsed, now);
          recordTokenSample(runMeta, slotStates, now);
          onUpdate?.(slotStates, runMeta, false);
        } catch {
          // Ignore malformed chunk lines
        }
        return false;
      };

      try {
        let sawDone = false;
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            streamCompleted = true;
            buffer += decoder.decode();
            break;
          }
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            if (parseLine(line)) {
              sawDone = true;
              break;
            }
          }
          if (sawDone) break;
        }
        if (buffer.trim()) {
          for (const line of buffer.split('\n')) {
            if (parseLine(line)) break;
          }
        }
        if (slot.reasoningOpen) {
          slot.reasoningOpen = false;
          slot.text += '</think>';
        }
        if (slot.status !== 'error' && slot.status !== 'aborted') {
          slot.status = 'done';
        }
        slot.endedAtMs = nowFn();
        slot.dirty = true;
        recordTokenSample(runMeta, slotStates, slot.endedAtMs);
        onUpdate?.(slotStates, runMeta, true);
      } finally {
        if (!streamCompleted) {
          try { await Promise.resolve(reader.cancel?.()).catch(() => {}); } catch {}
        }
        try { reader.releaseLock?.(); } catch {}
      }
    } catch (err) {
      const now = nowFn();
      if (err?.name === 'AbortError' || signal?.aborted) {
        if (slot.reasoningOpen) {
          slot.reasoningOpen = false;
          slot.text += '</think>';
        }
        slot.status = 'aborted';
      } else {
        slot.status = 'error';
        slot.error = err?.message || String(err);
      }
      slot.endedAtMs = now;
      slot.dirty = true;
      onUpdate?.(slotStates, runMeta, true);
    }
  }));
}

/**
 * Orchestrates a full multi-user concurrent benchmark batch.
 * Automatically tries resolved relay transport(s) and seamlessly falls back to
 * direct browser `fetch()` if the relay endpoint is unreachable (404/405/network).
 */
export async function runConcurrentBatch({
  baseUrl,
  apiKey = '',
  model,
  slots = [],
  maxTokens = null,
  temperature = null,
  thinking = 'off',
  reasoningEffort = 'default',
  explicitRelayUrl = '',
  deviceMetricsUrl = '',
  localRelayAvailable = true,
  transportOverride = null,
  signal,
  onUpdate,
  onTransportChange,
  fetchImpl = globalThis.fetch,
  nowFn = defaultNowMs,
  isDev = import.meta.env?.DEV,
}) {
  const cleanBase = normalizeBaseUrl(baseUrl);
  const targetUrl = `${cleanBase}${apiEndpointPath(cleanBase, '/chat/completions')}`;

  const slotStates = slots.map((spec, idx) => createSlotState(spec, idx));
  const requests = slotStates.map((slot) => ({
    slot: slot.slot,
    body: buildConcurrentRequestBody({
      model,
      messages: slot.messages,
      maxTokens,
      temperature,
      thinking,
      reasoningEffort,
    }),
  }));

  const resolved = transportOverride
    ? { primary: transportOverride, fallbacks: [], candidates: [transportOverride] }
    : resolveConcurrentTransport({
      explicitRelayUrl,
      deviceMetricsUrl,
      localRelayAvailable,
      baseUrl: cleanBase,
    });

  const runMeta = {
    startedAtMs: nowFn(),
    endedAtMs: null,
    serverWallElapsedMs: null,
    tokenSamples: [{ t: nowFn(), tokens: 0 }],
    peakInstantAggTps: 0,
    transport: resolved.primary,
    aborted: false,
  };

  let activeTransport = resolved.primary;
  onTransportChange?.(activeTransport);
  onUpdate?.(slotStates, runMeta, true);

  const candidates = resolved.candidates;
  let completed = false;

  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    activeTransport = candidate;
    runMeta.transport = candidate;
    onTransportChange?.(candidate);

    if (candidate.mode === 'relay') {
      try {
        await executeRelayBatch({
          relayUrl: candidate.url,
          targetUrl,
          apiKey,
          slotStates,
          requests,
          runMeta,
          signal,
          onUpdate,
          fetchImpl,
          nowFn,
        });
        completed = true;
        break;
      } catch (err) {
        if (err?.name === 'AbortError' || signal?.aborted) {
          runMeta.aborted = true;
          break;
        }
        const receivedAnyData = slotStates.some(
          (s) => s.clientChunkTokens > 0 || s.status === 'done' || s.status === 'streaming',
        );
        const canFallback = !receivedAnyData && i < candidates.length - 1;
        if (canFallback) {
          // Reset prefill/error state cleanly before retrying on next transport
          const restartNow = nowFn();
          runMeta.startedAtMs = restartNow;
          runMeta.tokenSamples = [{ t: restartNow, tokens: 0 }];
          for (const s of slotStates) {
            s.status = 'waiting';
            s.error = '';
            s.httpStatus = null;
            s.startedAtMs = null;
            s.firstTokenAtMs = null;
            s.endedAtMs = null;
            s.dirty = true;
          }
          continue;
        }
        // Final failure with no fallback
        const failNow = nowFn();
        for (const s of slotStates) {
          if (s.status !== 'done' && s.status !== 'error') {
            s.status = 'error';
            s.error = err?.message || String(err);
            s.endedAtMs = failNow;
            s.dirty = true;
          }
        }
        completed = true;
        break;
      }
    } else {
      await executeDirectBatch({
        baseUrl: cleanBase,
        apiKey,
        slotStates,
        requests,
        runMeta,
        signal,
        onUpdate,
        fetchImpl,
        nowFn,
        isDev,
      });
      if (signal?.aborted) runMeta.aborted = true;
      completed = true;
      break;
    }
  }

  const endNow = nowFn();
  runMeta.endedAtMs = endNow;

  for (const s of slotStates) {
    if (s.status === 'waiting' || s.status === 'prefill' || s.status === 'streaming') {
      if (s.reasoningOpen) {
        s.reasoningOpen = false;
        s.text += '</think>';
      }
      s.status = runMeta.aborted ? 'aborted' : (completed ? 'done' : 'error');
      s.endedAtMs = s.endedAtMs ?? endNow;
      s.dirty = true;
    }
  }

  recordTokenSample(runMeta, slotStates, endNow);
  const summary = computeAggregateMetrics(slotStates, runMeta, endNow);
  onUpdate?.(slotStates, runMeta, true);

  return {
    slots: slotStates,
    runMeta,
    summary,
    transport: activeTransport,
    aborted: runMeta.aborted,
  };
}

function roundNum(value, digits = 2) {
  const num = toFinite(value);
  if (num === null) return null;
  const factor = 10 ** digits;
  return Math.round(num * factor) / factor;
}

/**
 * Serializes a single run or full ladder sweep into a clean JSON report object.
 */
export function buildReportJson({
  model = '',
  baseUrl = '',
  detectedServerSlots = null,
  config = {},
  currentRun = null,
  ladderRuns = [],
} = {}) {
  const formatRun = (run) => {
    if (!run) return null;
    const summary = run.summary || {};
    const nowRef = run.runMeta?.endedAtMs ?? defaultNowMs();
    return {
      concurrency: run.concurrency ?? run.slots?.length ?? 0,
      transport: run.transport ? { mode: run.transport.mode, source: run.transport.source, url: run.transport.url } : null,
      aborted: Boolean(run.aborted),
      summary: {
        decode_agg_tps: roundNum(summary.decodeAggTps, 2),
        wall_agg_tps: roundNum(summary.wallAggTps, 2),
        peak_instant_agg_tps: roundNum(summary.peakInstantAggTps, 2),
        avg_per_user_tps: roundNum(summary.avgPerUserTps, 2),
        ttft_p50_ms: roundNum(summary.ttftP50Ms, 1),
        ttft_p95_ms: roundNum(summary.ttftP95Ms, 1),
        total_tokens: summary.totalTokens ?? 0,
        wall_elapsed_ms: roundNum(summary.wallElapsedMs, 1),
        avg_draft_accept_pct: roundNum(summary.avgDraftAcceptPct, 1),
        counts: summary.counts || null,
      },
      slots: (run.slots || []).map((slot) => {
        const m = computeSlotMetrics(slot, nowRef);
        return {
          slot: slot.slot,
          role: slot.role,
          title: slot.title,
          status: slot.status,
          error: slot.error || null,
          tokens: m.tokens,
          ttft_ms: roundNum(m.ttftMs, 1),
          tg_tps: roundNum(m.tgTps, 2),
          tg_source: m.tgSource,
          prefill_tps: roundNum(m.prefillTps, 2),
          prompt_tokens: m.promptTokens,
          cached_tokens: m.cachedTokens,
          elapsed_ms: roundNum(m.elapsedMs, 1),
          draft_accept_pct: roundNum(m.draftAcceptPct, 1),
          prompt: slot.prompt,
          response: slot.text,
        };
      }),
    };
  };

  return {
    schema: 'lite-webui-concurrent-benchmark-v1',
    exported_at: new Date().toISOString(),
    model,
    base_url: baseUrl,
    detected_server_slots: detectedServerSlots,
    config,
    current_run: formatRun(currentRun),
    ladder_runs: (ladderRuns || []).map(formatRun).filter(Boolean),
  };
}

function csvCell(val) {
  if (val === null || val === undefined) return '';
  const str = String(val);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Generates an Excel-friendly UTF-8 BOM CSV report covering ladder summary rows
 * (when present) and all per-slot benchmark measurements.
 */
export function buildReportCsv(reportParams = {}) {
  const json = buildReportJson(reportParams);
  const lines = [];

  if (json.ladder_runs.length > 0) {
    lines.push([
      'section', 'concurrency', 'decode_agg_tps', 'wall_agg_tps', 'avg_per_user_tps',
      'ttft_p50_ms', 'ttft_p95_ms', 'total_tokens', 'wall_elapsed_ms',
      'done', 'error', 'avg_draft_accept_pct', 'transport',
    ].map(csvCell).join(','));

    for (const run of json.ladder_runs) {
      lines.push([
        'ladder_summary',
        run.concurrency,
        run.summary.decode_agg_tps,
        run.summary.wall_agg_tps,
        run.summary.avg_per_user_tps,
        run.summary.ttft_p50_ms,
        run.summary.ttft_p95_ms,
        run.summary.total_tokens,
        run.summary.wall_elapsed_ms,
        run.summary.counts?.done ?? '',
        run.summary.counts?.error ?? '',
        run.summary.avg_draft_accept_pct ?? '',
        run.transport?.mode ?? '',
      ].map(csvCell).join(','));
    }
    lines.push('');
  }

  lines.push([
    'section', 'concurrency', 'slot', 'role', 'status', 'tokens',
    'ttft_ms', 'tg_tps', 'tg_source', 'prefill_tps', 'prompt_tokens',
    'cached_tokens', 'elapsed_ms', 'draft_accept_pct', 'error',
  ].map(csvCell).join(','));

  const detailRuns = json.ladder_runs.length > 0
    ? json.ladder_runs
    : (json.current_run ? [json.current_run] : []);

  for (const run of detailRuns) {
    for (const s of run.slots) {
      lines.push([
        'slot_detail',
        run.concurrency,
        s.slot,
        s.role,
        s.status,
        s.tokens,
        s.ttft_ms ?? '',
        s.tg_tps ?? '',
        s.tg_source ?? '',
        s.prefill_tps ?? '',
        s.prompt_tokens ?? '',
        s.cached_tokens ?? '',
        s.elapsed_ms ?? '',
        s.draft_accept_pct ?? '',
        s.error ?? '',
      ].map(csvCell).join(','));
    }
  }

  return `\uFEFF${lines.join('\n')}\n`;
}
