import { describe, it, expect, beforeEach, vi } from 'vitest';
import { normalizeBaseUrl, store } from '../src/store.js';

describe('store – default settings', () => {
  it('default apiKey is empty string', () => {
    expect(store.getSettings().apiKey).toBe('');
  });

  it('default baseUrl points to localhost:8000', () => {
    expect(store.getSettings().baseUrl).toBe('http://127.0.0.1:8000');
  });

  it('default theme is light', () => {
    expect(store.getSettings().theme).toBe('light');
  });

  it('default contextLimitTokens is 8192', () => {
    expect(store.getSettings().contextLimitTokens).toBe(8192);
  });

  it('default contextResetThresholdPercent is 85', () => {
    expect(store.getSettings().contextResetThresholdPercent).toBe(85);
  });

  it('default device metrics URL is empty', () => {
    expect(store.getSettings().deviceMetricsUrl).toBe('');
  });
});

describe('store – API base URL normalization', () => {
  it('accepts both server-root and OpenAI-style /v1 base URLs', () => {
    expect(normalizeBaseUrl('http://192.0.2.10:18080')).toBe('http://192.0.2.10:18080');
    expect(normalizeBaseUrl('http://192.0.2.10:18080/v1')).toBe('http://192.0.2.10:18080');
    expect(normalizeBaseUrl('http://192.0.2.10:18080/v1/')).toBe('http://192.0.2.10:18080');
  });
});

describe('store – launch parameters', () => {
  it('configures a launched endpoint and model from URL parameters', () => {
    const result = store.applyLaunchParameters(new URLSearchParams(
      '?api=http%3A%2F%2F192.0.2.10%3A18080%2Fv1&model=fixture-model'
    ));

    expect(result.baseUrl).toBe('http://192.0.2.10:18080');
    expect(result.modelId).toBe('fixture-model');
    expect(store.getActiveEndpoint().baseUrl).toBe('http://192.0.2.10:18080');
    expect(store.getAvailableModels('http://192.0.2.10:18080')).toEqual(['fixture-model']);
    expect(store.getCurrentModel('http://192.0.2.10:18080')).toBe('fixture-model');
  });

  it('ignores invalid launch endpoints', () => {
    expect(store.applyLaunchParameters(new URLSearchParams('?api=javascript%3Aalert(1)'))).toBeNull();
  });

  it('applies the runtime context window from the ctx parameter', () => {
    const result = store.applyLaunchParameters(new URLSearchParams(
      '?api=http%3A%2F%2F192.0.2.10%3A18080&model=fixture-model&ctx=32768'
    ));

    expect(result.contextTokens).toBe(32768);
    expect(store.getSettings().contextLimitTokens).toBe(32768);
  });
});

describe('store – saveSettings', () => {
  it('persists and retrieves settings', () => {
    store.saveSettings({ apiKey: 'sk-abc', baseUrl: 'http://example.com', theme: 'dark' });
    const s = store.getSettings();
    expect(s.apiKey).toBe('sk-abc');
    expect(s.baseUrl).toBe('http://example.com');
  });

  it('missing keys fall back to defaults', () => {
    store.saveSettings({ apiKey: 'sk-test' }); // no baseUrl
    expect(store.getSettings().baseUrl).toBe('http://127.0.0.1:8000');
  });

  it('invalid context settings are normalized back to safe defaults', () => {
    store.saveSettings({ contextLimitTokens: null, contextResetThresholdPercent: 999 });
    const settings = store.getSettings();
    expect(settings.contextLimitTokens).toBe(8192);
    expect(settings.contextResetThresholdPercent).toBe(95);
  });

  it('normalizes optional device metrics URLs and rejects non-HTTP values', () => {
    store.saveSettings({ deviceMetricsUrl: 'http://192.0.2.20:8888/api/all/' });
    expect(store.getSettings().deviceMetricsUrl).toBe('http://192.0.2.20:8888/api/all');

    store.saveSettings({ deviceMetricsUrl: 'javascript:alert(1)' });
    expect(store.getSettings().deviceMetricsUrl).toBe('');
  });
});

