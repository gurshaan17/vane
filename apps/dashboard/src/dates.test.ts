import { describe, expect, it } from 'vitest';
import { since } from './dates.js';

describe('relative dates', () => {
  const now = Date.parse('2026-12-09T12:00:00Z');
  it('reads naturally for recent times', () => {
    expect(since(null, now)).toBe('Never');
    expect(since('2026-12-09T11:59:30Z', now)).toBe('Just now');
    expect(since('2026-12-09T11:55:00Z', now)).toBe('5 min ago');
    expect(since('2026-12-09T09:00:00Z', now)).toBe('3 h ago');
    expect(since('2026-12-07T12:00:00Z', now)).toBe('2 d ago');
    expect(since('2026-11-01T12:00:00Z', now)).toMatch(/2026/);
  });
});
