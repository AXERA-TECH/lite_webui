import { describe, it, expect, vi } from 'vitest';
import {
  buildRequestConfig,
  apiEndpointPath,
  isDeepSeekEndpoint,
  fetchModels,
  fetchModelsWithCapabilities,
  extractModelCapabilitiesFromList,
  clearEndpointCompatCache,
  streamCompletion,
  transcribeAudio,
  generateSpeech,
  streamSpeech,
  generateImage,
  extractServerMetrics,
  formatTtft,
  formatTps,
  formatMessagesForApi,
  LEGACY_AUTO_STOP_REPETITION_NOTICE,
} from '../src/api.js';

describe('provider endpoint paths', () => {
  it('recognises the DeepSeek public API host', () => {
    expect(isDeepSeekEndpoint('https://api.deepseek.com')).toBe(true);
    expect(isDeepSeekEndpoint('https://api.deepseek.com/')).toBe(true);
    expect(isDeepSeekEndpoint('https://example.com')).toBe(false);
  });

  it('uses DeepSeek paths without /v1 and keeps /v1 for other APIs', () => {
    expect(apiEndpointPath('https://api.deepseek.com', '/models')).toBe('/models');
    expect(apiEndpointPath('https://api.deepseek.com', '/chat/completions')).toBe('/chat/completions');
    expect(apiEndpointPath('http://localhost:8000', '/models')).toBe('/v1/models');
  });
});

// ─── buildRequestConfig ──────────────────────────────────────────────────────

describe('buildRequestConfig – dev mode (isDev=true)', () => {
  it('uses /lw-proxy as urlBase', () => {
    const { urlBase } = buildRequestConfig('http://203.0.113.10:8000', '', true);
    expect(urlBase).toBe('/lw-proxy');
  });

  it('sets X-LW-Target header to the cleaned baseUrl', () => {
    const { headers } = buildRequestConfig('http://203.0.113.10:8000/', '', true);
    expect(headers['X-LW-Target']).toBe('http://203.0.113.10:8000');
  });

  it('strips trailing slash from X-LW-Target', () => {
    const { headers } = buildRequestConfig('http://localhost:8000/', '', true);
    expect(headers['X-LW-Target']).toBe('http://localhost:8000');
  });

  it('normalizes a copied OpenAI-style /v1 base URL', () => {
    const { headers } = buildRequestConfig('http://192.0.2.10:18080/v1/', '', true);
    expect(headers['X-LW-Target']).toBe('http://192.0.2.10:18080');
  });

  it('does NOT add Authorization header when apiKey is empty', () => {
    const { headers } = buildRequestConfig('http://localhost:8000', '', true);
    expect(headers['Authorization']).toBeUndefined();
  });

  it('adds Authorization header when apiKey is provided', () => {
    const { headers } = buildRequestConfig('http://localhost:8000', 'sk-test', true);
    expect(headers['Authorization']).toBe('Bearer sk-test');
  });
});

describe('buildRequestConfig – prod mode (isDev=false)', () => {
  it('uses cleaned baseUrl as urlBase', () => {
    const { urlBase } = buildRequestConfig('http://203.0.113.10:8000/', '', false);
    expect(urlBase).toBe('http://203.0.113.10:8000');
  });

  it('normalizes a trailing /v1 so production direct requests do not call /v1/v1', () => {
    const { urlBase } = buildRequestConfig('http://192.0.2.10:18080/v1', '', false);
    expect(urlBase).toBe('http://192.0.2.10:18080');
  });

  it('does NOT set X-LW-Target header', () => {
    const { headers } = buildRequestConfig('http://localhost:8000', '', false);
    expect(headers['X-LW-Target']).toBeUndefined();
  });

  it('does NOT add Authorization header when apiKey is empty', () => {
    const { headers } = buildRequestConfig('http://localhost:8000', '', false);
    expect(headers['Authorization']).toBeUndefined();
  });

  it('adds Authorization header when apiKey is provided', () => {
    const { headers } = buildRequestConfig('http://localhost:8000', 'sk-key', false);
    expect(headers['Authorization']).toBe('Bearer sk-key');
  });
});

// ─── fetchModels ──────────────────────────────────────────────────────────────

