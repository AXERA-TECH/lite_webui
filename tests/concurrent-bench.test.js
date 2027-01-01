import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PRESET_PACKS,
  DEFAULT_SHARED_RAG_DOC,
  buildPackSlots,
  estimateSharedDocTokens,
  parseImportedPrompts,
} from '../src/concurrent-presets.js';
import {
  CONCURRENT_RELAY_PATH,
  deriveManagerRelayUrl,
  probeLocalRelay,
  resolveConcurrentTransport,
  detectServerSlots,
  buildConcurrentRequestBody,
  extractDraftAcceptPct,
  percentile,
  computeSlotMetrics,
  computeAggregateMetrics,
  runConcurrentBatch,
  buildReportJson,
  buildReportCsv,
} from '../src/concurrent-api.js';
import {
  ConcurrentBench,
  pickDefaultConcurrencyForSlots,
  computeLadderSteps,
} from '../src/components/concurrent-bench.js';
import { App } from '../src/components/app.js';
import { store } from '../src/store.js';
import { createConcurrentStreamMiddleware } from '../src/concurrent-relay-middleware.js';

function makeSseResponse(chunks, { status = 200, headers = { 'content-type': 'text/event-stream' } } = {}) {
  const encoder = new TextEncoder();
  let idx = 0;
  const reader = {
    read: vi.fn(async () => (
      idx >= chunks.length
        ? { done: true }
        : { done: false, value: typeof chunks[idx] === 'string' ? encoder.encode(chunks[idx++]) : chunks[idx++] }
    )),
    cancel: vi.fn(async () => {}),
    releaseLock: vi.fn(),
  };
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => headers[k.toLowerCase()] || null },
    body: { getReader: () => reader },
    text: async () => (typeof chunks[0] === 'string' ? chunks.join('') : ''),
    json: async () => JSON.parse(chunks.join('')),
    _reader: reader,
  };
}

function setViewport(width) {
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: width,
  });
}

