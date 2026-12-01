import { describe, it, expect, vi } from 'vitest';
import { copyToClipboard } from '../src/clipboard.js';

describe('copyToClipboard', () => {
  it('uses the modern API when available', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

    expect(await copyToClipboard('hello')).toBe(true);
    expect(writeText).toHaveBeenCalledWith('hello');
  });

  it('falls back to execCommand in insecure contexts (plain HTTP)', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    const exec = vi.fn().mockReturnValue(true);
    document.execCommand = exec;

    expect(await copyToClipboard('world')).toBe(true);
    expect(exec).toHaveBeenCalledWith('copy');
  });

  it('falls back when the modern API rejects', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
      configurable: true,
    });
    const exec = vi.fn().mockReturnValue(true);
    document.execCommand = exec;

    expect(await copyToClipboard('fallback')).toBe(true);
    expect(exec).toHaveBeenCalledWith('copy');
  });

  it('returns false when both paths fail', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    document.execCommand = vi.fn().mockReturnValue(false);

    expect(await copyToClipboard('nope')).toBe(false);
  });

  it('returns false for empty input without touching the clipboard', async () => {
    const writeText = vi.fn();
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

    expect(await copyToClipboard('')).toBe(false);
    expect(writeText).not.toHaveBeenCalled();
  });
});