describe('store – conversations', () => {
  it('starts with empty conversation list', () => {
    expect(store.getConversations()).toEqual([]);
  });

  it('createConversation uses provided model', () => {
    const conv = store.createConversation('my-model');
    expect(conv.model).toBe('my-model');
  });

  it('createConversation defaults to empty string model (not hardcoded gpt-4o)', () => {
    const conv = store.createConversation();
    expect(conv.model).toBe('');
  });

  it('createConversation prepends to list', () => {
    store.createConversation('a');
    store.createConversation('b');
    const convs = store.getConversations();
    expect(convs[0].model).toBe('b'); // most recent first
  });

  it('deleteConversation removes correct conversation', () => {
    const c1 = store.createConversation('m1');
    const c2 = store.createConversation('m2');
    store.deleteConversation(c1.id);
    const ids = store.getConversations().map(c => c.id);
    expect(ids).not.toContain(c1.id);
    expect(ids).toContain(c2.id);
  });

  it('addMessage appends to conversation', () => {
    const conv = store.createConversation('m');
    store.addMessage(conv.id, { role: 'user', content: 'hello', timestamp: new Date().toISOString() });
    const updated = store.getCurrentConversation() ?? store.getConversations().find(c => c.id === conv.id);
    expect(updated.messages).toHaveLength(1);
    expect(updated.messages[0].content).toBe('hello');
  });

  it('updateConversationTitle updates correctly', () => {
    const conv = store.createConversation('m');
    store.updateConversationTitle(conv.id, 'My Title');
    const updated = store.getConversations().find(c => c.id === conv.id);
    expect(updated.title).toBe('My Title');
  });
});

describe('store – clearMessages', () => {
  it('clears all messages from a conversation', () => {
    const conv = store.createConversation('m');
    store.addMessage(conv.id, { role: 'user', content: 'hello', timestamp: 't1' });
    store.addMessage(conv.id, { role: 'assistant', content: 'hi', timestamp: 't2' });
    store.clearMessages(conv.id);
    const updated = store.getConversations().find(c => c.id === conv.id);
    expect(updated.messages).toHaveLength(0);
  });

  it('preserves conversation metadata (title, model) after clearMessages', () => {
    const conv = store.createConversation('my-model');
    store.updateConversationTitle(conv.id, 'My Chat');
    store.addMessage(conv.id, { role: 'user', content: 'msg', timestamp: 't1' });
    store.clearMessages(conv.id);
    const updated = store.getConversations().find(c => c.id === conv.id);
    expect(updated.title).toBe('My Chat');
    expect(updated.model).toBe('my-model');
    expect(updated.messages).toHaveLength(0);
  });

  it('does nothing for non-existent conversation id', () => {
    expect(() => store.clearMessages('no-such-id')).not.toThrow();
  });
});

describe('store – model capabilities', () => {
  it('starts empty', () => {
    expect(store.getModelCapabilities()).toEqual({});
  });

  it('saves and retrieves capabilities', () => {
    store.saveModelCapabilities({ 'my-model': { text: true, image: true, audio: false } });
    expect(store.getModelCapabilities()['my-model'].image).toBe(true);
  });

  it('scopes available models by baseUrl', () => {
    store.saveAvailableModels('http://a.local', ['model-a', 'model-b']);
    store.saveAvailableModels('http://b.local', ['model-c']);
    expect(store.getAvailableModels('http://a.local')).toEqual(['model-a', 'model-b']);
    expect(store.getAvailableModels('http://b.local')).toEqual(['model-c']);
  });

  it('scopes current model selection by baseUrl', () => {
    store.setCurrentModel('http://a.local', 'model-a');
    store.setCurrentModel('http://b.local', 'model-b');
    expect(store.getCurrentModel('http://a.local')).toBe('model-a');
    expect(store.getCurrentModel('http://b.local')).toBe('model-b');
  });

  it('scopes capability overrides by baseUrl', () => {
    store.saveModelCapabilities('http://a.local', { 'model-a': { text: true, image: true, audio: false } });
    store.saveModelCapabilities('http://b.local', { 'model-a': { text: true, image: false, audio: false } });
    expect(store.getModelCapabilities('http://a.local')['model-a'].image).toBe(true);
    expect(store.getModelCapabilities('http://b.local')['model-a'].image).toBe(false);
  });

  it('getModelCapabilities() with no args uses active endpoint baseUrl', () => {
    store.saveEndpoints([
      { id: 'ep1', name: 'A', baseUrl: 'http://a.local', apiKey: '' },
      { id: 'ep2', name: 'B', baseUrl: 'http://b.local', apiKey: '' },
    ]);
    store.saveModelCapabilities('http://a.local', { 'model-a': { text: true, image: true, audio: false, imageGen: false } });
    store.saveModelCapabilities('http://b.local', { 'model-b': { text: true, image: false, audio: true, imageGen: false } });

    store.setActiveEndpointId('ep1');
    expect(store.getModelCapabilities()['model-a']?.image).toBe(true);
    expect(store.getModelCapabilities()['model-b']).toBeUndefined();

    store.setActiveEndpointId('ep2');
    expect(store.getModelCapabilities()['model-b']?.audio).toBe(true);
    expect(store.getModelCapabilities()['model-a']).toBeUndefined();
  });
});

