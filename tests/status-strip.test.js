import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StatusStrip } from '../src/components/status-strip.js';
import { store } from '../src/store.js';

const PAYLOAD = {
  boards: [{
    name: 'Shenzhen-1',
    ip: '192.0.2.10',
    ok: true,
    age_ms: 100,
    data: {
      agent: { version: '2.3.0', chip_type: 'AX8860P_CHIP' },
      load: { '1': 1.0, '5': 0.8, '15': 0.6 },
      cpu_cores: 8,
      mem: { total_kb: 16 * 1024 * 1024, avail_kb: 12 * 1024 * 1024 },
      cmm: { used_kb: 12 * 1024 * 1024, total_kb: 48 * 1024 * 1024 },
      npu: { util_avg: 87.5 },
      zones: [{ c: 56.4 }],
      ddr: { used_bw_gbps: 8.2 },
    },
    inference: { servers: [{ port: 18080, model: 'Qwen3.6-35B-A3B', state: 'ready', context_used: 100, context_total: 32768 }] },
  }],
};

function mockFetch(payload = PAYLOAD) {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => payload })));
}

function setUrl(search) {
  window.history.replaceState({}, '', `/${search}`);
}

function setup(options = {}) {
  const { metrics = true, showStatusStrip = true } = options;
  store.saveEndpoints([{ id: 'default', name: 'Default', baseUrl: 'http://192.0.2.10:18080', apiKey: '' }]);
  store.setActiveEndpointId('default');
  store.saveSettings({
    baseUrl: 'http://192.0.2.10:18080',
    deviceMetricsUrl: metrics ? 'http://192.0.2.10:8080/api/stats' : '',
    showStatusStrip,
    statusStripCollapsed: false,
  });
  const strip = new StatusStrip();
  document.body.appendChild(strip.render());
  return strip;
}

let strip = null;

beforeEach(() => {
  setUrl('?modelName=Qwen3.6-35B-A3B&ctx=32768&mtp=1&reasoning=off');
  mockFetch();
});

afterEach(() => {
  strip?.destroy();
  strip = null;
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  setUrl('');
});

describe('StatusStrip – model and config chips', () => {
  it('shows the model name, context, MTP and reasoning from the launch params', () => {
    strip = setup();
    const model = strip.el.querySelector('.status-strip-model');
    expect(model.textContent).toContain('Qwen3.6-35B-A3B');
    expect(model.textContent).toContain('32K');
    expect(model.textContent).toContain('MTP on');
    expect(model.textContent).toContain('Reasoning off');
  });

  it('falls back to the conversation model when no modelName param exists', () => {
    setUrl('');
    store.saveConversations([{
      id: 'c1', title: 'Chat', model: 'Qwen3.5-9B', createdAt: '', updatedAt: '', messages: [],
    }]);
    store.setCurrentConversationId('c1');
    strip = setup();
    expect(strip.el.querySelector('.status-strip-model').textContent).toContain('Qwen3.5-9B');
  });
});

describe('StatusStrip – device metrics', () => {
  it('renders live values from the tempmon payload and tracks session peaks', async () => {
    strip = setup();
    await vi.waitFor(() => {
      expect(strip.el.querySelector('[data-value="cpu"]').textContent).toBe('13%');
    });
    expect(strip.el.querySelector('[data-value="npu"]').textContent).toBe('88%');
    expect(strip.el.querySelector('[data-value="cmm"]').textContent).toBe('12.0/48G');
    expect(strip.el.querySelector('[data-value="os"]').textContent).toBe('4.0/16G');
    expect(strip.el.querySelector('[data-value="temp"]').textContent).toBe('56.4°C');
    expect(strip.el.querySelector('[data-value="ddr"]').textContent).toBe('8.2G/s');
    expect(strip.el.querySelector('[data-peak="npu"]').textContent).toBe('↑88%');
    expect(strip.el.querySelector('[data-peak="temp"]').textContent).toBe('↑56.4°');

    const higher = JSON.parse(JSON.stringify(PAYLOAD));
    higher.boards[0].data.npu.util_avg = 96;
    higher.boards[0].data.zones[0].c = 61.2;
    mockFetch(higher);
    await strip._refresh();
    expect(strip.el.querySelector('[data-peak="npu"]').textContent).toBe('↑96%');
    expect(strip.el.querySelector('[data-peak="temp"]').textContent).toBe('↑61.2°');
  });

  it('shows the setup hint and hides the chips when no metrics URL is configured', () => {
    strip = setup({ metrics: false });
    const setupButton = strip.el.querySelector('.status-strip-setup');
    expect(setupButton.classList.contains('hidden')).toBe(false);
    strip.el.querySelectorAll('[data-chip]').forEach(chip => {
      expect(chip.classList.contains('hidden')).toBe(true);
    });
  });

  it('opens the settings modal from the setup hint', () => {
    strip = setup({ metrics: false });
    const settingsButton = document.createElement('button');
    settingsButton.id = 'settings-btn';
    const click = vi.fn();
    settingsButton.addEventListener('click', click);
    document.body.appendChild(settingsButton);
    strip.el.querySelector('.status-strip-setup').click();
    expect(click).toHaveBeenCalledOnce();
  });

  it('opens the full health panel from the detail button', () => {
    strip = setup();
    const healthButton = document.createElement('button');
    healthButton.id = 'health-toggle-btn';
    const click = vi.fn();
    healthButton.addEventListener('click', click);
    document.body.appendChild(healthButton);
    strip.el.querySelector('.status-strip-detail').click();
    expect(click).toHaveBeenCalledOnce();
  });
});

describe('StatusStrip – visibility and collapse', () => {
  it('hides the strip when showStatusStrip is false', () => {
    strip = setup({ showStatusStrip: false });
    expect(strip.el.classList.contains('hidden')).toBe(true);
  });

  it('collapses the metrics and persists the choice', async () => {
    strip = setup();
    await vi.waitFor(() => expect(strip.el.querySelector('[data-value="cpu"]').textContent).toBe('13%'));
    const metrics = strip.el.querySelector('.status-strip-metrics');
    expect(metrics.classList.contains('hidden')).toBe(false);
    strip.el.querySelector('.status-strip-toggle').click();
    expect(metrics.classList.contains('hidden')).toBe(true);
    expect(store.getSettings().statusStripCollapsed).toBe(true);
    strip.el.querySelector('.status-strip-toggle').click();
    expect(metrics.classList.contains('hidden')).toBe(false);
    expect(store.getSettings().statusStripCollapsed).toBe(false);
  });
});
