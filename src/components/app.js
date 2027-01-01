import { store } from '../store.js';
import {
  streamCompletion,
  formatMessagesForApi,
  fetchModelsWithCapabilities,
  transcribeAudio,
  generateImage,
  generateSpeech,
  streamSpeech,
} from '../api.js';
import { estimateThreadTokens, resolveContextConfig } from '../context.js';
import { formatDocumentForModel } from '../documents.js';
import { PcmStreamPlayer, pcmBytesToWavBlob } from '../audio.js';
import { Sidebar } from './sidebar.js';
import { Chat } from './chat.js';
import { InputBar } from './input-bar.js';
import { ModelPicker } from './model-picker.js';
import { SettingsModal } from './settings-modal.js';
import { HealthPanel } from './health-panel.js';
import { StatusStrip } from './status-strip.js';
import { ConcurrentBench } from './concurrent-bench.js';
import { icon } from '../icons.js';

const MAX_TTS_URLS = 50;

export class App {
  constructor(rootEl) {
    this.root = rootEl;
    this.sidebar = new Sidebar();
    this.chat = new Chat();
    this.inputBar = new InputBar();
    this.modelPicker = new ModelPicker();
    this.settingsModal = new SettingsModal();
    this.healthPanel = new HealthPanel();
    this._mode = this._resolveInitialMode();
    this.concurrentBench = new ConcurrentBench({
      getModel: () => this.modelPicker.getModel(),
      getApiConfig: () => this._getApiConfig(),
      onRefreshModels: async () => {
        const cfg = this._getApiConfig();
        if (!cfg.baseUrl) return;
        try {
          const { models, capabilities } = await fetchModelsWithCapabilities(cfg.baseUrl, cfg.apiKey);
          store.saveAvailableModels(cfg.baseUrl, models);
          if (capabilities && Object.keys(capabilities).length) {
            store.saveDetectedModelCapabilities(cfg.baseUrl, capabilities);
          }
          this.modelPicker.setModels(models);
        } catch {}
        await this._detectRuntimeContext();
      },
    });
    this._chatWrapper = null;
    this._inputBarEl = null;
    this._concurrentWrapper = null;
    this._sidebarOpen = false;
    this._abortController = null;
    this._activeRequestConvId = null;
    // The model that owns the API context represented by the ctx badge. Switching
    // models/endpoints starts a fresh server-side context.
    this._activeContextModel = '';
    // In-memory message cache keyed by convId.  Persists for the page session so
    // that media (video/image dataUrls) remains visible even after an auto-reset
    // clears localStorage, or when localStorage quota prevents persistence.
    this._sessionMessages = new Map();
    this._ttsUrls = new Set();
    this._convTtsUrls = new Map();
  }

  init() {
    this._render();
    this._initTheme();
    this._syncSidebarLayout();
    this._bindEvents();
    this._loadCurrentConversation();
    this.settingsModal.render(); // pre-render (portal pattern)
    this._updateContextInfo();
    this._detectRuntimeContext();
    if (this._mode === 'concurrent') {
      this.concurrentBench.onActivate();
    } else {
      this.inputBar.focus();
    }
  }

  _resolveInitialMode() {
    try {
      const fromUrl = String(new URLSearchParams(window.location.search).get('mode') || '').trim().toLowerCase();
      if (fromUrl === 'concurrent' || fromUrl === 'chat') return fromUrl;
    } catch {}
    const launch = store.getConcurrentLaunchConfig();
    return launch.mode === 'concurrent' ? 'concurrent' : 'chat';
  }

  getMode() {
    return this._mode;
  }

  setMode(mode) {
    const next = mode === 'concurrent' ? 'concurrent' : 'chat';
    if (next === this._mode) return;

    if (this._mode === 'chat') {
      this._abortActiveRequest();
    } else if (this._mode === 'concurrent') {
      this.concurrentBench.stop();
    }

    this._mode = next;
    this._applyModeLayout({ activate: next === 'concurrent' });
    if (next === 'chat') {
      this.inputBar.focus();
    }
  }

  _applyModeLayout({ activate = false } = {}) {
    const isConcurrent = this._mode === 'concurrent';
    const chatBtn = this.root?.querySelector('#mode-btn-chat');
    const concBtn = this.root?.querySelector('#mode-btn-concurrent');

    const applyTabStyle = (btn, active) => {
      if (!btn) return;
      btn.setAttribute('aria-selected', String(active));
      btn.classList.toggle('bg-[var(--c-card)]', active);
      btn.classList.toggle('text-[var(--c-tx)]', active);
      btn.classList.toggle('shadow-sm', active);
      btn.classList.toggle('text-[var(--c-tx3)]', !active);
      btn.classList.toggle('hover:text-[var(--c-tx2)]', !active);
    };
    applyTabStyle(chatBtn, !isConcurrent);
    applyTabStyle(concBtn, isConcurrent);

    const sidebar = this.root?.querySelector('#sidebar');
    const mobileMenuBtn = this.root?.querySelector('#mobile-menu-btn');

    if (isConcurrent) {
      sidebar?.classList.add('hidden');
      mobileMenuBtn?.classList.add('hidden');
      this._mobileOverlay?.classList.add('hidden');
      this._chatWrapper?.classList.add('hidden');
      this._inputBarEl?.classList.add('hidden');
      if (this._concurrentWrapper) {
        this._concurrentWrapper.classList.remove('hidden');
        this._concurrentWrapper.classList.add('flex', 'flex-col');
      }
      if (activate) {
        this.concurrentBench.onActivate();
      }
    } else {
      sidebar?.classList.remove('hidden');
      mobileMenuBtn?.classList.remove('hidden');
      this._chatWrapper?.classList.remove('hidden');
      this._inputBarEl?.classList.remove('hidden');
      if (this._concurrentWrapper) {
        this._concurrentWrapper.classList.add('hidden');
        this._concurrentWrapper.classList.remove('flex', 'flex-col');
      }
      this._syncSidebarLayout();
    }
  }

  /**
   * Sync the client-side context budget with the runtime's real -c.
   * Without this the UI keeps the 8K default and auto-resets long chats even
   * when the model was started with a much larger window.
   */
  async _detectRuntimeContext() {
    const endpoint = store.getActiveEndpoint();
    if (!endpoint) return;
    const nCtx = await store.detectServerContext(endpoint.baseUrl);
    if (store.applyDetectedContext(nCtx)) this._updateContextInfo();
  }

  // --- Session message cache helpers ---

  _pushSessionMsg(convId, msg) {
    if (!this._sessionMessages.has(convId)) {
      const conv = store.getConversations().find(item => item.id === convId);
      const messages = [...(conv?.messages || [])];
      const last = messages.at(-1);
      // A quota failure may leave storage unchanged. Remove only this exact append.
      const contentKey = content => Array.isArray(content)
        ? content.filter(part => part.type === 'text').map(part => part.text || '').join('\n') : content;
      if (last?.timestamp && last.timestamp === msg.timestamp && last.role === msg.role
        && contentKey(last.content) === contentKey(msg.content)) messages.pop();
      this._sessionMessages.set(convId, messages);
    }
    this._sessionMessages.get(convId).push(msg);
  }