describe('fetchModels (dev mode via buildRequestConfig isDev=true default in Vitest)', () => {
  it('calls /lw-proxy/v1/models and sets X-LW-Target', async () => {
    const captured = {};
    vi.stubGlobal('fetch', vi.fn(async (url, opts) => {
      captured.url = url;
      captured.headers = opts?.headers ?? {};
      return { ok: true, json: async () => ({ data: [{ id: 'model-a' }] }) };
    }));

    await fetchModels('http://203.0.113.10:8000', '');
    expect(captured.url).toBe('/lw-proxy/v1/models');
    expect(captured.headers['X-LW-Target']).toBe('http://203.0.113.10:8000');
    vi.unstubAllGlobals();
  });

  it('calls DeepSeek /models while retaining the proxy target', async () => {
    const captured = {};
    vi.stubGlobal('fetch', vi.fn(async (url, opts) => {
      captured.url = url;
      captured.headers = opts?.headers ?? {};
      return { ok: true, json: async () => ({ data: [{ id: 'deepseek-chat' }] }) };
    }));

    const models = await fetchModels('https://api.deepseek.com', 'sk-test');
    expect(captured.url).toBe('/lw-proxy/models');
    expect(captured.headers['X-LW-Target']).toBe('https://api.deepseek.com');
    expect(captured.headers.Authorization).toBe('Bearer sk-test');
    expect(models).toEqual(['deepseek-chat']);
    vi.unstubAllGlobals();
  });

  it('parses OpenAI-style { data: [{id}] } response', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ data: [{ id: 'AXERA-TECH/Qwen3-VL-2B-Instruct' }] }),
    })));

    const models = await fetchModels('http://203.0.113.10:8000', '');
    expect(models).toContain('AXERA-TECH/Qwen3-VL-2B-Instruct');
    vi.unstubAllGlobals();
  });

  it('parses flat string-array response', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ['model-x', 'model-y'],
    })));

    const models = await fetchModels('http://localhost:8000', '');
    expect(models).toContain('model-x');
    vi.unstubAllGlobals();
  });

  it('does NOT add Authorization header when apiKey is empty', async () => {
    const captured = {};
    vi.stubGlobal('fetch', vi.fn(async (url, opts) => {
      captured.headers = opts?.headers ?? {};
      return { ok: true, json: async () => ({ data: [] }) };
    }));

    await fetchModels('http://localhost:8000', '');
    expect(captured.headers['Authorization']).toBeUndefined();
    vi.unstubAllGlobals();
  });

  it('adds Authorization header when apiKey is provided', async () => {
    const captured = {};
    vi.stubGlobal('fetch', vi.fn(async (url, opts) => {
      captured.headers = opts?.headers ?? {};
      return { ok: true, json: async () => ({ data: [] }) };
    }));

    await fetchModels('http://localhost:8000', 'sk-my-key');
    expect(captured.headers['Authorization']).toBe('Bearer sk-my-key');
    vi.unstubAllGlobals();
  });

  it('throws on non-OK HTTP response', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false, status: 500, text: async () => 'Internal error',
    })));

    await expect(fetchModels('http://localhost:8000', '')).rejects.toThrow('500');
    vi.unstubAllGlobals();
  });
});

describe('streamCompletion – server error events', () => {
  it('surfaces an SSE error instead of ending as an empty response', async () => {
    const chunk = 'data: ' + JSON.stringify({
      error: { code: 'mtmd_error', message: 'failed to process mtmd chunk' },
    }) + '\n\n';
    let index = 0;
    const reader = {
      read: vi.fn(async () => (
        index >= 1
          ? { done: true }
          : { done: false, value: new TextEncoder().encode(chunk) }
      )),
    };
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      body: { getReader: () => reader },
    })));

    const stream = streamCompletion('http://localhost:18080', '', 'model-a', []);
    await expect(stream.next()).rejects.toThrow('failed to process mtmd chunk');
    vi.unstubAllGlobals();
  });
});

// ─── streamCompletion ────────────────────────────────────────────────────────