describe('store – updateMessage', () => {
  it('merges updates into the target message by timestamp', () => {
    const conv = store.createConversation('m');
    store.addMessage(conv.id, { role: 'assistant', content: 'old', timestamp: 't1', generatedSeed: 111 });
    store.updateMessage(conv.id, 't1', { generatedSeed: 999, generatedImages: ['http://img/a.png'] });
    const updated = store.getConversations().find(c => c.id === conv.id);
    expect(updated.messages[0].generatedSeed).toBe(999);
    expect(updated.messages[0].generatedImages).toEqual(['http://img/a.png']);
    expect(updated.messages[0].content).toBe('old'); // untouched fields preserved
  });

  it('does nothing when conversation id does not exist', () => {
    expect(() => store.updateMessage('no-such-id', 't1', { content: 'x' })).not.toThrow();
  });

  it('does nothing when no message matches the timestamp', () => {
    const conv = store.createConversation('m');
    store.addMessage(conv.id, { role: 'user', content: 'hi', timestamp: 'ts-real' });
    expect(() => store.updateMessage(conv.id, 'ts-ghost', { content: 'x' })).not.toThrow();
    const msgs = store.getConversations().find(c => c.id === conv.id).messages;
    expect(msgs[0].content).toBe('hi'); // unchanged
  });
});

describe('store – endpoints', () => {
  it('getEndpoints() auto-migrates from legacy settings when no endpoints saved', () => {
    store.saveSettings({ baseUrl: 'http://example.com', apiKey: 'sk-test' });
    const eps = store.getEndpoints();
    expect(eps).toHaveLength(1);
    expect(eps[0].baseUrl).toBe('http://example.com');
    expect(eps[0].apiKey).toBe('sk-test');
    expect(typeof eps[0].id).toBe('string');
    expect(typeof eps[0].name).toBe('string');
  });

  it('saveEndpoints persists; getEndpoints returns saved endpoints', () => {
    const endpoints = [
      { id: 'ep1', name: 'Local', baseUrl: 'http://127.0.0.1:8000', apiKey: '' },
      { id: 'ep2', name: 'OpenAI', baseUrl: 'https://api.openai.com', apiKey: 'sk-abc' },
    ];
    store.saveEndpoints(endpoints);
    expect(store.getEndpoints()).toEqual(endpoints);
  });

  it('getEndpoints() always returns at least one endpoint', () => {
    const eps = store.getEndpoints();
    expect(eps.length).toBeGreaterThan(0);
    expect(eps[0].baseUrl).toBeTruthy();
  });

  it('getActiveEndpointId defaults to first endpoint id when not set', () => {
    store.saveEndpoints([
      { id: 'ep1', name: 'A', baseUrl: 'http://a', apiKey: '' },
      { id: 'ep2', name: 'B', baseUrl: 'http://b', apiKey: '' },
    ]);
    expect(store.getActiveEndpointId()).toBe('ep1');
  });

  it('setActiveEndpointId/getActiveEndpointId round-trip', () => {
    store.saveEndpoints([
      { id: 'ep1', name: 'A', baseUrl: 'http://a', apiKey: '' },
      { id: 'ep2', name: 'B', baseUrl: 'http://b', apiKey: '' },
    ]);
    store.setActiveEndpointId('ep2');
    expect(store.getActiveEndpointId()).toBe('ep2');
  });

  it('getActiveEndpoint returns correct endpoint object', () => {
    const ep2 = { id: 'ep2', name: 'OpenAI', baseUrl: 'https://api.openai.com', apiKey: 'sk-x' };
    store.saveEndpoints([
      { id: 'ep1', name: 'Local', baseUrl: 'http://l', apiKey: '' },
      ep2,
    ]);
    store.setActiveEndpointId('ep2');
    expect(store.getActiveEndpoint()).toEqual(ep2);
  });

  it('getActiveEndpoint falls back to first endpoint if active id not found', () => {
    const ep1 = { id: 'ep1', name: 'Only', baseUrl: 'http://o', apiKey: '' };
    store.saveEndpoints([ep1]);
    store.setActiveEndpointId('nonexistent-id');
    expect(store.getActiveEndpoint()).toEqual(ep1);
  });

  it('saveEndpoints normalizes trailing slashes in baseUrls', () => {
    store.saveEndpoints([{ id: 'ep1', name: 'A', baseUrl: 'http://a.local/', apiKey: '' }]);
    expect(store.getEndpoints()[0].baseUrl).toBe('http://a.local');
  });
});

