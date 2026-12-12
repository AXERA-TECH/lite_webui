import { describe, it, expect } from 'vitest';
import {
  createStreamProgress,
  applyServerTimings,
  noteClientChunk,
  snapshotProgress,
} from '../src/stream-progress.js';

describe('stream progress – server per-token timings', () => {
  it('derives rolling and instantaneous decode speed from cumulative counters', () => {
    const p = createStreamProgress(0);
    applyServerTimings(p, { prompt_ms: 36.9, prompt_per_second: 730, predicted_n: 1, predicted_ms: 0 }, 10);
    applyServerTimings(p, { prompt_ms: 36.9, prompt_per_second: 730, predicted_n: 2, predicted_ms: 10 }, 20);
    applyServerTimings(p, { prompt_ms: 36.9, prompt_per_second: 730, predicted_n: 3, predicted_ms: 17.2 }, 30);
    applyServerTimings(p, { prompt_ms: 36.9, prompt_per_second: 730, predicted_n: 4, predicted_ms: 24.6 }, 40);

    const snap = snapshotProgress(p, 40);
    expect(snap.source).toBe('server');
    expect(snap.ttftMs).toBe(36.9);
    expect(snap.prefillTps).toBe(730);
    expect(snap.completionTokens).toBe(4);
    // rolling: 3 tokens over 24.6 ms
    expect(snap.decodeTps).toBeCloseTo((3 / 24.6) * 1000, 5);
    // instantaneous: last 3 samples → 2 tokens over 14.6 ms
    expect(snap.instantMs).toBeCloseTo(14.6 / 2, 5);
    expect(snap.instantTps).toBeCloseTo((2 / 14.6) * 1000, 5);
  });

  it('is server-sourced as soon as the first timed chunk arrives', () => {
    const p = createStreamProgress(0);
    applyServerTimings(p, { prompt_ms: 35, prompt_per_second: 450, predicted_n: 1, predicted_ms: 0 }, 5);
    const snap = snapshotProgress(p, 5);
    expect(snap.source).toBe('server');
    expect(snap.decodeTps).toBeNull();
    expect(snap.instantMs).toBeNull();
    expect(snap.completionTokens).toBe(1);
  });

  it('handles multi-token chunks (speculative decoding / MTP)', () => {
    const p = createStreamProgress(0);
    applyServerTimings(p, { predicted_n: 1, predicted_ms: 0 }, 1);
    applyServerTimings(p, { predicted_n: 4, predicted_ms: 20 }, 2); // 3 tokens in one chunk
    applyServerTimings(p, { predicted_n: 7, predicted_ms: 40 }, 3);

    const snap = snapshotProgress(p, 3);
    expect(snap.decodeTps).toBeCloseTo((6 / 40) * 1000, 5);
    expect(snap.instantMs).toBeCloseTo(20 / 3, 5);
    expect(snap.completionTokens).toBe(7);
  });

  it('ignores the duplicate timings chunk that carries final usage', () => {
    const p = createStreamProgress(0);
    applyServerTimings(p, { predicted_n: 1, predicted_ms: 0 }, 1);
    applyServerTimings(p, { predicted_n: 2, predicted_ms: 10 }, 2);
    applyServerTimings(p, { predicted_n: 2, predicted_ms: 10 }, 3);

    expect(p.server.samples).toHaveLength(2);
    const snap = snapshotProgress(p, 3);
    expect(snap.decodeTps).toBeCloseTo(100, 5);
  });

  it('starts over when the cumulative counters go backwards', () => {
    const p = createStreamProgress(0);
    applyServerTimings(p, { predicted_n: 1, predicted_ms: 0 }, 1);
    applyServerTimings(p, { predicted_n: 2, predicted_ms: 10 }, 2);
    applyServerTimings(p, { predicted_n: 1, predicted_ms: 0.5 }, 3);

    expect(p.server.samples).toHaveLength(1);
    expect(snapshotProgress(p, 3).completionTokens).toBe(1);
  });

  it('keeps the sample window bounded on long generations', () => {
    const p = createStreamProgress(0);
    for (let i = 1; i <= 200; i += 1) {
      applyServerTimings(p, { predicted_n: i, predicted_ms: i * 8 }, i);
    }
    expect(p.server.samples.length).toBeLessThanOrEqual(64);
  });
});

describe('stream progress – client-side fallback', () => {
  it('estimates speed from chunk arrival times when no timings are reported', () => {
    const p = createStreamProgress(0);
    noteClientChunk(p, 100);
    noteClientChunk(p, 150);
    noteClientChunk(p, 200);

    const snap = snapshotProgress(p, 200);
    expect(snap.source).toBe('client');
    expect(snap.ttftMs).toBe(100);
    expect(snap.completionTokens).toBe(3);
    expect(snap.decodeTps).toBeCloseTo(20, 5); // 2 chunks over 100 ms
    expect(snap.instantMs).toBeNull();
  });

  it('reports no speed before the second chunk', () => {
    const p = createStreamProgress(0);
    noteClientChunk(p, 100);
    const snap = snapshotProgress(p, 100);
    expect(snap.source).toBe('client');
    expect(snap.decodeTps).toBeNull();
    expect(snap.completionTokens).toBe(1);
  });
});
