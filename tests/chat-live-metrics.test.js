import { afterEach, describe, expect, it } from 'vitest';
import { Chat } from '../src/components/chat.js';

function mountChat() {
  document.body.innerHTML = '';
  const chat = new Chat();
  const el = chat.render();
  document.body.appendChild(el);
  return chat;
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('Chat – live metrics row', () => {
  it('shows live throughput while streaming and replaces it with final metrics', () => {
    const chat = mountChat();
    chat.startAssistantMessage();

    expect(chat.el.querySelector('.live-dot')).not.toBeNull();

    chat.updateLiveMetrics({
      source: 'server',
      startedAt: performance.now(),
      elapsedMs: 500,
      ttftMs: 37,
      decodeTps: 133.2,
      instantMs: 7.4,
      completionTokens: 42,
    });

    const pills = chat.el.querySelector('.live-pills');
    expect(pills.textContent).toContain('TTFT 37 ms');
    expect(pills.textContent).toContain('decode 133 tok/s');
    expect(pills.textContent).toContain('7.4 ms/tok');
    expect(pills.textContent).toContain('out 42');

    chat.finalizeAssistantMessage('hello', 'model-a', { decodeTps: 133.2 });
    expect(chat.el.querySelector('.live-dot')).toBeNull();
    expect(chat.el.textContent).toContain('decode 133 tok/s');
  });

  it('keeps a labelled client-measured row when the backend reports no usage', () => {
    const chat = mountChat();
    chat.startAssistantMessage();
    chat.updateLiveMetrics({
      source: 'client',
      startedAt: performance.now(),
      elapsedMs: 800,
      ttftMs: 120,
      decodeTps: 55.5,
      completionTokens: 12,
    });

    chat.finalizeAssistantMessage('partial output', 'model-a', null);

    expect(chat.el.querySelector('.live-dot')).toBeNull();
    expect(chat.el.textContent).toContain('measured');
    expect(chat.el.textContent).toContain('decode ~55.5 tok/s');
  });

  it('removes the live row when the stream errors', () => {
    const chat = mountChat();
    chat.startAssistantMessage();
    expect(chat.el.querySelector('.live-dot')).not.toBeNull();
    chat.showError('boom');
    expect(chat.el.querySelector('.live-dot')).toBeNull();
  });
});