describe('context preset compatibility', () => {
  it.each([
    [4096, 4096],
    [5000, 4096],
    [65536, 65536],
    [200000, 262144],
  ])('normalizes legacy context limit %i to preset %i', (limit, expected) => {
    localStorage.setItem('lw_settings', JSON.stringify({ contextLimitTokens: limit }));
    expect(store.getSettings().contextLimitTokens).toBe(expected);
    store.saveSettings(store.getSettings());
    expect(store.getSettings().contextLimitTokens).toBe(expected);
  });

  it.each([null, '', 'invalid', -1])('falls back to 8192 for invalid context limit %s', (limit) => {
    localStorage.setItem('lw_settings', JSON.stringify({ contextLimitTokens: limit }));
    expect(store.getSettings().contextLimitTokens).toBe(8192);
  });
});

describe('model generation profiles', () => {
  it('retains legacy global defaults until a model profile is enabled', () => {
    store.saveSettings({ temperature: 0, topP: 0, maxTokens: 200, systemPrompt: 'Global instruction' });
    expect(store.getModelGenerationConfig('http://a.local', 'a')).toEqual({ enabled: false, parameters: {}, exists: false });
    expect(store.getGenerationParameters('http://a.local', 'a')).toEqual({ temperature: 0, topP: 0, maxTokens: 200 });
    store.saveModelGenerationConfig('http://a.local', 'a', { enabled: true, parameters: {} });
    expect(store.getGenerationParameters('http://a.local', 'a')).toEqual({});
    expect(store.getSettings().systemPrompt).toBe('Global instruction');
  });

  it('isolates normalized endpoint/model pairs and preserves disabled custom values', () => {
    store.saveSettings({ temperature: 0.8 });
    store.saveModelGenerationConfig(' http://a.local/// ', 'model', { enabled: true, parameters: { temperature: 0, enableThinking: false, seed: 0 } });
    store.saveModelGenerationConfig('http://b.local', 'model', { enabled: true, parameters: { topK: 20 } });
    expect(store.getGenerationParameters('http://a.local', 'model')).toEqual({ temperature: 0, seed: 0, enableThinking: false });
    expect(store.getGenerationParameters('http://b.local', 'model')).toEqual({ topK: 20 });
    expect(store.getGenerationParameters('http://a.local', 'other')).toEqual({ temperature: 0.8 });
    store.saveModelGenerationConfig('http://a.local', 'model', { enabled: false });
    expect(store.getGenerationParameters('http://a.local', 'model')).toEqual({ temperature: 0.8 });
    expect(store.getModelGenerationConfig('http://a.local', 'model').parameters.enableThinking).toBe(false);
    store.saveModelGenerationConfig('http://a.local', 'model', { enabled: true });
    expect(store.getGenerationParameters('http://a.local', 'model').enableThinking).toBe(false);
  });
});