afterEach(() => {
  document.body.innerHTML = '';
  window.history.replaceState({}, '', '/');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// ─────────────────────────────────────────────────────────────────────────────
// 1. Preset Prompt Packs
// ─────────────────────────────────────────────────────────────────────────────

describe('concurrent-presets – 5 built-in 16-slot packs', () => {
  it('ships all 5 required packs with 16 non-empty, completely distinct prompts each', () => {
    expect(PRESET_PACKS.map((p) => p.id)).toEqual([
      'office_mixed',
      'dflash_peak',
      'multi_agent',
      'shared_rag',
      'broadcast',
    ]);

    for (const pack of PRESET_PACKS) {
      expect(pack.prompts).toHaveLength(16);
      const promptSet = new Set();
      const roleSet = new Set();
      for (const item of pack.prompts) {
        expect(typeof item.title).toBe('string');
        expect(item.title.trim().length).toBeGreaterThan(2);
        expect(typeof item.role).toBe('string');
        expect(item.role.trim().length).toBeGreaterThan(1);
        expect(typeof item.prompt).toBe('string');
        expect(item.prompt.trim().length).toBeGreaterThan(20);
        promptSet.add(item.prompt.trim());
        roleSet.add(item.role.trim());
      }
      if (pack.samePromptPeak) {
        // DFlash2 peak pack intentionally repeats the highest-acceptance Maclaurin prompt across all 16 slots
        expect(promptSet.size).toBe(1);
        expect([...promptSet][0]).toContain('Maclaurin series');
      } else {
        expect(promptSet.size).toBe(16);
      }
      expect(roleSet.size).toBe(16);
    }
  });

  it('cleanly slices first N prompts for 1 / 4 / 8 / 16 concurrency levels', () => {
    for (const n of [1, 4, 8, 16]) {
      const slots = buildPackSlots('office_mixed', n);
      expect(slots).toHaveLength(n);
      expect(slots[0].role).toBe('Python 研发');
      expect(slots.map((s) => s.slot)).toEqual(Array.from({ length: n }, (_, i) => i));
      expect(new Set(slots.map((s) => s.prompt)).size).toBe(n);
    }
  });

  it('shared_rag injects identical ~2,200-token reference document into every slot system prompt', () => {
    const estTokens = estimateSharedDocTokens(DEFAULT_SHARED_RAG_DOC);
    expect(estTokens).toBeGreaterThanOrEqual(1800);
    expect(estTokens).toBeLessThanOrEqual(2800);

    const slots = buildPackSlots('shared_rag', 16);
    expect(slots).toHaveLength(16);
    const systemContents = new Set(slots.map((s) => s.messages[0]?.content));
    expect(systemContents.size).toBe(1); // Byte-identical system prefix for Prefix Cache
    expect(slots[0].messages[0].role).toBe('system');
    expect(slots[0].messages[0].content).toContain('AX8860P');
    expect(slots[0].hasSharedContext).toBe(true);
    expect(new Set(slots.map((s) => s.messages[1].content)).size).toBe(16);

    // Custom edited shared document replaces default
    const customSlots = buildPackSlots('shared_rag', 4, { sharedDocument: 'Custom Architecture Spec v9' });
    expect(customSlots[0].messages[0].content).toContain('Custom Architecture Spec v9');
    expect(customSlots[3].messages[0].content).toBe(customSlots[0].messages[0].content);
  });

  it('broadcast pack supports both distinct perspectives and identical 1-to-N broadcast', () => {
    const diverse = buildPackSlots('broadcast', 16, {
      broadcastPrompt: 'Evaluate MoE concurrency tradeoffs.',
      diversePerspectives: true,
    });
    expect(diverse).toHaveLength(16);
    expect(new Set(diverse.map((s) => s.prompt)).size).toBe(16);
    expect(diverse.every((s) => s.prompt.startsWith('Evaluate MoE concurrency tradeoffs.'))).toBe(true);

    const identical = buildPackSlots('broadcast', 8, {
      broadcastPrompt: 'Exact same question for all slots.',
      diversePerspectives: false,
    });
    expect(identical).toHaveLength(8);
    expect(new Set(identical.map((s) => s.prompt)).size).toBe(1);
    expect(identical[0].prompt).toBe('Exact same question for all slots.');
  });

  it('parses imported JSON and TXT prompt lists cleanly', () => {
    const fromJsonStrings = parseImportedPrompts(JSON.stringify(['Prompt A', 'Prompt B']), 'list.json');
    expect(fromJsonStrings).toHaveLength(2);
    expect(fromJsonStrings[0].prompt).toBe('Prompt A');

    const fromJsonObjects = parseImportedPrompts(
      JSON.stringify({ prompts: [{ role: 'DBA', prompt: 'Optimize SQL' }] }),
      'prompts.json',
    );
    expect(fromJsonObjects).toHaveLength(1);
    expect(fromJsonObjects[0]).toMatchObject({ role: 'DBA', prompt: 'Optimize SQL' });

    const fromTxtBlank = parseImportedPrompts('First paragraph\nline 2\n\nSecond prompt', 'tasks.txt');
    expect(fromTxtBlank).toHaveLength(2);
    expect(fromTxtBlank[0].prompt).toContain('First paragraph');
    expect(fromTxtBlank[1].prompt).toBe('Second prompt');

    const fromTxtLines = parseImportedPrompts('Task 1\nTask 2\nTask 3', 'lines.txt');
    expect(fromTxtLines).toHaveLength(3);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Concurrent API, Transport Selection, Metrics & Abort
// ─────────────────────────────────────────────────────────────────────────────

describe('concurrent-api – transport auto-selection & request building', () => {
  it('derives Manager relay URL when deviceMetricsUrl ends with /api/v1/resources/public', () => {
    expect(deriveManagerRelayUrl('http://192.168.1.20:8080/api/v1/resources/public'))
      .toBe('http://192.168.1.20:8080/api/v1/concurrent-stream');
    expect(deriveManagerRelayUrl('http://192.168.1.20:8080/api/v1/resources/public/'))
      .toBe('http://192.168.1.20:8080/api/v1/concurrent-stream');
    expect(deriveManagerRelayUrl('http://192.168.1.20:8888/api/all')).toBe('');
    expect(deriveManagerRelayUrl('')).toBe('');
  });

  it('follows strict auto-selection priority: explicit ?relay > derived Manager > Vite local > Direct', () => {
    const t1 = resolveConcurrentTransport({
      explicitRelayUrl: 'http://10.0.0.1:9000/custom-relay',
      deviceMetricsUrl: 'http://10.0.0.2:8080/api/v1/resources/public',
      localRelayAvailable: true,
      baseUrl: 'http://10.0.0.3:18080',
    });
    expect(t1.primary).toMatchObject({ mode: 'relay', source: 'explicit', url: 'http://10.0.0.1:9000/custom-relay' });
    expect(t1.candidates.map((c) => c.source)).toEqual(['explicit', 'manager', 'vite', 'direct']);

    const t2 = resolveConcurrentTransport({
      explicitRelayUrl: '',
      deviceMetricsUrl: 'http://10.0.0.2:8080/api/v1/resources/public',
      localRelayAvailable: true,
      baseUrl: 'http://10.0.0.3:18080',
    });
    expect(t2.primary).toMatchObject({ mode: 'relay', source: 'manager', url: 'http://10.0.0.2:8080/api/v1/concurrent-stream' });

    const t3 = resolveConcurrentTransport({
      explicitRelayUrl: '',
      deviceMetricsUrl: 'http://10.0.0.2:8888/api/all',
      localRelayAvailable: true,
      baseUrl: 'http://10.0.0.3:18080',
    });
    expect(t3.primary).toMatchObject({ mode: 'relay', source: 'vite', url: CONCURRENT_RELAY_PATH });

    const t4 = resolveConcurrentTransport({
      explicitRelayUrl: '',
      deviceMetricsUrl: '',
      localRelayAvailable: false,
      baseUrl: 'http://10.0.0.3:18080',
    });
    expect(t4.primary).toMatchObject({ mode: 'direct', source: 'direct', url: 'http://10.0.0.3:18080/v1/chat/completions' });
  });

  it('probeLocalRelay requires JSON { ok: true } and rejects static SPA text/html 200 fallbacks', async () => {
    const okRelay = vi.fn(async () => ({
      ok: true,
      headers: { get: () => 'application/json; charset=utf-8' },
      json: async () => ({ ok: true, mode: 'vite-relay' }),
    }));
    await expect(probeLocalRelay({ fetchImpl: okRelay })).resolves.toBe(true);

    const spaFallback = vi.fn(async () => ({
      ok: true,
      headers: { get: () => 'text/html; charset=utf-8' },
      json: async () => { throw new Error('not json'); },
    }));
    await expect(probeLocalRelay({ fetchImpl: spaFallback })).resolves.toBe(false);
  });

  it('builds Qwen4-aware request bodies respecting thinking off/on & reasoning_effort', () => {
    const qwen4Off = buildConcurrentRequestBody({
      model: 'Qwen4-35B-A3B-Q4_K_M',
      messages: [{ role: 'user', content: 'hi' }],
      maxTokens: 256,
      temperature: 0.6,
      thinking: 'off',
    });
    expect(qwen4Off).toMatchObject({
      model: 'Qwen4-35B-A3B-Q4_K_M',
      max_tokens: 256,
      temperature: 0.6,
      stream: true,
      timings_per_token: true,
      chat_template_kwargs: { enable_thinking: false },
      reasoning_effort: 'off',
    });

    const qwen3Off = buildConcurrentRequestBody({
      model: 'Qwen3-8B-Q4_K_M',
      messages: [{ role: 'user', content: 'hi' }],
      thinking: 'off',
    });
    expect(qwen3Off.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(qwen3Off.reasoning_effort).toBeUndefined();

    const qwen4On = buildConcurrentRequestBody({
      model: 'Qwen4-35B-A3B-Q4_K_M',
      messages: [{ role: 'user', content: 'hi' }],
      thinking: 'on',
      reasoningEffort: 'medium', // Qwen4 remaps medium -> high
    });
    expect(qwen4On.chat_template_kwargs).toEqual({ enable_thinking: true });
    expect(qwen4On.reasoning_effort).toBe('high');
  });

  it('detects server /slots count and gracefully returns null on 404/error', async () => {
    const okFetch = vi.fn(async () => ({
      ok: true,
      json: async () => Array.from({ length: 16 }, (_, id) => ({ id, n_ctx: 4096 })),
    }));
    await expect(detectServerSlots('http://127.0.0.1:18080', '', { fetchImpl: okFetch, isDev: false }))
      .resolves.toEqual({ slots: 16, nCtxPerSlot: 4096 });

    const notFoundFetch = vi.fn(async () => ({ ok: false, status: 404 }));
    await expect(detectServerSlots('http://127.0.0.1:18080', '', { fetchImpl: notFoundFetch, isDev: false }))
      .resolves.toBeNull();

    const errFetch = vi.fn(async () => { throw new Error('ECONNREFUSED'); });
    await expect(detectServerSlots('http://127.0.0.1:18080', '', { fetchImpl: errFetch, isDev: false }))
      .resolves.toBeNull();
  });

  it('extracts DFlash2 speculative acceptance percentage and computes percentiles', () => {
    expect(extractDraftAcceptPct({ draft_n: 100, draft_n_accepted: 78 })).toBeCloseTo(78, 4);
    expect(extractDraftAcceptPct({ dflash_accept_rate: 0.845 })).toBeCloseTo(84.5, 4);
    expect(extractDraftAcceptPct({ spec_accept_rate: 72.3 })).toBeCloseTo(72.3, 4);
    expect(extractDraftAcceptPct({})).toBeNull();

    expect(percentile([100, 200, 300, 400], 50)).toBe(250);
    expect(percentile([100, 200, 300, 400], 95)).toBeCloseTo(385, 4);
    expect(percentile([42], 95)).toBe(42);
    expect(percentile([], 50)).toBeNull();
  });
});

describe('concurrent-api – multiplexed SSE relay, direct fallback, metrics & abort', () => {
  it('parses multiplexed SSE events and aggregates wall-clock TPS, avg per-user TPS, TTFT P50/P95 & DFlash2 acc%', async () => {
    let clock = 1000;
    const nowFn = () => clock;

    const sseLines = [
      'data: {"slot":0,"type":"start","ts_ms":1000}\n\n',
      'data: {"slot":1,"type":"start","ts_ms":1000}\n\n',
      'data: {"slot":0,"type":"chunk","data":{"choices":[{"delta":{"content":"你好"}}],"timings":{"prompt_ms":100,"predicted_n":20,"predicted_ms":500,"predicted_per_second":40.0,"draft_n":50,"draft_n_accepted":40}}}\n\n',
      'data: {"slot":1,"type":"chunk","data":{"choices":[{"delta":{"content":"世界"}}],"timings":{"prompt_ms":300,"predicted_n":30,"predicted_ms":600,"predicted_per_second":50.0,"draft_n":50,"draft_n_accepted":35}}}\n\n',
      'data: {"slot":0,"type":"done","elapsed_ms":1000}\n\n',
      'data: {"slot":1,"type":"done","elapsed_ms":1000}\n\n',
      'data: {"type":"all_done","elapsed_ms":1000}\n\n',
      'data: [DONE]\n\n',
    ];

    let readIdx = 0;
    const encoder = new TextEncoder();
    const fetchMock = vi.fn(async (_url, opts) => {
      const body = JSON.parse(opts.body);
      expect(body.target_url).toBe('http://127.0.0.1:18080/v1/chat/completions');
      expect(body.requests).toHaveLength(2);

      const reader = {
        read: vi.fn(async () => {
          if (readIdx >= sseLines.length) return { done: true };
          clock += 100;
          return { done: false, value: encoder.encode(sseLines[readIdx++]) };
        }),
        cancel: vi.fn(async () => {}),
        releaseLock: vi.fn(),
      };
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'text/event-stream' },
        body: { getReader: () => reader },
      };
    });

    const slots = buildPackSlots('office_mixed', 2);
    const result = await runConcurrentBatch({
      baseUrl: 'http://127.0.0.1:18080',
      model: 'Qwen4-35B-A3B',
      slots,
      explicitRelayUrl: '/lw-concurrent-stream',
      fetchImpl: fetchMock,
      nowFn,
    });

    expect(result.aborted).toBe(false);
    expect(result.transport.mode).toBe('relay');
    expect(result.slots[0].status).toBe('done');
    expect(result.slots[1].status).toBe('done');
    expect(result.slots[0].text).toBe('你好');
    expect(result.slots[1].text).toBe('世界');

    // Total tokens = 20 + 30 = 50, wallElapsed = 1000ms -> 50.0 tok/s
    expect(result.summary.totalTokens).toBe(50);
    expect(result.summary.wallElapsedMs).toBe(1000);
    expect(result.summary.wallAggTps).toBeCloseTo(50, 2);
    // Server-backed Decode Agg TPS = sum(per-slot tg) = 40 + 50 = 90.0 (= avg 45.0 * 2)
    expect(result.summary.decodeAggTps).toBeCloseTo(90, 2);
    // Avg per-user TPS = (40 + 50) / 2 = 45.0
    expect(result.summary.avgPerUserTps).toBeCloseTo(45, 2);
    // DFlash2 acc% = (80 + 70) / 2 = 75.0%
    expect(result.summary.avgDraftAcceptPct).toBeCloseTo(75, 2);
    expect(result.summary.ttftP50Ms).toBeGreaterThan(0);
    expect(result.summary.ttftP95Ms).toBeGreaterThanOrEqual(result.summary.ttftP50Ms);
    expect(result.summary.counts.done).toBe(2);
    expect(result.summary.counts.error).toBe(0);
  });

  it('automatically falls back to direct browser fetch() when relay returns 404 and uses client TPS fallback', async () => {
    let clock = 5000;
    const nowFn = () => {
      clock += 50;
      return clock;
    };

    const transportChanges = [];
    const fetchMock = vi.fn(async (url) => {
      if (String(url).includes('/lw-concurrent-stream')) {
        return {
          ok: false,
          status: 404,
          statusText: 'Not Found',
          text: async () => 'Not Found',
        };
      }
      return makeSseResponse([
        'data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":" world"}}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    });

    const slots = buildPackSlots('office_mixed', 2);
    const result = await runConcurrentBatch({
      baseUrl: 'http://127.0.0.1:18080',
      model: 'test-model',
      slots,
      localRelayAvailable: true,
      fetchImpl: fetchMock,
      nowFn,
      isDev: false,
      onTransportChange: (t) => transportChanges.push(t.mode),
    });

    expect(transportChanges).toEqual(['relay', 'relay', 'direct']);
    expect(result.transport.mode).toBe('direct');
    expect(result.slots[0].text).toBe('Hello world');
    expect(result.slots[1].text).toBe('Hello world');
    expect(result.summary.totalTokens).toBe(4);
    expect(result.summary.tgSource).toBe('client');
    expect(result.summary.avgPerUserTps).toBeGreaterThan(0);

    // Verify JSON & CSV export builders
    const json = buildReportJson({
      model: 'test-model',
      baseUrl: 'http://127.0.0.1:18080',
      currentRun: { ...result, concurrency: 2 },
      ladderRuns: [{ ...result, concurrency: 2 }],
    });
    expect(json.current_run.summary.total_tokens).toBe(4);
    expect(json.ladder_runs).toHaveLength(1);

    const csv = buildReportCsv({
      model: 'test-model',
      baseUrl: 'http://127.0.0.1:18080',
      currentRun: { ...result, concurrency: 2 },
      ladderRuns: [{ ...result, concurrency: 2 }],
    });
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('ladder_summary');
    expect(csv).toContain('slot_detail');
  });

  it('cancels cleanly on AbortController without leaking reader locks', async () => {
    const ctl = new AbortController();
    let releaseRead;
    const cancelSpy = vi.fn(async () => {});
    const releaseLockSpy = vi.fn();

    const fetchMock = vi.fn(async (_url, opts) => {
      opts.signal.addEventListener('abort', () => {
        releaseRead?.();
      });
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'text/event-stream' },
        body: {
          getReader: () => ({
            read: vi.fn(() => new Promise((_resolve, reject) => {
              releaseRead = () => reject(new DOMException('Aborted', 'AbortError'));
            })),
            cancel: cancelSpy,
            releaseLock: releaseLockSpy,
          }),
        },
      };
    });

    const slots = buildPackSlots('office_mixed', 4);
    const pending = runConcurrentBatch({
      baseUrl: 'http://127.0.0.1:18080',
      model: 'test-model',
      slots,
      explicitRelayUrl: '/lw-concurrent-stream',
      signal: ctl.signal,
      fetchImpl: fetchMock,
    });

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    ctl.abort();
    const result = await pending;

    expect(result.aborted).toBe(true);
    expect(result.slots.every((s) => s.status === 'aborted')).toBe(true);
    expect(cancelSpy).toHaveBeenCalledOnce();
    expect(releaseLockSpy).toHaveBeenCalledOnce();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Vite Relay Middleware (SSRF check, Multiplexing, Disconnect Cleanup)
// ─────────────────────────────────────────────────────────────────────────────

describe('vite.config.js – lwConcurrentStreamPlugin middleware', () => {
  function invokeMiddleware(middleware, { method = 'POST', body = '' } = {}) {
    const req = new EventEmitter();
    req.method = method;
    req.resume = () => {};

    const res = new EventEmitter();
    res.statusCode = null;
    res.headers = {};
    res.chunks = [];
    res.writableEnded = false;
    res.destroyed = false;
    res.headersSent = false;
    res.writeHead = (code, hdrs = {}) => {
      res.statusCode = code;
      res.headers = hdrs;
      res.headersSent = true;
    };
    res.flushHeaders = () => {};
    res.write = (chunk) => {
      res.chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    };
    res.end = (chunk) => {
      if (chunk) res.write(chunk);
      res.writableEnded = true;
      res.emit('finish');
    };

    middleware(req, res);

    if (method === 'POST') {
      queueMicrotask(() => {
        if (body) req.emit('data', Buffer.from(body, 'utf8'));
        req.emit('end');
      });
    }

    return { req, res };
  }

  it('responds ok to GET probe and blocks non-http(s) SSRF targets with 400', async () => {
    const middleware = createConcurrentStreamMiddleware();

    const probe = invokeMiddleware(middleware, { method: 'GET' });
    expect(probe.res.statusCode).toBe(200);
    expect(JSON.parse(probe.res.chunks.join(''))).toEqual({ ok: true, mode: 'vite-relay' });

    const ssrf = invokeMiddleware(middleware, {
      method: 'POST',
      body: JSON.stringify({
        target_url: 'file:///etc/passwd',
        requests: [{ slot: 0, body: {} }],
      }),
    });
    await vi.waitFor(() => expect(ssrf.res.writableEnded).toBe(true));
    expect(ssrf.res.statusCode).toBe(400);
    expect(ssrf.res.chunks.join('')).toContain('Only http: and https:');
  });

  it('multiplexes parallel upstream SSE responses into the shared relay contract', async () => {
    const fakeHttp = {
      request: vi.fn((_opts, cb) => {
        const upReq = new EventEmitter();
        upReq.destroyed = false;
        upReq.destroy = vi.fn(() => { upReq.destroyed = true; });
        upReq.end = (bodyBuf) => {
          const parsed = JSON.parse(bodyBuf.toString('utf8'));
          const upRes = new EventEmitter();
          upRes.statusCode = 200;
          upRes.headers = { 'content-type': 'text/event-stream' };
          cb(upRes);
          queueMicrotask(() => {
            upRes.emit('data', Buffer.from(`data: {"choices":[{"delta":{"content":"ans-${parsed.slotTag}"}}]}\n\n`));
            upRes.emit('data', Buffer.from('data: [DONE]\n\n'));
            upRes.emit('end');
          });
        };
        return upReq;
      }),
    };

    const middleware = createConcurrentStreamMiddleware({ httpMod: fakeHttp });
    const { res } = invokeMiddleware(middleware, {
      method: 'POST',
      body: JSON.stringify({
        target_url: 'http://127.0.0.1:18080/v1/chat/completions',
        api_key: 'sk-local',
        requests: [
          { slot: 0, body: { slotTag: 'A' } },
          { slot: 1, body: { slotTag: 'B' } },
        ],
      }),
    });

    await vi.waitFor(() => expect(res.writableEnded).toBe(true));
    expect(res.statusCode).toBe(200);
    expect(fakeHttp.request).toHaveBeenCalledTimes(2);

    const output = res.chunks.join('');
    expect(output).toContain('"type":"start"');
    expect(output).toContain('"content":"ans-A"');
    expect(output).toContain('"content":"ans-B"');
    expect(output).toContain('"type":"done"');
    expect(output).toContain('"type":"all_done"');
    expect(output).toContain('data: [DONE]');
  });

  it('destroys active upstream sockets when client aborts connection', async () => {
    const upstreams = [];
    const fakeHttp = {
      request: vi.fn((_opts, _cb) => {
        const upReq = new EventEmitter();
        upReq.destroyed = false;
        upReq.destroy = vi.fn(() => { upReq.destroyed = true; });
        upReq.end = () => {};
        upstreams.push(upReq);
        return upReq;
      }),
    };

    const middleware = createConcurrentStreamMiddleware({ httpMod: fakeHttp });
    const { req } = invokeMiddleware(middleware, {
      method: 'POST',
      body: JSON.stringify({
        target_url: 'http://127.0.0.1:18080/v1/chat/completions',
        requests: [
          { slot: 0, body: {} },
          { slot: 1, body: {} },
        ],
      }),
    });

    await vi.waitFor(() => expect(upstreams).toHaveLength(2));
    req.emit('aborted');
    expect(upstreams[0].destroy).toHaveBeenCalledOnce();
    expect(upstreams[1].destroy).toHaveBeenCalledOnce();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. Store URL Deep-Linking & App Mode Switching
// ─────────────────────────────────────────────────────────────────────────────

describe('store & App – URL deep-linking and mode switching', () => {
  it('parses ?mode=concurrent&parallel=16&relay=... without breaking existing launch params', () => {
    const res = store.applyLaunchParameters(new URLSearchParams(
      '?api=http%3A%2F%2F192.0.2.10%3A18080&model=Qwen4-35B&metrics=http%3A%2F%2F192.0.2.10%3A8080%2Fapi%2Fv1%2Fresources%2Fpublic&mode=concurrent&parallel=16&relay=http%3A%2F%2F192.0.2.10%3A8080%2Fapi%2Fv1%2Fconcurrent-stream'
    ));

    expect(res).toMatchObject({
      baseUrl: 'http://192.0.2.10:18080',
      modelId: 'Qwen4-35B',
      mode: 'concurrent',
      parallel: 16,
      relayUrl: 'http://192.0.2.10:8080/api/v1/concurrent-stream',
    });
    expect(store.getConcurrentLaunchConfig()).toEqual({
      mode: 'concurrent',
      parallel: 16,
      relayUrl: 'http://192.0.2.10:8080/api/v1/concurrent-stream',
    });

    // Rejects javascript: relay URL
    store.applyLaunchParameters(new URLSearchParams('?relay=javascript:alert(1)&mode=concurrent'));
    expect(store.getConcurrentRelayUrl()).toBe('http://192.0.2.10:8080/api/v1/concurrent-stream');
  });

  it('boots App directly into concurrent 16-way mode via URL query while keeping Header and StatusStrip visible', () => {
    setViewport(1280);
    window.history.replaceState({}, '', '/?mode=concurrent&parallel=16');
    store.applyLaunchParameters();
    store.saveSettings({ baseUrl: 'http://127.0.0.1:18080', showStatusStrip: true });
    store.saveAvailableModels('http://127.0.0.1:18080', ['Qwen4-35B-A3B']);
    store.setCurrentModel('http://127.0.0.1:18080', 'Qwen4-35B-A3B');

    const root = document.createElement('div');
    document.body.appendChild(root);
    const app = new App(root);
    app._render();
    app._syncSidebarLayout();
    app._bindEvents();

    expect(app.getMode()).toBe('concurrent');
    expect(root.querySelector('#mode-btn-concurrent').getAttribute('aria-selected')).toBe('true');
    expect(root.querySelector('#sidebar').classList.contains('hidden')).toBe(true);
    expect(root.querySelector('#chat-pane-wrapper').classList.contains('hidden')).toBe(true);
    expect(root.querySelector('#concurrent-bench-mount').classList.contains('hidden')).toBe(false);
    // Header + ModelPicker + StatusStrip stay visible
    expect(root.querySelector('#model-picker-btn')).not.toBeNull();
    expect(root.querySelector('.status-strip').classList.contains('hidden')).toBe(false);
    // 16 tiles in 4x4 grid
    expect(root.querySelectorAll('.cb-tile')).toHaveLength(16);
    expect(root.querySelector('#cb-grid').className).toContain('md:grid-cols-4');

    // Toggle back to Single Chat mode
    root.querySelector('#mode-btn-chat').click();
    expect(app.getMode()).toBe('chat');
    expect(root.querySelector('#sidebar').classList.contains('hidden')).toBe(false);
    expect(root.querySelector('#chat-pane-wrapper').classList.contains('hidden')).toBe(false);
    expect(root.querySelector('#concurrent-bench-mount').classList.contains('hidden')).toBe(true);

    app.concurrentBench.destroy();
    app.statusStrip?.destroy();
  });

  it('aborts an active concurrent benchmark cleanly when switching back to single-user chat', async () => {
    setViewport(1280);
    store.saveSettings({ baseUrl: 'http://127.0.0.1:18080' });
    store.saveAvailableModels('http://127.0.0.1:18080', ['Qwen4-35B-A3B']);
    store.setCurrentModel('http://127.0.0.1:18080', 'Qwen4-35B-A3B');

    let aborted = false;
    let releaseRead;
    vi.stubGlobal('fetch', vi.fn(async (url, opts) => {
      if (String(url).includes('/slots')) return { ok: false, status: 404 };
      if (String(url).includes('/props')) return { ok: false, status: 404 };
      if (opts?.method === 'GET' && String(url).includes('/lw-concurrent-stream')) {
        return { ok: true, headers: { get: () => 'application/json' }, json: async () => ({ ok: true }) };
      }
      opts.signal.addEventListener('abort', () => {
        aborted = true;
        releaseRead?.();
      });
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'text/event-stream' },
        body: {
          getReader: () => ({
            read: vi.fn(() => new Promise((_res, rej) => {
              releaseRead = () => rej(new DOMException('Aborted', 'AbortError'));
            })),
            cancel: vi.fn(async () => {}),
            releaseLock: vi.fn(),
          }),
        },
      };
    }));

    const root = document.createElement('div');
    document.body.appendChild(root);
    const app = new App(root);
    app._render();
    app._bindEvents();
    app._loadCurrentConversation();

    root.querySelector('#mode-btn-concurrent').click();
    const runPromise = app.concurrentBench.startRun();
    await vi.waitFor(() => expect(app.concurrentBench.isRunning()).toBe(true));

    // Switch back to chat while running -> must abort without leaking SSE
    root.querySelector('#mode-btn-chat').click();
    await runPromise;

    expect(aborted).toBe(true);
    expect(app.concurrentBench.isRunning()).toBe(false);
    expect(app.getMode()).toBe('chat');

    app.concurrentBench.destroy();
    app.statusStrip?.destroy();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. ConcurrentBench UI Component Tests
// ─────────────────────────────────────────────────────────────────────────────

describe('ConcurrentBench UI component', () => {
  it('auto-detects server slots, defaults concurrency, and warns on slot overflow or direct >6 limit', async () => {
    store.saveSettings({ baseUrl: 'http://127.0.0.1:18080', deviceMetricsUrl: '' });
    const fetchMock = vi.fn(async (url) => {
      if (String(url).includes('/lw-concurrent-stream')) {
        return { ok: false, status: 404 };
      }
      if (String(url).includes('/slots')) {
        return { ok: true, json: async () => Array.from({ length: 8 }, (_, id) => ({ id, n_ctx: 8192 })) };
      }
      return { ok: false, status: 404 };
    });

    const bench = new ConcurrentBench({
      getModel: () => 'Qwen4-35B-A3B',
      getApiConfig: () => ({ baseUrl: 'http://127.0.0.1:18080', apiKey: '' }),
      fetchImpl: fetchMock,
    });
    document.body.appendChild(bench.render());

    await bench.onActivate();

    // Auto-defaulted to 8 slots, direct mode because local relay returned 404
    expect(bench.el.querySelector('#cb-slots-text').textContent).toBe('服务端槽位: 8');
    expect(bench.el.querySelectorAll('.cb-tile')).toHaveLength(8);
    expect(bench.el.querySelector('#cb-transport-label').textContent).toBe('浏览器直连');
    // Direct > 6 warning must be visible at N=8
    expect(bench.el.querySelector('[data-notice="direct-conn-limit"]')).not.toBeNull();
    // Not overflowing slots yet
    expect(bench.el.querySelector('[data-notice="slot-overflow"]')).toBeNull();

    // User selects 16 > 8 server slots -> overflow hint appears
    bench.el.querySelector('[data-concurrency="16"]').click();
    expect(bench.el.querySelectorAll('.cb-tile')).toHaveLength(16);
    expect(bench.el.querySelector('[data-notice="slot-overflow"]')?.textContent)
      .toContain('超出服务端 -np 槽位');

    expect(pickDefaultConcurrencyForSlots(16)).toBe(16);
    expect(pickDefaultConcurrencyForSlots(12)).toBe(8);
    expect(pickDefaultConcurrencyForSlots(2)).toBe(1);
    expect(computeLadderSteps(16, 8)).toEqual([1, 4, 8]);
    expect(computeLadderSteps(1, 16)).toEqual([1, 4, 8, 16]);

    bench.destroy();
  });

  it('streams a run, opens Slot Detail Modal with rendered Markdown, and supports Prompt Editor & Ladder Sweep SVG chart', async () => {
    store.saveSettings({
      baseUrl: 'http://127.0.0.1:18080',
      deviceMetricsUrl: 'http://127.0.0.1:8080/api/v1/resources/public',
    });

    const fetchMock = vi.fn(async (url, opts) => {
      if (String(url).includes('/slots')) {
        return { ok: true, json: async () => Array.from({ length: 4 }, (_, id) => ({ id, n_ctx: 4096 })) };
      }
      if (String(url).includes('/api/v1/concurrent-stream')) {
        const reqBody = JSON.parse(opts.body);
        const events = [];
        for (const r of reqBody.requests) {
          events.push(`data: ${JSON.stringify({ slot: r.slot, type: 'start', ts_ms: Date.now() })}\n\n`);
          events.push(`data: ${JSON.stringify({
            slot: r.slot,
            type: 'chunk',
            data: {
              choices: [{ delta: { content: `**Slot ${r.slot}** answer with \`code\`` } }],
              timings: { prompt_ms: 85 + r.slot * 10, predicted_n: 32, predicted_ms: 800, predicted_per_second: 40, draft_n: 40, draft_n_accepted: 32 },
            },
          })}\n\n`);
          events.push(`data: ${JSON.stringify({ slot: r.slot, type: 'done', elapsed_ms: 900 })}\n\n`);
        }
        events.push(`data: ${JSON.stringify({ type: 'all_done', elapsed_ms: 950 })}\n\n`);
        events.push('data: [DONE]\n\n');
        return makeSseResponse(events);
      }
      return { ok: false, status: 404 };
    });

    const bench = new ConcurrentBench({
      getModel: () => 'Qwen4-35B-A3B',
      getApiConfig: () => ({ baseUrl: 'http://127.0.0.1:18080', apiKey: '' }),
      cooldownMs: 0,
      fetchImpl: fetchMock,
    });
    document.body.appendChild(bench.render());
    await bench.onActivate();

    // Auto-derived Manager relay active
    expect(bench.el.querySelector('#cb-transport-label').textContent).toContain('多路复用中继');

    // Run 4-way batch
    const runResult = await bench.startRun();
    expect(runResult.summary.counts.done).toBe(4);
    expect(bench.el.querySelector('#cb-hud-agg-tps').textContent).not.toBe('—');
    const tile0 = bench.el.querySelectorAll('.cb-tile')[0];
    expect(tile0.textContent).toContain('Slot 0');
    expect(tile0.textContent).toContain('acc 80%');
    // Tile body itself renders Markdown HTML (<strong> / <code>), not raw **...**
    expect(tile0.querySelector('.cb-tile-content strong')?.textContent).toBe('Slot 0');
    expect(tile0.querySelector('.cb-tile-content code')?.textContent).toBe('code');

    // Click tile 0 -> opens Detail Modal with rendered Markdown (<strong> and <code>)
    bench.el.querySelectorAll('.cb-tile')[0].click();
    const detailModal = document.querySelector('#cb-detail-modal');
    expect(detailModal).not.toBeNull();
    expect(detailModal.querySelector('strong')?.textContent).toBe('Slot 0');
    expect(detailModal.querySelector('code')?.textContent).toBe('code');
    expect(detailModal.textContent).toContain('DFlash2 acc 80.0%');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(document.querySelector('#cb-detail-modal')).toBeNull();

    // Open Prompt Editor modal & modify slot 0
    bench.el.querySelector('#cb-edit-prompts-btn').click();
    const editorModal = document.querySelector('#cb-editor-modal');
    expect(editorModal).not.toBeNull();
    editorModal.querySelector('[data-editor-row="0"] .cb-ed-prompt').value = 'Custom edited benchmark prompt';
    editorModal.querySelector('#cb-ed-save').click();
    expect(document.querySelector('#cb-editor-modal')).toBeNull();
    expect(bench.el.querySelectorAll('.cb-tile')[0].textContent).toContain('Custom edited benchmark prompt');

    // Switch to shared_rag & broadcast pack UI extras
    bench.setPreset('shared_rag');
    expect(bench.el.querySelector('#cb-rag-toggle')?.textContent).toContain('共享上下文文档');
    bench.setPreset('broadcast');
    expect(bench.el.querySelector('#cb-broadcast-lib-select')).not.toBeNull();
    expect(bench.el.querySelector('#cb-broadcast-diverse')?.checked).toBe(true);

    // Run Ladder Sweep (filtered to [1, 4] because detected serverSlots = 4)
    const ladderRuns = await bench.startLadderSweep();
    expect(ladderRuns.map((r) => r.concurrency)).toEqual([1, 4]);
    const ladderPanel = bench.el.querySelector('#cb-ladder-panel');
    expect(ladderPanel.classList.contains('hidden')).toBe(false);
    expect(ladderPanel.querySelector('svg.cb-ladder-svg')).not.toBeNull();
    expect(ladderPanel.querySelectorAll('tbody tr')).toHaveLength(2);

    // Export JSON includes ladder runs
    const exportedJson = bench.exportJson();
    expect(exportedJson.ladder_runs).toHaveLength(2);
    expect(exportedJson.ladder_runs[1].concurrency).toBe(4);

    // Clear results keeps config/preset/slots count, clears HUD & ladder
    bench.el.querySelector('#cb-clear-btn').click();
    expect(bench.el.querySelector('#cb-hud-agg-tps').textContent).toBe('—');
    expect(bench.el.querySelector('#cb-ladder-panel').classList.contains('hidden')).toBe(true);
    expect(bench.el.querySelector('#cb-preset-select').value).toBe('broadcast');

    // Switch to dflash_peak (Maclaurin 16-slot) -> all slots Maclaurin, no Temp control override
    bench.setPreset('dflash_peak');
    expect(bench.el.querySelector('#cb-temperature')).toBeNull();
    expect(bench.el.querySelectorAll('.cb-tile')[0].textContent).toContain('Maclaurin');

    // Reset restores default preset, unlimited max_tokens, and clears custom prompts
    bench.el.querySelector('#cb-reset-btn').click();
    expect(bench.el.querySelector('#cb-preset-select').value).toBe('office_mixed');
    expect(bench.el.querySelector('#cb-max-tokens').value).toBe('');
    expect(bench.el.querySelectorAll('.cb-tile')[0].textContent).not.toContain('Custom edited benchmark prompt');

    bench.destroy();
  });

  it('defaults to unlimited maxTokens (omitting max_tokens) and supports refreshStatus()', async () => {
    const bodyUnlimited = buildConcurrentRequestBody({
      model: 'Qwen4-35B-A3B',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(bodyUnlimited).not.toHaveProperty('max_tokens');
    expect(bodyUnlimited).not.toHaveProperty('temperature');

    const bodyCapped = buildConcurrentRequestBody({
      model: 'Qwen4-35B-A3B',
      messages: [{ role: 'user', content: 'hi' }],
      maxTokens: 4096,
    });
    expect(bodyCapped.max_tokens).toBe(4096);

    const onRefreshModels = vi.fn(async () => {});
    const fetchMock = vi.fn(async (url) => {
      if (String(url).includes('/slots')) {
        return { ok: true, json: async () => Array.from({ length: 16 }, (_, id) => ({ id, n_ctx: 8192 })) };
      }
      return { ok: false, status: 404 };
    });
    const bench = new ConcurrentBench({
      getModel: () => 'Qwen4-35B-A3B',
      getApiConfig: () => ({ baseUrl: 'http://127.0.0.1:18080', apiKey: '' }),
      onRefreshModels,
      fetchImpl: fetchMock,
    });
    document.body.appendChild(bench.render());
    expect(bench.el.querySelector('#cb-max-tokens').value).toBe('');
    await bench.refreshStatus();
    expect(onRefreshModels).toHaveBeenCalledTimes(1);
    expect(bench.el.querySelector('#cb-slots-text').textContent).toContain('16');
    bench.destroy();
  });

  it('prevents sub-millisecond burst spikes in instantAggTps / peakInstantAggTps', () => {
    const slots = [
      { status: 'streaming', completionTokens: 200, clientChunkTokens: 200 },
    ];
    // Simulate sub-millisecond burst (0.7ms span) -> must NOT yield 67,000+ tok/s
    const burstAgg = computeAggregateMetrics(slots, {
      startedAtMs: 1000,
      tokenSamples: [
        { t: 2000.0, tokens: 150 },
        { t: 2000.7, tokens: 197 },
      ],
    }, 2000.7);
    expect(burstAgg.instantAggTps).toBe(0);
    expect(burstAgg.peakInstantAggTps).toBe(0);

    // Valid >=500ms rolling window (1000ms span, 800 tokens -> 800 tok/s)
    const validAgg = computeAggregateMetrics(slots, {
      startedAtMs: 1000,
      tokenSamples: [
        { t: 2000, tokens: 100 },
        { t: 2500, tokens: 500 },
        { t: 3000, tokens: 900 },
      ],
    }, 3000);
    expect(validAgg.instantAggTps).toBeCloseTo(800, 1);
    expect(validAgg.peakInstantAggTps).toBeCloseTo(800, 1);
  });

  it('computes server-backed decodeAggTps and prefers serverWallElapsedMs even when client UI stalls', () => {
    const slots = [
      { status: 'done', completionTokens: 1000, serverDecodeTps: 52.5, startedAtMs: 0, endedAtMs: 25000, serverElapsedMs: 20000 },
      { status: 'done', completionTokens: 1000, serverDecodeTps: 52.5, startedAtMs: 0, endedAtMs: 25000, serverElapsedMs: 20000 },
      { status: 'done', completionTokens: 1000, serverDecodeTps: 52.5, startedAtMs: 0, endedAtMs: 25000, serverElapsedMs: 20000 },
      { status: 'done', completionTokens: 1000, serverDecodeTps: 52.5, startedAtMs: 0, endedAtMs: 25000, serverElapsedMs: 20000 },
    ];
    // Client clock took 28000ms (e.g. 8s browser stall), server took 20000ms
    const agg = computeAggregateMetrics(slots, {
      startedAtMs: 0,
      endedAtMs: 28000,
      serverWallElapsedMs: 20000,
      tokenSamples: [],
    }, 28000);
    expect(agg.decodeAggTps).toBeCloseTo(210.0, 2); // 52.5 * 4
    expect(agg.avgPerUserTps).toBeCloseTo(52.5, 2);
    expect(agg.wallElapsedMs).toBe(20000); // trusts serverWallElapsedMs over stalled client 28000ms
    expect(agg.wallAggTps).toBeCloseTo(200.0, 2); // 4000 / 20s
  });
});