describe('streamCompletion (dev mode)', () => {
  it('calls /lw-proxy/v1/chat/completions and sets X-LW-Target', async () => {
    const captured = {};
    const sseChunks = [
      'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n',
      'data: [DONE]\n\n',
    ];
    let idx = 0;
    const reader = {
      read: vi.fn(async () =>
        idx >= sseChunks.length
          ? { done: true }
          : { done: false, value: new TextEncoder().encode(sseChunks[idx++]) }
      ),
    };

    vi.stubGlobal('fetch', vi.fn(async (url, opts) => {
      captured.url = url;
      captured.headers = opts?.headers ?? {};
      return { ok: true, body: { getReader: () => reader } };
    }));

    const chunks = [];
    for await (const chunk of streamCompletion('http://203.0.113.10:8000', '', 'model', [])) {
      chunks.push(chunk);
    }
    expect(captured.url).toBe('/lw-proxy/v1/chat/completions');
    expect(captured.headers['X-LW-Target']).toBe('http://203.0.113.10:8000');
    expect(chunks).toContain('Hi');
    vi.unstubAllGlobals();
  });

  it('calls DeepSeek /chat/completions without /v1', async () => {
    const captured = {};
    const reader = {
      read: vi.fn()
        .mockResolvedValueOnce({ done: false, value: new TextEncoder().encode('data: [DONE]\n\n') })
        .mockResolvedValueOnce({ done: true }),
    };

    vi.stubGlobal('fetch', vi.fn(async (url, opts) => {
      captured.url = url;
      captured.headers = opts?.headers ?? {};
      return { ok: true, body: { getReader: () => reader } };
    }));

    for await (const _chunk of streamCompletion('https://api.deepseek.com', 'sk-test', 'deepseek-chat', [])) {
      // no-op
    }
    expect(captured.url).toBe('/lw-proxy/chat/completions');
    expect(captured.headers.Authorization).toBe('Bearer sk-test');
    vi.unstubAllGlobals();
  });
});

describe('audio uploads', () => {
  it('transcribeAudio posts multipart form data to /v1/audio/transcriptions', async () => {
    const captured = {};
    vi.stubGlobal('fetch', vi.fn(async (url, opts) => {
      captured.url = url;
      captured.method = opts?.method;
      captured.headers = opts?.headers ?? {};
      captured.body = opts?.body;
      return { ok: true, json: async () => ({ text: 'hello transcript' }) };
    }));

    const file = new File(['audio'], 'meeting.wav', { type: 'audio/wav' });
    const text = await transcribeAudio('http://localhost:8000', 'sk-key', 'audio-model', file);

    expect(captured.url).toBe('/lw-proxy/v1/audio/transcriptions');
    expect(captured.method).toBe('POST');
    expect(captured.headers['Content-Type']).toBeUndefined();
    expect(captured.headers['Authorization']).toBe('Bearer sk-key');
    expect(captured.body).toBeInstanceOf(FormData);
    expect(captured.body.get('model')).toBe('audio-model');
    expect(captured.body.get('file').name).toBe(file.name);
    expect(captured.body.get('file').type).toBe(file.type);
    expect(text).toBe('hello transcript');
    vi.unstubAllGlobals();
  });

  it('generateSpeech posts JSON and returns the binary audio blob', async () => {
    const captured = {};
    vi.stubGlobal('fetch', vi.fn(async (url, opts) => {
      captured.url = url;
      captured.method = opts?.method;
      captured.headers = opts?.headers ?? {};
      captured.body = opts?.body;
      return {
        ok: true,
        blob: async () => new Blob(['RIFF'], { type: 'audio/wav' }),
      };
    }));

    const result = await generateSpeech('http://localhost:18082', '', 'voxcpm2', '今天天气很好。', {
      seed: 42,
    });

    expect(captured.url).toBe('/lw-proxy/v1/audio/speech');
    expect(captured.method).toBe('POST');
    expect(captured.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(captured.body)).toEqual({
      model: 'voxcpm2',
      input: '今天天气很好。',
      response_format: 'wav',
      seed: 42,
    });
    expect(result.contentType).toBe('audio/wav');
    expect(result.seed).toBe(42);
    expect(result.blob.size).toBeGreaterThan(0);
    vi.unstubAllGlobals();
  });
});

// ─── performance metrics (TTFT / decode speed) ────────────────────────────────