describe('thinking settings', () => {
  it('defaults to thinking off', () => {
    expect(store.getThinkingParameters()).toEqual({ thinkingMode: 'off', reasoningEffort: 'default' });
  });

  it('normalizes invalid persisted values', () => {
    store.saveSettings({ thinkingMode: 'on', reasoningEffort: 'low' });
    expect(store.getThinkingParameters()).toEqual({ thinkingMode: 'on', reasoningEffort: 'low' });
    store.saveSettings({ thinkingMode: 'loud', reasoningEffort: 'huge' });
    expect(store.getThinkingParameters()).toEqual({ thinkingMode: 'off', reasoningEffort: 'default' });
  });

  it('saves mode and effort independently of other settings', () => {
    store.saveSettings({ temperature: 0.3, systemPrompt: 'keep me' });
    expect(store.setThinkingMode('off')).toBe('off');
    expect(store.setReasoningEffort('xhigh')).toBe('xhigh');
    expect(store.getThinkingParameters()).toEqual({ thinkingMode: 'off', reasoningEffort: 'xhigh' });
    expect(store.getSettings()).toMatchObject({ temperature: 0.3, systemPrompt: 'keep me' });
    expect(store.setThinkingMode('bogus')).toBe('off');
    expect(store.setReasoningEffort('bogus')).toBe('default');
    expect(store.getThinkingParameters()).toEqual({ thinkingMode: 'off', reasoningEffort: 'default' });
  });
});

describe('status strip settings', () => {
  it('defaults to visible and expanded', () => {
    expect(store.getSettings().showStatusStrip).toBe(true);
    expect(store.getSettings().statusStripCollapsed).toBe(false);
  });

  it('persists the visibility and collapse choices', () => {
    store.saveSettings({ showStatusStrip: false, statusStripCollapsed: true });
    expect(store.getSettings().showStatusStrip).toBe(false);
    expect(store.getSettings().statusStripCollapsed).toBe(true);
  });
});

describe('launch parameters', () => {
  it('applies the metrics URL and context from the launch params', () => {
    window.history.replaceState({}, '', '/?api=http://192.0.2.10:18080&metrics=http://192.0.2.10:8080/api/stats&ctx=32768');
    const result = store.applyLaunchParameters();
    expect(result.baseUrl).toBe('http://192.0.2.10:18080');
    expect(store.getSettings().deviceMetricsUrl).toBe('http://192.0.2.10:8080/api/stats');
    expect(store.getSettings().contextLimitTokens).toBe(32768);
    window.history.replaceState({}, '', '/');
  });

  it('ignores a non-http metrics param', () => {
    window.history.replaceState({}, '', '/?api=http://192.0.2.10:18080&metrics=javascript:alert(1)');
    store.applyLaunchParameters();
    expect(store.getSettings().deviceMetricsUrl).toBe('');
    window.history.replaceState({}, '', '/');
  });
});

describe('reasoning effort capability detection', () => {
  it('reads supports_reasoning_effort from /props and caches the result', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ chat_template_caps: { supports_reasoning_effort: false } }),
    })));
    await expect(store.detectReasoningEffortSupport('http://effort-a.local')).resolves.toBe(false);
    await expect(store.detectReasoningEffortSupport('http://effort-a.local')).resolves.toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);

    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ chat_template_caps: { supports_reasoning_effort: true } }),
    })));
    await expect(store.detectReasoningEffortSupport('http://effort-b.local')).resolves.toBe(true);

    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })));
    await expect(store.detectReasoningEffortSupport('http://effort-c.local')).resolves.toBe(null);
    vi.unstubAllGlobals();
  });
});

describe('runtime context detection', () => {
  it('reads n_ctx from /props and normalizes it', async () => {
    globalThis.fetch = (url, options) => {
      globalThis.fetch.lastCall = { url, options };
      return Promise.resolve({
        ok: true,
        json: async () => ({ default_generation_settings: { n_ctx: 32768 } }),
      });
    };

    await expect(store.detectServerContext('http://192.0.2.10:18080')).resolves.toBe(32768);
    expect(globalThis.fetch.lastCall.url).toBe('http://192.0.2.10:18080/props');
  });

  it('returns null when /props is unavailable', async () => {
    globalThis.fetch = () => Promise.reject(new Error('network'));
    await expect(store.detectServerContext('http://192.0.2.10:18080')).resolves.toBeNull();
  });

  it('applies a detected context while auto mode is on', () => {
    store.saveSettings({ contextLimitTokens: 8192, contextLimitAuto: true });
    expect(store.applyDetectedContext(32768)).toBe(true);
    expect(store.getSettings().contextLimitTokens).toBe(32768);
  });

  it('keeps a manually pinned context', () => {
    store.saveSettings({ contextLimitTokens: 16384, contextLimitAuto: false });
    expect(store.applyDetectedContext(32768)).toBe(false);
    expect(store.getSettings().contextLimitTokens).toBe(16384);
  });
});