  /**
   * Fetches an HTTP image URL and returns a base64 data URL so the image
   * is self-contained in the browser and doesn't require the backend to
   * remain running. Falls back to the original URL on any error.
   */
  async _fetchImageAsDataUrl(url) {
    if (!url || !url.startsWith('http')) return url;
    try {
      const res = await fetch(url);
      if (!res.ok) return url;
      const blob = await res.blob();
      return await new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => resolve(url);
        reader.readAsDataURL(blob);
      });
    } catch {
      return url;
    }
  }

  _createObjectUrl(blob, convId = null) {
    try {
      const url = URL.createObjectURL(blob);
      if (url) {
        this._ttsUrls.add(url);
        if (convId) {
          let convUrls = this._convTtsUrls.get(convId);
          if (!convUrls) {
            convUrls = new Set();
            this._convTtsUrls.set(convId, convUrls);
          }
          convUrls.add(url);
        }
        while (this._ttsUrls.size > MAX_TTS_URLS) {
          const oldest = this._ttsUrls.values().next().value;
          this._revokeObjectUrl(oldest);
        }
      }
      return url;
    } catch {
      return '';
    }
  }

  _revokeObjectUrl(url) {
    if (!url) return;
    this._ttsUrls.delete(url);
    for (const set of this._convTtsUrls.values()) set.delete(url);
    try {
      if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url);
    } catch {}
  }

  _revokeConvTtsUrls(convId) {
    const convUrls = this._convTtsUrls.get(convId);
    if (!convUrls) return;
    for (const url of [...convUrls]) this._revokeObjectUrl(url);
    this._convTtsUrls.delete(convId);
  }

  _revokeAllTtsUrls() {
    for (const url of [...this._ttsUrls]) {
      try {
        if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url);
      } catch {}
    }
    this._ttsUrls.clear();
    this._convTtsUrls.clear();
  }

  _abortActiveRequest() {
    const controller = this._abortController;
    this._abortController = null;
    this._activeRequestConvId = null;
    if (controller) {
      controller.abort();
      this.inputBar.setSending(false);
    }
  }

  _clearSessionMsgs(convId) {
    this._sessionMessages.delete(convId);
    this._revokeConvTtsUrls(convId);
  }

  // Returns a conv-like object backed by in-memory messages when available,
  // so that media dataUrls survive auto-resets and localStorage quota failures.
  _sessionConvFor(conv) {
    if (!conv) return conv;
    const mem = this._sessionMessages.get(conv.id);
    return mem?.length ? { ...conv, messages: mem } : conv;
  }

  _render() {
    this.root.className = 'flex h-screen overflow-hidden bg-[var(--c-bg)]';

    // Sidebar
    const sidebarEl = this.sidebar.render();
    this.root.appendChild(sidebarEl);

    // Mobile overlay
    this._mobileOverlay = document.createElement('div');
    this._mobileOverlay.className = 'fixed inset-0 bg-black/50 z-20 hidden md:hidden';
    this._mobileOverlay.addEventListener('click', () => this._closeMobileSidebar());
    document.body.appendChild(this._mobileOverlay);

    // Main content
    const main = document.createElement('div');
    main.className = 'flex flex-col flex-1 min-w-0 h-full';
    main.id = 'main-content';

    // Header
    const header = document.createElement('header');
    header.className = 'flex items-center justify-between px-4 py-2.5 border-b border-[var(--c-top-bd)] bg-[var(--c-top)] flex-shrink-0 gap-3';
    header.innerHTML = `
      <div class="flex items-center gap-3 min-w-0">
        <button id="mobile-menu-btn" class="md:hidden p-1.5 rounded text-[var(--c-tx3)] hover:text-[var(--c-tx)] transition-colors" aria-label="Toggle sidebar">
          ${icon('menu')}
        </button>
        <div id="model-picker-mount"></div>
        <div id="mode-switch" class="inline-flex items-center p-0.5 rounded-xl bg-[var(--c-top-el)] border border-[var(--c-top-bd)] shrink-0" role="tablist" aria-label="工作模式">
          <button type="button" id="mode-btn-chat" data-mode="chat" role="tab" aria-selected="true"
            class="px-2.5 py-1 rounded-lg text-[12px] font-medium transition-all flex items-center gap-1.5 whitespace-nowrap">
            ${icon('messageSquare', 'w-3.5 h-3.5')}
            <span>单人对话</span>
          </button>
          <button type="button" id="mode-btn-concurrent" data-mode="concurrent" role="tab" aria-selected="false"
            class="px-2.5 py-1 rounded-lg text-[12px] font-medium transition-all flex items-center gap-1.5 whitespace-nowrap">
            ${icon('layers', 'w-3.5 h-3.5')}
            <span>多用户并发</span>
          </button>
        </div>
      </div>
      <div class="flex items-center gap-2">
        <div id="health-panel-mount"></div>
        <button id="theme-toggle-btn" class="p-1.5 rounded-lg text-[var(--c-tx3)] hover:text-[var(--c-tx2)] hover:bg-[var(--c-top-el)] border border-transparent hover:border-[var(--c-top-bd)] transition-all" aria-label="Toggle theme">
          ${icon('sun')}
        </button>
        <button id="settings-btn" class="p-1.5 rounded-lg text-[var(--c-tx3)] hover:text-[var(--c-tx2)] hover:bg-[var(--c-top-el)] border border-transparent hover:border-[var(--c-top-bd)] transition-all" aria-label="Settings">
          ${icon('settings')}
        </button>
      </div>
    `;

    // Mount model picker
    header.querySelector('#model-picker-mount').appendChild(this.modelPicker.render());
    header.querySelector('#health-panel-mount').appendChild(this.healthPanel.render());
    main.appendChild(header);

    // Persistent device/model status strip (hidden via Settings if not wanted).
    this.statusStrip = new StatusStrip();
    main.appendChild(this.statusStrip.render());

    // Chat area
    const chatWrapper = document.createElement('div');
    chatWrapper.id = 'chat-pane-wrapper';
    chatWrapper.className = 'flex-1 min-h-0 overflow-hidden';
    chatWrapper.appendChild(this.chat.render());
    this._chatWrapper = chatWrapper;
    main.appendChild(chatWrapper);

    // Input bar
    this._inputBarEl = this.inputBar.render();
    main.appendChild(this._inputBarEl);

    // Multi-user concurrency benchmark area (full-width when active)
    const concurrentWrapper = document.createElement('div');
    concurrentWrapper.id = 'concurrent-bench-mount';
    concurrentWrapper.className = 'flex-1 min-h-0 overflow-hidden hidden';
    concurrentWrapper.appendChild(this.concurrentBench.render());
    this._concurrentWrapper = concurrentWrapper;
    main.appendChild(concurrentWrapper);

    this.root.appendChild(main);
    this._applyModeLayout({ activate: false });
  }

  _bindEvents() {
    // Mode switch (Single Chat <-> Multi-User Concurrency Benchmark)
    this.root.querySelector('#mode-btn-chat')?.addEventListener('click', () => {
      this.setMode('chat');
    });
    this.root.querySelector('#mode-btn-concurrent')?.addEventListener('click', () => {
      this.setMode('concurrent');
    });

    // Settings button
    this.root.querySelector('#settings-btn').addEventListener('click', () => {
      this.settingsModal.toggle();
    });

    // Theme toggle
    this.root.querySelector('#theme-toggle-btn')?.addEventListener('click', () => {
      this._toggleTheme();
    });

    // Mobile menu
    this.root.querySelector('#mobile-menu-btn')?.addEventListener('click', () => {
      this._toggleMobileSidebar();
    });

    window.addEventListener('resize', () => {
      this._syncSidebarLayout();
    });

    window.addEventListener('beforeunload', () => {
      this.concurrentBench.stop();
      this._revokeAllTtsUrls();
    });

    // New chat
    document.addEventListener('sidebar:newchat', () => this._newChat());

    // Select conversation
    document.addEventListener('sidebar:select', (e) => {
      this._selectConversation(e.detail.convId);
    });

    // Delete conversation
    document.addEventListener('sidebar:deleted', (e) => {
      const deletedId = e.detail?.convId;
      if (deletedId) this._clearSessionMsgs(deletedId);
      const currentId = store.getCurrentConversationId();
      if (!deletedId || deletedId === this._activeRequestConvId || !currentId) {
        this._abortActiveRequest();
      }
      if (currentId) {
        this._selectConversation(currentId);
      } else {
        this.chat.clear();
        this.inputBar.setInputHistory(null);
        this.sidebar.update();
      }
    });

    // Export / import conversation
    document.addEventListener('sidebar:export', () => this._exportConversation());
    document.addEventListener('sidebar:import', (e) => this._importConversation(e.detail.file));

    // Send message
    document.addEventListener('inputbar:send', (e) => {
      this._handleSend(
        e.detail.text,
        e.detail.image,
        e.detail.video,
        e.detail.audio,
        e.detail.draw,
        e.detail.seed ?? null,
        e.detail.tts || false,
        e.detail.document || null,
      );
    });

    // Stop generation
    document.addEventListener('inputbar:stop', () => {
      this._abortController?.abort();
    });

    // Regenerate image in-place with same prompt (no new user message, new random seed)
    document.addEventListener('chat:regenerate', async (e) => {
      const { prompt, msgTimestamp } = e.detail;
      if (!prompt || !msgTimestamp) return;
      const model = this.modelPicker.getModel();
      if (!model) {
        this.chat.showError('Error: no model selected');
        return;
      }
      await this._handleRegenerateTask({ originalTimestamp: msgTimestamp, model, prompt });
    });

    // Regenerate the last text response (remove it and re-run the last prompt)
    document.addEventListener('chat:regenerate-text', () => this._regenerateLastText());

    // Edit a historical user message. The active continuation is saved as a branch.
    document.addEventListener('chat:edit-user', async (e) => {
      await this._editUserMessage(e.detail?.msgTimestamp, e.detail?.text);
    });

    document.addEventListener('chat:restore-branch', (e) => {
      this._restoreConversationBranch(e.detail?.branchId);
    });

    // Model change
    document.addEventListener('model:changed', (e) => {
      const nextModel = e.detail?.model ?? this.modelPicker.getModel();
      const previousModel = this._activeContextModel;
      this._activeContextModel = nextModel;
      this.inputBar.setModel(nextModel);

      if (previousModel && nextModel !== previousModel) {
        this._resetConversationContext(
          store.getCurrentConversationId(),
          `model changed from ${previousModel} to ${nextModel || '(none)'}`,
        );
      } else {
        this._updateContextInfo();
      }
      this.concurrentBench.syncContext();
    });

    document.addEventListener('settings:changed', () => {
      this._syncSelectedModel();
      this._detectRuntimeContext();
      this.concurrentBench.syncContext();
    });

    document.addEventListener('models:changed', () => {
      this._syncSelectedModel();
      this.concurrentBench.syncContext();
    });
  }

  _syncSelectedModel() {
    this.modelPicker.syncToConversation(store.getCurrentConversation());
    this.inputBar.setModel(this.modelPicker.getModel());
    this._updateContextInfo();
  }

  _loadCurrentConversation() {
    const currentId = store.getCurrentConversationId();
    if (currentId) {
      const conv = store.getCurrentConversation();
      if (conv) {
        this.chat.loadConversation(this._sessionConvFor(conv));
        this.modelPicker.syncToConversation(conv);
        const model = this.modelPicker.getModel();
        this.inputBar.setModel(model);
        this._activeContextModel = model;
        this._updateContextInfo();
        return;
      }
    }
    // No current or invalid current — pick first if exists
    const convs = store.getConversations();
    if (convs.length > 0) {
      this._selectConversation(convs[0].id);
      return;
    }
    // Even without a conversation, the input bar must follow the selected model
    // so generation modes (Draw/Speak) are active for the first message.
    const model = this.modelPicker.getModel();
    this.inputBar.setModel(model);
    this._activeContextModel = model;
  }

  _newChat() {
    this._abortActiveRequest();
    const model = this.modelPicker.getModel();
    const conv = store.createConversation(model);
    store.setCurrentConversationId(conv.id);
    this.chat.loadConversation(conv);
    this.inputBar.setModel(model);
    this._activeContextModel = model;
    this.sidebar.update();
    this._updateContextInfo();
    this.inputBar.focus();
    this._syncSidebarLayout();
  }

  _exportConversation() {
    const conv = store.getCurrentConversation();
    if (!conv) {
      this.chat.showError('Error: no conversation to export');
      return;
    }
    const payload = JSON.stringify(conv, null, 2);
    const blob = new Blob([payload], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(conv.title || 'conversation').replace(/[^\w\u4e00-\u9fa5-]+/g, '_')}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  async _importConversation(file) {
    try {
      const text = await file.text();
      const data = JSON.parse(text);
      const messages = Array.isArray(data.messages) ? data.messages : data;
      if (!Array.isArray(messages) || messages.length === 0) {
        this.chat.showError('Error: file does not contain a valid conversation');
        return;
      }
      const conv = store.createConversation(data.model || '');
      store.updateConversationTitle(conv.id, data.title || 'Imported Chat');
      for (const msg of messages) {
        if (msg && (msg.role === 'user' || msg.role === 'assistant' || msg.role === 'system')) {
          store.addMessage(conv.id, {
            role: msg.role,
            content: msg.content,
            model: msg.model,
            timestamp: msg.timestamp || new Date().toISOString(),
            ...(typeof msg.apiContent === 'string' ? { apiContent: msg.apiContent } : {}),
            ...(msg.meta ? { meta: msg.meta } : {}),
            ...(msg.generatedImages ? { generatedImages: msg.generatedImages } : {}),
            ...(msg.generatedPrompt ? { generatedPrompt: msg.generatedPrompt } : {}),
            ...(msg.generatedSeed !== undefined ? { generatedSeed: msg.generatedSeed } : {}),
            ...(msg.metrics ? { metrics: msg.metrics } : {}),
          });
        }
      }
      store.setCurrentConversationId(conv.id);
      this.chat.loadConversation(store.getCurrentConversation());
      this.sidebar.update();
      this._updateContextInfo();
    } catch (err) {
      this.chat.showError(`Import failed: ${err.message}`);
    }
  }

  _selectConversation(convId) {
    this._abortActiveRequest();
    store.setCurrentConversationId(convId);
    const conv = store.getCurrentConversation();
    if (!conv) {
      this.chat.clear();
      this._updateContextInfo();
      return;
    }
    this.chat.loadConversation(this._sessionConvFor(conv));
    this.modelPicker.syncToConversation(conv);
    const model = this.modelPicker.getModel();
    this.inputBar.setModel(model);
    this._activeContextModel = model;
    this.sidebar.update();
    this._updateContextInfo();
    this.inputBar.focus();
    this._closeMobileSidebar();
  }

  async _handleSend(text, image, video, audio, draw, seed = null, tts = false, documentAttachment = null) {
    const settings = store.getSettings();
    const cfg = this._getApiConfig();
    const trimmedText = text.trim();

    // /clean — wipes both the API context and the visual chat display
    if (trimmedText === '/clean' && !image && !video && !audio) {
      this._abortActiveRequest();
      const convId = store.getCurrentConversationId();
      if (convId) {
        store.clearMessages(convId);
        this._clearSessionMsgs(convId);
        this.chat.clear();
        this._updateContextInfo();
      }
      return;
    }

    if (trimmedText === '/reset' && !image && !video && !audio) {
      this._resetConversationContext(store.getCurrentConversationId(), 'manual /reset command');
      return;
    }

    // Ensure we have a conversation
    let convId = store.getCurrentConversationId();
    if (!convId) {
      const conv = store.createConversation(this.modelPicker.getModel());
      convId = conv.id;
      store.setCurrentConversationId(convId);
      this.sidebar.update();
    }

    const model = this.modelPicker.getModel();
    if (!model) {
      this.chat.showError('Error: no model selected for the current API Base URL');
      return;
    }

    if (audio) {
      await this._handleAudioTask({
        convId,
        model,
        instruction: trimmedText,
        audio,
      });
      return;
    }

    if (documentAttachment) {
      await this._handleDocumentTask({
        convId,
        model,
        instruction: trimmedText,
        document: documentAttachment,
      });
      return;
    }

    if (tts && trimmedText) {
      await this._handleTTSTask({
        convId,
        model,
        text: trimmedText,
        seed,
      });
      return;
    }

    if (draw && trimmedText) {
      await this._handleDrawTask({ convId, model, prompt: trimmedText, image, seed });
      return;
    }

    const contextConfig = resolveContextConfig(settings, model);
    const userMessage = this._buildUserMessage(text, image, video);
    const preConv = store.getCurrentConversation();
    const projectedTokens = estimateThreadTokens(preConv?.messages, userMessage);

    let didAutoReset = false;
    if (preConv?.messages?.length && projectedTokens >= contextConfig.resetTokens) {
      this._resetConversationContext(
        convId,
        `estimated ${projectedTokens.toLocaleString()} tokens reached the ${contextConfig.resetPercent}% auto-reset threshold`
      );
      didAutoReset = true;
    }

    // Add to store & render — wrapped so any localStorage/DOM error is caught
    let renderOk = false;
    try {
      this.chat.clearError();
      store.addMessage(convId, userMessage);
      this._pushSessionMsg(convId, userMessage);
      this.chat.appendUserMessage(userMessage);
      this._updateContextInfo();
      renderOk = true;
    } catch (err) {
      this.chat.showError(`Error: ${err.message}`);
      this.inputBar.setSending(false);
      this.inputBar.focus();
      return;
    }

    // Update title if first message
    const conv = store.getCurrentConversation();
    if (conv && conv.messages.length === 1) {
      const title = text.slice(0, 40) || (video ? 'Video message' : 'Image message');
      store.updateConversationTitle(convId, title);
      this.sidebar.update();
    }

    // Disable input
    this.inputBar.setSending(true);
    this.chat.showTypingIndicator();

    // Get conversation history for API.
    // Use preConv (read before the store write) + userMessage directly so the
    // current message is always included even if the localStorage save failed,
    // and formatMessagesForApi can correctly identify it as the latest message.
    // When auto-reset cleared the context, send only the fresh turn.
    const historyForApi = didAutoReset ? [userMessage] : [...(preConv?.messages || []), userMessage];
    let apiMessages = formatMessagesForApi(historyForApi);
    if (settings.systemPrompt && settings.systemPrompt.trim()) {
      apiMessages = [{ role: 'system', content: settings.systemPrompt.trim() }, ...apiMessages];
    }

    await this._streamAssistantResponse(convId, model, apiMessages, cfg, settings);
  }

  async _streamAssistantResponse(convId, model, apiMessages, cfg, settings) {
    const controller = new AbortController();
    this._abortController = controller;
    this._activeRequestConvId = convId;
    const { signal } = controller;
    const isActiveConv = () => store.getCurrentConversationId() === convId && this._abortController === controller;

    let started = false;
    let fullText = '';
    let metrics = null;
    try {
      for await (const chunk of streamCompletion(cfg.baseUrl, cfg.apiKey, model, apiMessages, {
        signal,
        onMetrics: (m) => { metrics = m; },
        onProgress: (p) => { if (isActiveConv()) this.chat.updateLiveMetrics(p); },
        ...store.getGenerationParameters(cfg.baseUrl, model),
        ...store.getThinkingParameters(),
        idleTimeoutMs: 60000,
        firstTokenTimeoutMs: 300000,
        retries: 2,
      })) {
        if (!isActiveConv()) break;
        if (!started) {
          this.chat.startAssistantMessage();
          started = true;
        }
        fullText += chunk;
        this.chat.appendToAssistantMessage(chunk);
      }

      if (!isActiveConv()) return;

      if (!started) this.chat.startAssistantMessage();

      // Finalize
      this.chat.finalizeAssistantMessage(fullText, model, metrics);
      const assistantMsg = {
        role: 'assistant',
        content: fullText,
        model,
        timestamp: new Date().toISOString(),
        ...(metrics ? { metrics } : {}),
      };
      store.addMessage(convId, assistantMsg);
      this._pushSessionMsg(convId, assistantMsg);
      this._updateContextInfo();
      this.sidebar.update();
    } catch (err) {
      if (!isActiveConv()) return;
      if (err.name === 'AbortError' || err.name === 'TimeoutError') {
        // User stopped, or the stream went idle — finalize whatever arrived.
        if (!started) this.chat.startAssistantMessage();
        this.chat.finalizeAssistantMessage(fullText, model, metrics);
        if (err.name === 'TimeoutError') {
          this.chat.showError('Warning: stream timed out (idle) — showing partial output.');
        }
        if (fullText) {
          const assistantMsg = {
            role: 'assistant',
            content: fullText,
            model,
            timestamp: new Date().toISOString(),
            ...(metrics ? { metrics } : {}),
          };
          store.addMessage(convId, assistantMsg);
          this._pushSessionMsg(convId, assistantMsg);
          this._updateContextInfo();
          this.sidebar.update();
        }
      } else {
        this.chat.showError(`Error: ${err.message}`);
      }
    } finally {
      if (this._abortController === controller) {
        this._abortController = null;
        this._activeRequestConvId = null;
        this.inputBar.setSending(false);
        this.inputBar.focus();
      }
    }
  }

  _setSessionMessages(convId, messages) {
    this._sessionMessages.set(convId, [...messages]);
  }

  async _editUserMessage(timestamp, text) {
    const convId = store.getCurrentConversationId();
    if (!convId || typeof text !== 'string' || !text.trim()) return;

    const conv = this._sessionConvFor(store.getCurrentConversation());
    const messages = conv?.messages || [];
    const index = messages.findIndex(message => message.timestamp === timestamp && message.role === 'user');
    if (index === -1 || typeof messages[index].content !== 'string') return;

    const model = this.modelPicker.getModel();
    if (!model) {
      this.chat.showError('Error: no model selected');
      return;
    }

    const cfg = this._getApiConfig();
    const settings = store.getSettings();
    const oldText = messages[index].content;

    // Preserve the original path before replacing the suffix. This makes prompt
    // experimentation reversible instead of silently deleting generated work.
    store.saveConversationBranch(
      convId,
      `Original: ${oldText.slice(0, 36) || 'empty prompt'}`,
      messages,
    );

    const editedMessage = {
      ...messages[index],
      content: text.trim(),
      editedAt: new Date().toISOString(),
    };
    if (editedMessage.meta?.type === 'document' || editedMessage.meta?.type === 'audio') {
      editedMessage.meta = { ...editedMessage.meta, instruction: text.trim() };
    }
    if (editedMessage.meta?.type === 'document' && typeof editedMessage.apiContent === 'string') {
      // The document formatter appends one exact task suffix. Replace only a
      // verified suffix; document text may itself contain instruction markers.
      const previous = messages[index];
      const oldTasks = [
        previous.meta?.instruction,
        previous.content,
        'Please understand this document and answer questions about it.',
      ].filter(task => typeof task === 'string' && task.trim()).map(task => task.trim());
      for (const task of oldTasks) {
        const suffix = '\nUser instruction: ' + task;
        if (previous.apiContent.endsWith(suffix)) {
          editedMessage.apiContent = previous.apiContent.slice(0, -suffix.length)
            + '\nUser instruction: ' + text.trim();
          break;
        }
      }
    }
    const activeMessages = [...messages.slice(0, index), editedMessage];
    store.replaceMessages(convId, activeMessages);
    this._setSessionMessages(convId, activeMessages);

    const restoredConv = store.getCurrentConversation();
    this.chat.loadConversation(this._sessionConvFor(restoredConv));
    this._updateContextInfo();
    this.sidebar.update();

    let apiMessages = formatMessagesForApi(activeMessages);
    if (settings.systemPrompt && settings.systemPrompt.trim()) {
      apiMessages = [{ role: 'system', content: settings.systemPrompt.trim() }, ...apiMessages];
    }

    this.inputBar.setSending(true);
    this.chat.showTypingIndicator();
    await this._streamAssistantResponse(convId, model, apiMessages, cfg, settings);
  }

  _restoreConversationBranch(branchId) {
    const convId = store.getCurrentConversationId();
    if (!convId || !branchId) return;
    const branch = store.restoreConversationBranch(convId, branchId);
    if (!branch) {
      this.chat.showError('Error: conversation branch not found');
      return;
    }

    this._setSessionMessages(convId, branch.messages || []);
    const conv = store.getCurrentConversation();
    this.chat.loadConversation(this._sessionConvFor(conv));
    this._updateContextInfo();
    this.sidebar.update();
    this.chat.showSystemMessage('Restored conversation branch');
  }

  async _regenerateLastText() {
    const convId = store.getCurrentConversationId();
    if (!convId) return;
    const conv = this._sessionConvFor(store.getCurrentConversation());
    const messages = conv?.messages || [];
    if (!messages.length || messages[messages.length - 1].role !== 'assistant') return;

    // Find the last user message before the final assistant message.
    let userIdx = -1;
    for (let i = messages.length - 2; i >= 0; i--) {
      if (messages[i].role === 'user') { userIdx = i; break; }
    }
    if (userIdx === -1) return;

    const model = this.modelPicker.getModel();
    if (!model) { this.chat.showError('Error: no model selected'); return; }
    const cfg = this._getApiConfig();
    const settings = store.getSettings();

    // Keep the old response recoverable before dropping it from the active path.
    store.saveConversationBranch(convId, `Before regenerate: ${messages[messages.length - 1].content.slice(0, 32) || 'response'}`, messages);

    // Drop the last assistant message from both the store and the session cache.
    store.removeLastMessage(convId);
    if (this._sessionMessages.has(convId)) {
      this._sessionMessages.get(convId).pop();
    }

    // Rebuild the request from the truncated history (now ending at the user message).
    const truncated = this._sessionConvFor(store.getCurrentConversation())?.messages || [];
    let apiMessages = formatMessagesForApi(truncated);
    if (settings.systemPrompt && settings.systemPrompt.trim()) {
      apiMessages = [{ role: 'system', content: settings.systemPrompt.trim() }, ...apiMessages];
    }

    this.chat.loadConversation(this._sessionConvFor(store.getCurrentConversation()));
    this.inputBar.setSending(true);
    this.chat.showTypingIndicator();

    await this._streamAssistantResponse(convId, model, apiMessages, cfg, settings);
  }

  _buildUserMessage(text, image, video) {
    let content;
    if (image) {
      content = [
        { type: 'text', text: text || '' },
        { type: 'image_url', image_url: { url: image.dataUrl } },
      ];
    } else if (video) {
      const frames = Array.isArray(video.frames) ? video.frames : [];
      if (frames.length) {
        // AX8860 vision backend cannot encode merged video frames, so send sampled stills.
        content = [{ type: 'text', text: text || '' }];
        for (const frame of frames) {
          content.push({ type: 'image_url', image_url: { url: frame } });
        }
      } else {
        content = [
          { type: 'text', text: text || '' },
          { type: 'video_url', video_url: { url: video.dataUrl } },
        ];
      }
    } else {
      content = text;
    }

    const message = {
      role: 'user',
      content,
      timestamp: new Date().toISOString(),
    };
    // The API receives sampled frames, but the chat must keep echoing the whole video.
    if (video) message.videoUrl = video.dataUrl;
    return message;
  }

  _buildDocumentUserMessage(instruction, attachment) {
    const extracted = attachment?.extracted || {};
    const fileName = extracted.name || attachment.file?.name || 'document';
    const content = instruction || `Please read ${fileName} and summarize the key points.`;
    const apiContent = formatDocumentForModel(instruction, extracted);

    return {
      role: 'user',
      content,
      apiContent,
      timestamp: new Date().toISOString(),
      meta: {
        type: 'document',
        instruction,
        fileName,
        kind: extracted.kind || '',
        sizeBytes: extracted.sizeBytes || attachment.file?.size || 0,
        charCount: extracted.text?.length || 0,
        truncated: extracted.truncated === true,
        pages: extracted.pages || null,
      },
    };
  }

  async _handleDocumentTask({ convId, model, instruction, document: attachment }) {
    if (attachment?.status !== 'ready' || !attachment.extracted?.text) {
      this.chat.showError('Error: document text is not ready');
      return;
    }

    const settings = store.getSettings();
    const cfg = this._getApiConfig();
    const contextConfig = resolveContextConfig(settings, model);
    const userMessage = this._buildDocumentUserMessage(instruction, attachment);
    const preConv = store.getCurrentConversation();
    const projectedTokens = estimateThreadTokens(preConv?.messages, userMessage);

    let didAutoReset = false;
    if (preConv?.messages?.length && projectedTokens >= contextConfig.resetTokens) {
      this._resetConversationContext(
        convId,
        `estimated ${projectedTokens.toLocaleString()} tokens reached the ${contextConfig.resetPercent}% auto-reset threshold`,
      );
      didAutoReset = true;
    }

    try {
      this.chat.clearError();
      store.addMessage(convId, userMessage);
      this._pushSessionMsg(convId, userMessage);
      this.chat.appendUserMessage(userMessage);
      this._updateContextInfo();
    } catch (err) {
      this.chat.showError(`Error: ${err.message}`);
      this.inputBar.setSending(false);
      this.inputBar.focus();
      return;
    }

    const conv = store.getCurrentConversation();
    if (conv && conv.messages.length === 1) {
      store.updateConversationTitle(convId, `Doc: ${userMessage.meta.fileName}`.slice(0, 80));
      this.sidebar.update();
    }

    const historyForApi = didAutoReset ? [userMessage] : [...(preConv?.messages || []), userMessage];
    let apiMessages = formatMessagesForApi(historyForApi);
    if (settings.systemPrompt && settings.systemPrompt.trim()) {
      apiMessages = [{ role: 'system', content: settings.systemPrompt.trim() }, ...apiMessages];
    }

    this.inputBar.setSending(true);
    this.chat.showTypingIndicator();
    await this._streamAssistantResponse(convId, model, apiMessages, cfg, settings);
  }

  _buildAudioUserMessage(audio, instruction = '') {
    const summary = `Audio upload: ${audio.file?.name || 'audio'}`;
    const suffix = instruction ? `\nInstruction: ${instruction}` : '';
    return {
      role: 'user',
      content: `${summary}${suffix}`,
      timestamp: new Date().toISOString(),
      meta: {
        type: 'audio',
        fileName: audio.file?.name || 'audio',
        instruction,
      },
    };
  }

  async _handleDrawTask({ convId, model, prompt, image = null, seed = null }) {
    const ts = new Date().toISOString();
    // Full message (with source image for img2img) kept in-memory only — never in localStorage.
    const userMessage = {
      role: 'user',
      content: image?.dataUrl
        ? [
            { type: 'text', text: prompt },
            { type: 'image_url', image_url: { url: image.dataUrl } },
          ]
        : prompt,
      timestamp: ts,
      meta: { type: 'draw' },
    };

    this.chat.clearError();
    // Store text-only version in localStorage to avoid quota issues with dataUrls.
    store.addMessage(convId, { role: 'user', content: prompt, timestamp: ts });
    this._pushSessionMsg(convId, userMessage);
    this.chat.appendUserMessage(userMessage);
    this._updateContextInfo();

    const conv = store.getCurrentConversation();
    if (conv && conv.messages.length === 1) {
      store.updateConversationTitle(convId, `Draw: ${prompt.slice(0, 35)}`);
      this.sidebar.update();
    }

    this.inputBar.setSending(true);
    this.chat.showTypingIndicator();

    const controller = new AbortController();
    this._abortController = controller;
    this._activeRequestConvId = convId;
    const { signal } = controller;
    const isActiveConv = () => store.getCurrentConversationId() === convId && this._abortController === controller;
    const cfg = this._getApiConfig();

    try {
      const result = await generateImage(cfg.baseUrl, cfg.apiKey, model, prompt, { image, seed, signal });
      if (!result.images.length) {
        throw new Error('No images returned — the model may not support image generation');
      }
      // Convert HTTP URLs to base64 data URLs so images remain accessible
      // even after the backend is stopped — they become self-contained in the browser.
      const dataImages = await Promise.all(result.images.map(u => this._fetchImageAsDataUrl(u)));
      if (!isActiveConv()) return;
      const assistantMsg = {
        role: 'assistant',
        content: `Generated image for: "${prompt}"`,
        generatedImages: dataImages,
        generatedPrompt: prompt,
        model,
        ...(result.seed !== null ? { generatedSeed: result.seed } : {}),
        timestamp: new Date().toISOString(),
      };

      this.chat.appendGeneratedImageMessage(assistantMsg);
      // Persist to localStorage with data URLs so images survive page reload too.
      // The store's quota handler will swallow any QuotaExceededError gracefully.
      store.addMessage(convId, {
        role: 'assistant',
        content: assistantMsg.content,
        model,
        timestamp: assistantMsg.timestamp,
        generatedPrompt: prompt,
        ...(dataImages.length ? { generatedImages: dataImages } : {}),
        ...(assistantMsg.generatedSeed !== undefined ? { generatedSeed: assistantMsg.generatedSeed } : {}),
      });
      this._pushSessionMsg(convId, assistantMsg);
      this._updateContextInfo();
      this.sidebar.update();
    } catch (err) {
      if (isActiveConv() && err.name !== 'AbortError') this.chat.showError(`Error: ${err.message}`);
    } finally {
      if (this._abortController === controller) {
        this._abortController = null;
        this._activeRequestConvId = null;
        this.inputBar.setSending(false);
        this.inputBar.focus();
      }
    }
  }

  async _handleRegenerateTask({ originalTimestamp, model, prompt }) {
    const convId = store.getCurrentConversationId();
    const originalMsg = this.chat.getMessageByTimestamp(originalTimestamp);
    this.chat.startRegeneratingMessage(originalTimestamp);
    this.inputBar.setSending(true);

    const controller = new AbortController();
    this._abortController = controller;
    this._activeRequestConvId = convId;
    const { signal } = controller;
    const isActiveConv = () => store.getCurrentConversationId() === convId && this._abortController === controller;
    const cfg = this._getApiConfig();

    try {
      const newSeed = Math.floor(Math.random() * 1_000_000_000);
      const result = await generateImage(cfg.baseUrl, cfg.apiKey, model, prompt, { seed: newSeed, signal });
      if (!result.images.length) throw new Error('No images returned — the model may not support image generation');

      // Convert HTTP URLs to base64 data URLs for persistence.
      const dataImages = await Promise.all(result.images.map(u => this._fetchImageAsDataUrl(u)));
      if (!isActiveConv()) return;
      const newMsg = {
        role: 'assistant',
        content: `Generated image for: "${prompt}"`,
        generatedImages: dataImages,
        generatedPrompt: prompt,
        generatedSeed: result.seed !== null ? result.seed : newSeed,
        model: model || (originalMsg?.model ?? ''),
        timestamp: originalTimestamp,
      };

      this.chat.replaceGeneratedImageMessage(originalTimestamp, newMsg);

      // Update persisted message in store and session cache with data URLs.
      if (convId) {
        store.updateMessage(convId, originalTimestamp, {
          ...(dataImages.length ? { generatedImages: dataImages } : {}),
          generatedSeed: newMsg.generatedSeed,
          generatedPrompt: prompt,
        });
        const sessionMsgs = this._sessionMessages.get(convId);
        if (sessionMsgs) {
          const idx = sessionMsgs.findIndex(m => m.timestamp === originalTimestamp);
          if (idx >= 0) sessionMsgs[idx] = { ...sessionMsgs[idx], ...newMsg };
        }
      }
    } catch (err) {
      if (isActiveConv()) {
        // Restore original message on any failure (including abort)
        if (originalMsg) this.chat.replaceGeneratedImageMessage(originalTimestamp, originalMsg);
        if (err.name !== 'AbortError') this.chat.showError(`Regenerate failed: ${err.message}`);
      }
    } finally {
      if (this._abortController === controller) {
        this._abortController = null;
        this._activeRequestConvId = null;
        this.inputBar.setSending(false);
        this.inputBar.focus();
      }
    }
  }

  async _handleTTSTask({ convId, model, text, seed = null }) {
    const timestamp = new Date().toISOString();
    const userMessage = {
      role: 'user',
      content: text,
      timestamp,
      meta: { type: 'tts' },
    };

    this.chat.clearError();
    store.addMessage(convId, userMessage);
    this._pushSessionMsg(convId, userMessage);
    this.chat.appendUserMessage(userMessage);
    this._updateContextInfo();

    const conv = store.getCurrentConversation();
    if (conv && conv.messages.length === 1) {
      store.updateConversationTitle(convId, `TTS: ${text.slice(0, 36)}`);
      this.sidebar.update();
    }

    this.inputBar.setSending(true);
    this.chat.showTypingIndicator();

    const controller = new AbortController();
    this._abortController = controller;
    this._activeRequestConvId = convId;
    const { signal } = controller;
    const isActiveConv = () => store.getCurrentConversationId() === convId && this._abortController === controller;
    const cfg = this._getApiConfig();

    try {
      // VoxCPM2's `/v1/models` currently advertises the BaseLM GGUF path, while
      // `/v1/audio/speech` expects the stable `voxcpm2` service model name.
      const requestModel = /voxcpm/i.test(model) ? 'voxcpm2' : model;
      const result = await this._generateSpeechResult({
        cfg,
        model: requestModel,
        text,
        seed,
        signal,
        settings: store.getSettings(),
      });
      if (!isActiveConv()) return;
      const url = this._createObjectUrl(result.blob, convId);
      const assistantMessage = {
        role: 'assistant',
        content: '语音已生成',
        model,
        generatedPrompt: text,
        generatedAudio: {
          ...(url ? { url } : {}),
          contentType: result.contentType,
          sizeBytes: result.blob.size,
          ...(result.metrics?.streamed ? { streamed: true, sampleRate: result.metrics.sampleRate } : {}),
        },
        ...(result.seed !== null ? { generatedSeed: result.seed } : {}),
        metrics: result.metrics,
        timestamp: new Date().toISOString(),
      };

      this.chat.appendGeneratedAudioMessage(assistantMessage);

      // Do not persist the blob URL: it is only valid for this page session and
      // base64 WAV would easily exceed localStorage quota.
      const persistentMessage = {
        ...assistantMessage,
        generatedAudio: {
          contentType: result.contentType,
          sizeBytes: result.blob.size,
          ...(result.metrics?.streamed ? { streamed: true, sampleRate: result.metrics.sampleRate } : {}),
        },
      };
      store.addMessage(convId, persistentMessage);
      this._pushSessionMsg(convId, assistantMessage);
      this._updateContextInfo();
      this.sidebar.update();
    } catch (err) {
      if (isActiveConv()) {
        if (err.name !== 'AbortError') {
          this.chat.showError(`Error: ${err.message}`);
        } else {
          this.chat.hideTypingIndicator();
        }
      }
    } finally {
      if (this._abortController === controller) {
        this._abortController = null;
        this._activeRequestConvId = null;
        this.inputBar.setSending(false);
        this.inputBar.focus();
      }
    }
  }

  async _generateSpeechResult({ cfg, model, text, seed, signal, settings }) {
    const started = performance.now();
    const canStream = /voxcpm/i.test(model)
      && settings.streamTTS !== false
      && Boolean(window.AudioContext || window.webkitAudioContext);

    if (canStream) {
      const chunks = [];
      let player = null;
      let sampleRate = 48000;
      let firstAudioMs = null;

      try {
        for await (const networkChunk of streamSpeech(cfg.baseUrl, cfg.apiKey, model, text, {
          seed,
          signal,
          onResponse: (response) => {
            sampleRate = response.sampleRate || sampleRate;
          },
        })) {
          const chunk = networkChunk.slice(0, networkChunk.byteLength);
          if (!player) {
            player = new PcmStreamPlayer(sampleRate);
            await player.start();
          }
          player.push(chunk);
          chunks.push(chunk);
          if (firstAudioMs === null) firstAudioMs = Math.round(performance.now() - started);
        }

        await player?.finish();
        if (!chunks.length) throw new Error('Speech stream returned no audio');

        const blob = pcmBytesToWavBlob(chunks, sampleRate);
        return {
          blob,
          contentType: 'audio/wav',
          seed,
          metrics: {
            elapsedMs: Math.round(performance.now() - started),
            ttftMs: firstAudioMs,
            firstAudioMs,
            audioSeconds: Math.round((blob.size - 44) / 2 / sampleRate * 10000) / 10000,
            sampleRate,
            streamed: true,
          },
        };
      } catch (err) {
        await player?.stop().catch(() => {});
        if (err.name === 'AbortError' || chunks.length) throw err;
        // Some OpenAI-compatible TTS servers reject response_format=pcm. If no
        // audio arrived, transparently retry with the WAV-compatible request.
        console.warn('[tts] PCM streaming unavailable, falling back to WAV:', err.message);
      }
    }

    const result = await generateSpeech(cfg.baseUrl, cfg.apiKey, model, text, {
      seed,
      signal,
    });
    return {
      ...result,
      metrics: {
        elapsedMs: Math.round(performance.now() - started),
      },
    };
  }

  async _handleAudioTask({ convId, model, instruction, audio }) {
    const userMessage = this._buildAudioUserMessage(audio, instruction);
    store.addMessage(convId, userMessage);
    this._pushSessionMsg(convId, userMessage);
    this.chat.appendUserMessage(userMessage);
    this._updateContextInfo();

    const conv = store.getCurrentConversation();
    if (conv && conv.messages.length === 1) {
      const title = (instruction || userMessage.content).slice(0, 40) || 'Audio task';
      store.updateConversationTitle(convId, title);
      this.sidebar.update();
    }

    this.inputBar.setSending(true);
    this.chat.showTypingIndicator();

    const controller = new AbortController();
    this._abortController = controller;
    this._activeRequestConvId = convId;
    const { signal } = controller;
    const isActiveConv = () => store.getCurrentConversationId() === convId && this._abortController === controller;
    const cfg = this._getApiConfig();
    const settings = store.getSettings();

    let fullText = '';
    let metrics = null;
    try {
      const transcript = await transcribeAudio(cfg.baseUrl, cfg.apiKey, model, audio.file, { signal });
      if (!isActiveConv()) return;

      if (!instruction) {
        this.chat.hideTypingIndicator();
        this.chat.startAssistantMessage();
        this.chat.finalizeAssistantMessage(transcript, model);
        const assistantMsg = {
          role: 'assistant',
          content: transcript,
          model,
          timestamp: new Date().toISOString(),
        };
        store.addMessage(convId, assistantMsg);
        this._pushSessionMsg(convId, assistantMsg);
        this._updateContextInfo();
        this.sidebar.update();
        return;
      }

      const followUpMessage = {
        role: 'user',
        content: [
          `The following text came from an uploaded audio file.`,
          `Task: ${instruction}`,
          `Audio text:`,
          transcript,
        ].join('\n\n'),
        timestamp: new Date().toISOString(),
      };

      // Exclude the placeholder audio-upload userMessage so we don't send two
      // consecutive user messages (which strict chat templates reject).
      const currentConv = store.getCurrentConversation();
      const priorMessages = (currentConv?.messages || []).filter(m => m.timestamp !== userMessage.timestamp);
      let apiMessages = [
        ...formatMessagesForApi(priorMessages),
        { role: 'user', content: followUpMessage.content },
      ];

      if (settings.systemPrompt?.trim()) {
        apiMessages = [{ role: 'system', content: settings.systemPrompt.trim() }, ...apiMessages];
      }

      this.chat.hideTypingIndicator();
      this.chat.showSystemMessage('Audio transcribed — applying instruction');
      this.chat.startAssistantMessage();

      for await (const chunk of streamCompletion(cfg.baseUrl, cfg.apiKey, model, apiMessages, {
        signal,
        onMetrics: (m) => { metrics = m; },
        onProgress: (p) => { if (isActiveConv()) this.chat.updateLiveMetrics(p); },
        ...store.getGenerationParameters(cfg.baseUrl, model),
        ...store.getThinkingParameters(),
        idleTimeoutMs: 60000,
        firstTokenTimeoutMs: 300000,
        retries: 2,
      })) {
        if (!isActiveConv()) break;
        fullText += chunk;
        this.chat.appendToAssistantMessage(chunk);
      }

      if (!isActiveConv()) return;

      this.chat.finalizeAssistantMessage(fullText, model, metrics);
      const assistantMsg = {
        role: 'assistant',
        content: fullText,
        model,
        timestamp: new Date().toISOString(),
        ...(metrics ? { metrics } : {}),
      };
      store.addMessage(convId, assistantMsg);
      this._pushSessionMsg(convId, assistantMsg);
      this._updateContextInfo();
      this.sidebar.update();
    } catch (err) {
      if (!isActiveConv()) return;
      if (err.name === 'AbortError' || err.name === 'TimeoutError') {
        // Preserve a partial follow-up on user stop or stream idle timeout.
        this.chat.finalizeAssistantMessage(fullText, model, metrics);
        if (err.name === 'TimeoutError') {
          this.chat.showError('Warning: stream timed out (idle) — showing partial output.');
        }
        if (fullText) {
          const assistantMsg = {
            role: 'assistant',
            content: fullText,
            model,
            timestamp: new Date().toISOString(),
            ...(metrics ? { metrics } : {}),
          };
          store.addMessage(convId, assistantMsg);
          this._pushSessionMsg(convId, assistantMsg);
          this._updateContextInfo();
          this.sidebar.update();
        }
      } else {
        this.chat.showError(`Error: ${err.message}`);
      }
    } finally {
      if (this._abortController === controller) {
        this._abortController = null;
        this._activeRequestConvId = null;
        this.inputBar.setSending(false);
        this.inputBar.focus();
      }
    }
  }

  _getApiConfig() {
    const ep = store.getActiveEndpoint();
    const settings = store.getSettings();
    return {
      baseUrl: ep?.baseUrl || settings.baseUrl,
      apiKey: ep?.apiKey ?? settings.apiKey,
    };
  }

  _initTheme() {
    const saved = localStorage.getItem('theme') || 'light';
    document.documentElement.classList.toggle('dark', saved === 'dark');
    this._updateThemeBtn();
  }

  _toggleTheme() {
    const isDark = document.documentElement.classList.toggle('dark');
    localStorage.setItem('theme', isDark ? 'dark' : 'light');
    this._updateThemeBtn();
  }

  _updateThemeBtn() {
    const btn = this.root.querySelector('#theme-toggle-btn');
    if (!btn) return;
    const isDark = document.documentElement.classList.contains('dark');
    btn.innerHTML = isDark ? icon('sun') : icon('moon');
    btn.setAttribute('aria-label', isDark ? 'Switch to light mode' : 'Switch to dark mode');
  }

  _resetConversationContext(convId, reason) {
    if (!convId) return;
    const conv = store.getConversations().find((item) => item.id === convId);
    if (!conv) return;

    const { maxTokens } = resolveContextConfig(store.getSettings(), this.modelPicker.getModel());
    const currentTokens = estimateThreadTokens(conv.messages);
    if (!this._sessionMessages.has(convId)) this._sessionMessages.set(convId, [...conv.messages]);
    store.clearMessages(convId);
    this.chat.showSystemMessage(
      `Context /reset — cleared ${currentTokens.toLocaleString()} estimated tokens (${reason}; window ${maxTokens.toLocaleString()})`
    );
    this._updateContextInfo();
  }

  _updateContextInfo() {
    const conv = store.getCurrentConversation();
    const model = this.modelPicker.getModel();
    const { maxTokens, warnTokens } = resolveContextConfig(store.getSettings(), model);
    const currentTokens = estimateThreadTokens(conv?.messages);
    this.inputBar.setContextInfo(currentTokens, maxTokens, warnTokens);
    this.inputBar.setInputHistory(conv?.id ?? null, this._sessionConvFor(conv)?.messages || []);
  }

  _toggleMobileSidebar() {
    if (this._isDesktopLayout()) return;
    this._sidebarOpen = !this._sidebarOpen;
    this._syncSidebarLayout();
  }

  _closeMobileSidebar() {
    if (this._isDesktopLayout()) {
      this._syncSidebarLayout();
      return;
    }
    this._sidebarOpen = false;
    this._syncSidebarLayout();
  }

  _isDesktopLayout() {
    return window.innerWidth >= 768;
  }

  _syncSidebarLayout() {
    const sidebar = this.root.querySelector('#sidebar');
    if (!sidebar) return;

    if (this._mode === 'concurrent') {
      sidebar.classList.add('hidden');
      this._mobileOverlay?.classList.add('hidden');
      return;
    }

    if (this._isDesktopLayout()) {
      sidebar.classList.remove('-translate-x-full', 'translate-x-0', 'fixed', 'inset-y-0', 'left-0', 'z-30');
      this._mobileOverlay?.classList.add('hidden');
      this._sidebarOpen = true;
      return;
    }

    sidebar.classList.add('fixed', 'inset-y-0', 'left-0', 'z-30');

    if (this._sidebarOpen) {
      sidebar.classList.remove('-translate-x-full');
      sidebar.classList.add('translate-x-0');
      this._mobileOverlay?.classList.remove('hidden');
    } else {
      sidebar.classList.add('-translate-x-full');
      sidebar.classList.remove('translate-x-0');
      this._mobileOverlay?.classList.add('hidden');
    }
  }
}
