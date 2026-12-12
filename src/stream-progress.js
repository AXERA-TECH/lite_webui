/**
 * Live throughput tracking for a streaming chat response.
 *
 * Two data sources, in order of preference:
 *
 *  1. Server per-token timings. llama.cpp includes cumulative `timings` in
 *     every streamed chunk when the request sets `timings_per_token: true`
 *     (`predicted_n` / `predicted_ms`). The delta between two chunks gives the
 *     exact server-side latency of the tokens generated in between, with no
 *     network or browser jitter.
 *  2. Client-side chunk arrival times, used only when the backend does not
 *     report per-token timings. This is an estimate (network jitter, and it
 *     assumes one token per non-empty content chunk), so the UI labels it.
 *
 * Nothing here estimates token counts for the final metrics row: the final row
 * still shows only backend-reported values (see extractServerMetrics()).
 */

const MAX_SAMPLES = 64;
const INSTANT_WINDOW = 3;

function nowMs() {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function finite(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

export function createStreamProgress(startedAt = nowMs()) {
  return {
    startedAt,
    server: {
      promptMs: null,
      promptPerSecond: null,
      lastN: null,
      lastMs: null,
      samples: [], // [{ n, ms, t }]
    },
    client: {
      firstAt: null,
      tokens: 0,
      samples: [], // [{ n, t }]
    },
  };
}

/**
 * Feeds the `timings` object of one SSE chunk into the tracker.
 * `predicted_n` / `predicted_ms` are cumulative, so consecutive chunks are
 * diffed to obtain the latency of the tokens generated in between.
 */
export function applyServerTimings(progress, timings, now = nowMs()) {
  if (!progress || !timings || typeof timings !== 'object') return progress;

  const server = progress.server;
  const promptMs = finite(timings.prompt_ms);
  const promptPerSecond = finite(timings.prompt_per_second);
  if (promptMs != null && promptMs >= 0) server.promptMs = promptMs;
  if (promptPerSecond != null && promptPerSecond > 0) {
    server.promptPerSecond = promptPerSecond;
  }

  const n = finite(timings.predicted_n);
  const ms = finite(timings.predicted_ms);
  if (n == null || ms == null || n <= 0 || ms < 0) return progress;

  if (server.lastN != null && (n < server.lastN || ms < server.lastMs)) {
    // Counters went backwards: a new request reused the slot. Start over.
    server.samples = [];
    server.lastN = null;
    server.lastMs = null;
  }

  if (server.lastN == null || (n > server.lastN && ms > server.lastMs)) {
    server.samples.push({ n, ms, t: now });
  }
  if (server.samples.length > MAX_SAMPLES) {
    server.samples.splice(0, server.samples.length - MAX_SAMPLES);
  }

  server.lastN = n;
  server.lastMs = ms;
  return progress;
}

/** Records one streamed content chunk for the client-side fallback estimate. */
export function noteClientChunk(progress, now = nowMs()) {
  if (!progress) return progress;
  const client = progress.client;
  if (client.firstAt == null) client.firstAt = now;
  client.tokens += 1;
  client.samples.push({ n: client.tokens, t: now });
  if (client.samples.length > MAX_SAMPLES) {
    client.samples.splice(0, client.samples.length - MAX_SAMPLES);
  }
  return progress;
}

/**
 * Returns a display snapshot of the current stream:
 *   source: 'server' | 'client'
 *   elapsedMs, ttftMs, prefillTps, decodeTps (rolling average),
 *   instantTps / instantMs (last few tokens), completionTokens
 */
export function snapshotProgress(progress, now = nowMs()) {
  const result = {
    source: 'client',
    startedAt: progress.startedAt,
    elapsedMs: Math.max(0, now - progress.startedAt),
    ttftMs: null,
    prefillTps: null,
    decodeTps: null,
    instantTps: null,
    instantMs: null,
    completionTokens: null,
  };

  const server = progress.server;
  if (server.samples.length >= 1) {
    const first = server.samples[0];
    const last = server.samples[server.samples.length - 1];
    result.source = 'server';
    result.ttftMs = server.promptMs;
    result.prefillTps = server.promptPerSecond;
    result.completionTokens = last.n;

    if (server.samples.length >= 2) {
      const dn = last.n - first.n;
      const dm = last.ms - first.ms;
      if (dn > 0 && dm > 0) result.decodeTps = (dn / dm) * 1000;

      // Instantaneous latency: average the last few tokens so a single slow
      // token does not make the readout jump around.
      const from = server.samples[Math.max(0, server.samples.length - INSTANT_WINDOW)];
      const instantTokens = last.n - from.n;
      const instantMs = last.ms - from.ms;
      if (instantTokens > 0 && instantMs > 0) {
        result.instantTps = (instantTokens / instantMs) * 1000;
        result.instantMs = instantMs / instantTokens;
      }
    }
    return result;
  }

  const client = progress.client;
  if (client.firstAt != null) {
    result.ttftMs = Math.max(0, client.firstAt - progress.startedAt);
    result.completionTokens = client.tokens;
    if (client.samples.length >= 2) {
      const first = client.samples[0];
      const last = client.samples[client.samples.length - 1];
      const elapsed = last.t - first.t;
      if (elapsed > 0) result.decodeTps = ((last.n - first.n) / elapsed) * 1000;
    }
  }
  return result;
}