describe('extractServerMetrics', () => {
  it('returns null when no usage is provided', () => {
    expect(extractServerMetrics(null)).toBeNull();
    expect(extractServerMetrics({})).toBeNull();
  });

  it('returns null when usage has no recognised metric fields', () => {
    // total_tokens alone is not a displayed metric (redundant with in/out).
    expect(extractServerMetrics({ total_tokens: 20 })).toBeNull();
  });

  it('reads server-reported metrics verbatim', () => {
    const m = extractServerMetrics({
      prompt_tokens: 10, completion_tokens: 512, prefill_tokens: 6,
      ttft_ms: 39.96, prefill_tps: 220.5, decode_tps: 36.13,
    });
    expect(m.ttftMs).toBe(39.96);
    expect(m.prefillTps).toBe(220.5);
    expect(m.decodeTps).toBe(36.13);
    expect(m.inputTokens).toBe(10);
    expect(m.prefillTokens).toBe(6);
    expect(m.completionTokens).toBe(512);
  });

  it('accepts documented field aliases', () => {
    const m = extractServerMetrics({
      time_to_first_token_ms: 40, prefill_tokens_per_second: 200,
      tokens_per_second: 30, input_tokens: 7, output_tokens: 100, prefilled_tokens: 3,
    });
    expect(m.ttftMs).toBe(40);
    expect(m.prefillTps).toBe(200);
    expect(m.decodeTps).toBe(30);
    expect(m.inputTokens).toBe(7);
    expect(m.prefillTokens).toBe(3);
    expect(m.completionTokens).toBe(100);
  });

  it('normalizes native llama.cpp timings and cached-token details', () => {
    const m = extractServerMetrics({
      prompt_tokens: 16,
      completion_tokens: 24,
      prompt_tokens_details: { cached_tokens: 10 },
      timings: {
        prompt_ms: 35.496,
        prompt_per_second: 450.755,
        predicted_per_second: 129.022,
      },
    });

    expect(m.ttftMs).toBe(35.496);
    expect(m.prefillTps).toBe(450.755);
    expect(m.decodeTps).toBe(129.022);
    expect(m.inputTokens).toBe(16);
    expect(m.prefillTokens).toBe(6);
    expect(m.completionTokens).toBe(24);
  });

  it('keeps prefill_tokens=0 (whole prompt served from KV cache)', () => {
    expect(extractServerMetrics({ prompt_tokens: 20, prefill_tokens: 0 }))
      .toEqual({ inputTokens: 20, prefillTokens: 0 });
  });

  it('omits non-positive speeds/counts (no bogus "0")', () => {
    expect(extractServerMetrics({ completion_tokens: 0, decode_tps: 0, prompt_tokens: 0 })).toBeNull();
    const m = extractServerMetrics({ completion_tokens: 0, ttft_ms: 40 });
    expect(m.ttftMs).toBe(40);
    expect(m.completionTokens).toBeUndefined();
  });

  it('includes only the fields the backend reported', () => {
    expect(extractServerMetrics({ decode_tps: 36.13 })).toEqual({ decodeTps: 36.13 });
  });

  it('surfaces input tokens on their own (standard prompt_tokens)', () => {
    // A stock OpenAI usage chunk carries prompt_tokens → shows "in N".
    expect(extractServerMetrics({ prompt_tokens: 10, total_tokens: 10 })).toEqual({ inputTokens: 10 });
  });

  it('never derives metrics from client timing (usage object is the only source)', () => {
    expect(extractServerMetrics(undefined)).toBeNull();
  });
});

describe('formatTtft', () => {
  it('formats sub-second values in milliseconds', () => {
    expect(formatTtft(82.4)).toBe('82 ms');
  });
  it('formats values >= 1s in seconds', () => {
    expect(formatTtft(1240)).toBe('1.24 s');
  });
  it('returns empty string for invalid input', () => {
    expect(formatTtft(null)).toBe('');
    expect(formatTtft(-5)).toBe('');
  });
});

describe('formatTps', () => {
  it('shows one decimal below 100', () => {
    expect(formatTps(45.62)).toBe('45.6 tok/s');
  });
  it('rounds to integer at or above 100', () => {
    expect(formatTps(220.7)).toBe('221 tok/s');
  });
  it('returns empty string for invalid input', () => {
    expect(formatTps(0)).toBe('');
    expect(formatTps(NaN)).toBe('');
  });
});

describe('streamCompletion – metrics interface', () => {
  it('requests usage via stream_options and surfaces server-reported metrics', async () => {
    const captured = {};
    const sseChunks = [
      'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":9,"completion_tokens":123,"total_tokens":132,"ttft_ms":74,"prefill_tps":210,"decode_tps":52.3}}\n\n',
      'data: [DONE]\n\n',
    ];
    let idx = 0;
    const reader = {
      read: vi.fn(async () =>
        idx >= sseChunks.length
          ? { done: true }
          : { done: false, value: new TextEncoder().encode(sseChunks[idx++]) }
      ),
    };
    vi.stubGlobal('fetch', vi.fn(async (url, opts) => {
      captured.body = opts?.body;
      return { ok: true, body: { getReader: () => reader } };
    }));

    let metrics = null;
    const chunks = [];
    for await (const chunk of streamCompletion('http://a.local', '', 'model', [], {
      onMetrics: (m) => { metrics = m; },
    })) {
      chunks.push(chunk);
    }

    expect(JSON.parse(captured.body).stream_options).toEqual({ include_usage: true });
    expect(chunks).toContain('Hi');
    expect(metrics).not.toBeNull();
    expect(metrics.ttftMs).toBe(74);
    expect(metrics.prefillTps).toBe(210);
    expect(metrics.decodeTps).toBe(52.3);
    expect(metrics.inputTokens).toBe(9);
    expect(metrics.completionTokens).toBe(123);
    vi.unstubAllGlobals();
  });

  it('captures llama.cpp top-level timings from the final SSE chunk', async () => {
    const sseChunks = [
      'data: {"choices":[{"delta":{"content":"上海"}}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":16,"completion_tokens":16,"total_tokens":32,"prompt_tokens_details":{"cached_tokens":0}},"timings":{"prompt_ms":35.496,"prompt_per_second":450.755,"predicted_per_second":129.022}}\n\n',
      'data: [DONE]\n\n',
    ];
    let idx = 0;
    const reader = {
      read: vi.fn(async () =>
        idx >= sseChunks.length
          ? { done: true }
          : { done: false, value: new TextEncoder().encode(sseChunks[idx++]) }
      ),
    };
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, body: { getReader: () => reader } })));

    let metrics = null;
    const chunks = [];
    for await (const chunk of streamCompletion('http://a.local', '', 'model', [], {
      onMetrics: (m) => { metrics = m; },
    })) {
      chunks.push(chunk);
    }

    expect(chunks).toContain('上海');
    expect(metrics).toEqual({
      ttftMs: 35.496,
      prefillTps: 450.755,
      decodeTps: 129.022,
      inputTokens: 16,
      prefillTokens: 16,
      completionTokens: 16,
    });
    vi.unstubAllGlobals();
  });

  it('emits only the fields the backend provides (no client estimate)', async () => {
    const sseChunks = [
      'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n',
      // Backend sends usage without ttft/decode/prefill and with completion_tokens=0,
      // but a real prompt_tokens — only input tokens should surface.
      'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":0,"total_tokens":10}}\n\n',
      'data: [DONE]\n\n',
    ];
    let idx = 0;
    const reader = {
      read: vi.fn(async () =>
        idx >= sseChunks.length
          ? { done: true }
          : { done: false, value: new TextEncoder().encode(sseChunks[idx++]) }
      ),
    };
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, body: { getReader: () => reader } })));

    let metrics = 'sentinel';
    const chunks = [];
    for await (const chunk of streamCompletion('http://a.local', '', 'model', [], {
      onMetrics: (m) => { metrics = m; },
    })) {
      chunks.push(chunk);
    }

    expect(chunks).toContain('你好');
    expect(metrics).toEqual({ inputTokens: 10 });
    vi.unstubAllGlobals();
  });
});

describe('DeepSeek routing across optional APIs', () => {
  it('uses the shared provider route for speech, streaming speech and images', async () => {
    const urls = [];
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      urls.push(url);
      return {
        ok: true, headers: new Headers({ 'Content-Type': 'audio/pcm;rate=48000' }),
        blob: async () => new Blob(['audio'], { type: 'audio/wav' }),
        body: { getReader: () => ({ read: async () => ({ done: true }), releaseLock() {} }) },
        json: async () => ({ data: [] }),
      };
    }));
    try {
      await generateSpeech('https://api.deepseek.com', '', 'voice', 'hello');
      for await (const _ of streamSpeech('https://api.deepseek.com', '', 'voice', 'hello')) {}
      await generateImage('https://api.deepseek.com', '', 'draw', 'hello');
      expect(urls).toEqual(['/lw-proxy/audio/speech', '/lw-proxy/audio/speech', '/lw-proxy/images/generations']);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('chat generation request whitelist', () => {
  it('omits defaults and prevents unknown options from overriding request routing', async () => {
    const bodies = [];
    vi.stubGlobal('fetch', vi.fn(async (_url, options) => {
      bodies.push(JSON.parse(options.body));
      return { ok: true, body: { getReader: () => ({ read: async () => ({ done: true }) }) } };
    }));
    try {
      for await (const _ of streamCompletion('http://fixture', '', 'real-model', [])) {}
      expect(bodies[0]).toEqual({
        model: 'real-model', messages: [], stream: true,
        stream_options: { include_usage: true },
        timings_per_token: true, // enables live per-token timings from llama.cpp
      });
      for await (const _ of streamCompletion('http://fixture', '', 'real-model', [], {
        temperature: 0, topP: 0, seed: 0, topK: 0, minP: 0, maxTokens: 10,
        enableThinking: false, stop: ['END'], repetitionPenalty: 1.1,
        presencePenalty: -1, frequencyPenalty: 2,
        model: 'wrong', messages: ['wrong'], stream: false, chat_template_kwargs: { injected: true },
      })) {}
      expect(bodies[1]).toEqual({ ...bodies[0], temperature: 0, top_p: 0, seed: 0,
        top_k: 0, min_p: 0, max_tokens: 10, stop: ['END'], repetition_penalty: 1.1,
        presence_penalty: -1, frequency_penalty: 2, chat_template_kwargs: { enable_thinking: false } });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not send chat generation fields to speech, image or transcription requests', async () => {
    const requests = [];
    const generation = { temperature: 1, enableThinking: false, topK: 20 };
    vi.stubGlobal('fetch', vi.fn(async (url, options) => {
      requests.push({ url, body: options.body });
      return { ok: true, json: async () => String(url).includes('transcriptions') ? { text: 'text' } : { data: [] },
        blob: async () => new Blob(['audio'], { type: 'audio/wav' }) };
    }));
    try {
      await transcribeAudio('http://fixture', '', 'asr', new File(['audio'], 'a.wav'), generation);
      await generateImage('http://fixture', '', 'image', 'prompt', generation);
      await generateSpeech('http://fixture', '', 'speech', 'prompt', generation);
      for (const request of requests) {
        if (request.body instanceof FormData) {
          expect(request.body.has('temperature')).toBe(false);
          expect(request.body.has('chat_template_kwargs')).toBe(false);
        } else {
          expect(JSON.parse(request.body)).not.toHaveProperty('temperature');
          expect(JSON.parse(request.body)).not.toHaveProperty('chat_template_kwargs');
        }
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('sends enable_thinking and reasoning_effort only when explicitly set', async () => {
    const bodies = [];
    vi.stubGlobal('fetch', vi.fn(async (_url, options) => {
      bodies.push(JSON.parse(options.body));
      return { ok: true, body: { getReader: () => ({ read: async () => ({ done: true }) }) } };
    }));
    try {
      for await (const _ of streamCompletion('http://fixture', '', 'm', [], { thinkingMode: 'on', reasoningEffort: 'low' })) {}
      for await (const _ of streamCompletion('http://fixture', '', 'm', [], { thinkingMode: 'auto', reasoningEffort: 'default' })) {}
      expect(bodies[0]).toMatchObject({ chat_template_kwargs: { enable_thinking: true }, reasoning_effort: 'low' });
      expect(bodies[1]).not.toHaveProperty('chat_template_kwargs');
      expect(bodies[1]).not.toHaveProperty('reasoning_effort');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

// ─── live progress ───────────────────────────────────────────────────────────

describe('streamCompletion – live progress', () => {
  it('requests per-token timings and reports server-side speed while streaming', async () => {
    const captured = {};
    const sseChunks = [
      'data: ' + JSON.stringify({
        choices: [{ delta: { content: '你' } }],
        timings: { prompt_ms: 40, prompt_per_second: 700, predicted_n: 1, predicted_ms: 0 },
      }) + '\n\n',
      'data: ' + JSON.stringify({
        choices: [{ delta: { content: '好' } }],
        timings: { prompt_ms: 40, prompt_per_second: 700, predicted_n: 2, predicted_ms: 10 },
      }) + '\n\n',
      'data: ' + JSON.stringify({
        choices: [],
        usage: { prompt_tokens: 20, completion_tokens: 2, total_tokens: 22 },
        timings: { prompt_ms: 40, prompt_per_second: 700, predicted_n: 2, predicted_ms: 10 },
      }) + '\n\n',
      'data: [DONE]\n\n',
    ];
    let idx = 0;
    const reader = {
      read: vi.fn(async () =>
        idx >= sseChunks.length
          ? { done: true }
          : { done: false, value: new TextEncoder().encode(sseChunks[idx++]) }
      ),
    };
    vi.stubGlobal('fetch', vi.fn(async (url, opts) => {
      captured.body = opts?.body;
      return { ok: true, body: { getReader: () => reader } };
    }));

    const updates = [];
    for await (const _chunk of streamCompletion('http://a.local', '', 'model', [], {
      onProgress: (p) => updates.push(p),
    })) {
      // drain
    }

    expect(JSON.parse(captured.body).timings_per_token).toBe(true);
    expect(updates.length).toBeGreaterThan(0);
    const last = updates[updates.length - 1];
    expect(last.source).toBe('server');
    expect(last.ttftMs).toBe(40);
    expect(last.decodeTps).toBeCloseTo(100, 5);
    expect(last.instantMs).toBeCloseTo(10, 5);
    expect(last.completionTokens).toBe(2);
    vi.unstubAllGlobals();
  });

  it('marks progress as client-measured when the backend sends no per-token timings', async () => {
    const sseChunks = [
      'data: {"choices":[{"delta":{"content":"hello"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":" world"}}]}\n\n',
      'data: [DONE]\n\n',
    ];
    let idx = 0;
    const reader = {
      read: vi.fn(async () =>
        idx >= sseChunks.length
          ? { done: true }
          : { done: false, value: new TextEncoder().encode(sseChunks[idx++]) }
      ),
    };
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, body: { getReader: () => reader } })));

    const updates = [];
    for await (const _chunk of streamCompletion('http://a.local', '', 'model', [], {
      onProgress: (p) => updates.push(p),
    })) {
      // drain
    }

    expect(updates.length).toBe(2);
    expect(updates[0].source).toBe('client');
    expect(updates[0].completionTokens).toBe(1);
    expect(updates[1].completionTokens).toBe(2);
    vi.unstubAllGlobals();
  });
});

// ─── multi-turn history formatting & repetition detection ────────────────────

describe('formatMessagesForApi – assistant reasoning & auto-stop cleanup', () => {
  it('splits leading <think> block into reasoning_content and content to preserve KV prefix cache', () => {
    const out = formatMessagesForApi([
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: '<think>step 1\nstep 2</think>\n\nFinal answer.' },
      { role: 'user', content: 'Next' },
    ]);
    expect(out[1]).toEqual({
      role: 'assistant',
      content: 'Final answer.',
      reasoning_content: 'step 1\nstep 2',
    });
  });

  it('drops empty <think></think> wrappers without adding empty reasoning_content', () => {
    const out = formatMessagesForApi([
      { role: 'assistant', content: '<think>  \n </think>\nPlain answer' },
    ]);
    expect(out[0]).toEqual({ role: 'assistant', content: 'Plain answer' });
  });

  it('handles aborted mid-thinking assistant responses without losing partial reasoning', () => {
    const out = formatMessagesForApi([
      { role: 'assistant', content: '<think>partial reasoning before pause' },
    ]);
    expect(out[0]).toEqual({
      role: 'assistant',
      content: '',
      reasoning_content: 'partial reasoning before pause',
    });
  });

  it('strips legacy UI-only auto-stop repetition notice before sending history back to the API', () => {
    const out = formatMessagesForApi([
      { role: 'assistant', content: `<think>thought</think>Partial text${LEGACY_AUTO_STOP_REPETITION_NOTICE}` },
      { role: 'assistant', content: `Plain partial${LEGACY_AUTO_STOP_REPETITION_NOTICE}` },
    ]);
    expect(out[0]).toEqual({ role: 'assistant', content: 'Partial text', reasoning_content: 'thought' });
    expect(out[1]).toEqual({ role: 'assistant', content: 'Plain partial' });
  });

  it('preserves literal <think> tags that appear inside normal assistant content', () => {
    const text = 'Use `<think>` tags like:\n```xml\n<think>example</think>\n```';
    const out = formatMessagesForApi([{ role: 'assistant', content: text }]);
    expect(out[0]).toEqual({ role: 'assistant', content: text });
  });
});

describe('API compatibility – non-streaming JSON, strict fallback, UTF-8 flush, and modalities', () => {
  it('handles non-streaming application/json responses even when res.body is non-null, preserving reasoning_content', async () => {
    const payload = {
      choices: [{ message: { reasoning_content: 'step by step', content: 'final answer' } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    };
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'application/json; charset=utf-8' : null) },
      body: { getReader: () => { throw new Error('should not use SSE reader for JSON'); } },
      json: async () => payload,
    })));
    try {
      const chunks = [];
      for await (const c of streamCompletion('http://nonstream.local', '', 'm', [])) chunks.push(c);
      expect(chunks.join('')).toBe('<think>step by step</think>final answer');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('supports delta.reasoning alias and flushes trailing UTF-8 multi-byte chunks cleanly', async () => {
    const line1 = `data: ${JSON.stringify({ choices: [{ delta: { reasoning: '思考' } }] })}\n\n`;
    const line2 = `data: ${JSON.stringify({ choices: [{ delta: { content: '中文' } }] })}`; // no trailing newline
    const bytes = new TextEncoder().encode(line1 + line2);
    // Split directly in the middle of the 3-byte UTF-8 character '中'
    const splitIdx = bytes.length - 7;
    const parts = [bytes.subarray(0, splitIdx), bytes.subarray(splitIdx)];
    let idx = 0;
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      body: {
        getReader: () => ({
          read: async () => (idx < parts.length ? { done: false, value: parts[idx++] } : { done: true }),
        }),
      },
    })));
    try {
      const chunks = [];
      for await (const c of streamCompletion('http://utf8.local', '', 'm', [])) chunks.push(c);
      expect(chunks.join('')).toBe('<think>思考</think>中文');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('automatically strips llama.cpp extension fields on strict OpenAI 400 and caches compatibility', async () => {
    clearEndpointCompatCache();
    const sentBodies = [];
    vi.stubGlobal('fetch', vi.fn(async (_url, opts) => {
      const body = JSON.parse(opts.body);
      sentBodies.push(body);
      if ('timings_per_token' in body || 'chat_template_kwargs' in body || body.messages.some(m => 'reasoning_content' in m)) {
        return {
          ok: false,
          status: 400,
          text: async () => JSON.stringify({ error: { message: 'Unknown parameter: timings_per_token' } }),
        };
      }
      const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })}\n\ndata: [DONE]\n\n`;
      let done = false;
      return {
        ok: true,
        body: {
          getReader: () => ({
            read: async () => (done ? { done: true } : (done = true, { done: false, value: new TextEncoder().encode(sse) })),
          }),
        },
      };
    }));
    try {
      const history = [{ role: 'assistant', content: 'prev', reasoning_content: 'hidden' }, { role: 'user', content: 'hi' }];
      const out1 = [];
      for await (const c of streamCompletion('https://strict.example.com', 'sk', 'gpt-4o', history, { thinkingMode: 'off' })) out1.push(c);
      expect(out1.join('')).toBe('ok');
      expect(sentBodies).toHaveLength(2);
      expect(sentBodies[1]).not.toHaveProperty('timings_per_token');
      expect(sentBodies[1]).not.toHaveProperty('chat_template_kwargs');
      expect(sentBodies[1].messages[0]).not.toHaveProperty('reasoning_content');

      // Second request should use cached strict mode on the first attempt (only 1 fetch call)
      const out2 = [];
      for await (const c of streamCompletion('https://strict.example.com', 'sk', 'gpt-4o', history, { thinkingMode: 'off' })) out2.push(c);
      expect(out2.join('')).toBe('ok');
      expect(sentBodies).toHaveLength(3);
    } finally {
      clearEndpointCompatCache();
      vi.unstubAllGlobals();
    }
  });

  it('adapts Qwen4 reasoning_effort medium to high automatically before sending', async () => {
    const bodies = [];
    vi.stubGlobal('fetch', vi.fn(async (_url, opts) => {
      bodies.push(JSON.parse(opts.body));
      return { ok: true, body: { getReader: () => ({ read: async () => ({ done: true }) }) } };
    }));
    try {
      const qwen4 = '/data/Qwen4-35B-A3B-AX8860-llama.cpp/Qwen4-35B-A3B-NVFP4.gguf';
      for await (const _ of streamCompletion('http://qwen4.local', '', qwen4, [], { reasoningEffort: 'medium' })) {}
      expect(bodies[0].reasoning_effort).toBe('high');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('extracts multimodal capabilities from llama-server /v1/models payloads', async () => {
    const sample = {
      models: [{ model: 'local-vl.gguf', capabilities: ['completion', 'multimodal'] }],
      data: [{
        id: '/data/Qwen4-35B-A3B-AX8860-llama.cpp/Qwen4-35B-A3B-NVFP4.gguf',
        architecture: { input_modalities: ['text', 'image', 'video'], output_modalities: ['text'] },
      }],
    };
    const caps = extractModelCapabilitiesFromList(sample);
    expect(caps['/data/Qwen4-35B-A3B-AX8860-llama.cpp/Qwen4-35B-A3B-NVFP4.gguf']).toEqual({ image: true });
    expect(caps['local-vl.gguf']).toEqual({ image: true });

    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => sample })));
    try {
      const res = await fetchModelsWithCapabilities('http://board.local', '');
      expect(res.models).toEqual(['/data/Qwen4-35B-A3B-AX8860-llama.cpp/Qwen4-35B-A3B-NVFP4.gguf']);
      expect(res.capabilities['/data/Qwen4-35B-A3B-AX8860-llama.cpp/Qwen4-35B-A3B-NVFP4.gguf'].image).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
