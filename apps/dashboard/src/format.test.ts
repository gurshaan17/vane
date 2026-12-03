import { describe, expect, it } from 'vitest';
import {
  DASH,
  ago,
  bytes,
  count,
  duration,
  ms,
  niceTicks,
  percent,
  rate,
} from './format.js';

describe('format', () => {
  it('formats values and missing values', () => {
    expect(count(1284)).toBe('1,284');
    expect(count(12_900)).toBe('12.9K');
    expect(count(null)).toBe(DASH);
    expect(ms(0.42)).toBe('0.4 ms');
    expect(ms(0)).toBe('0 ms');
    expect(ms(5)).toBe('5 ms');
    expect(ms(245.6)).toBe('246 ms');
    expect(ms(1234)).toBe('1.23 s');
    expect(ms(undefined)).toBe(DASH);
    expect(percent(0)).toBe('0%');
    expect(percent(0.0004)).toBe('<0.1%');
    expect(percent(0.034)).toBe('3.4%');
    expect(percent(0.5)).toBe('50%');
    expect(percent(null)).toBe(DASH);
    expect(rate(0)).toBe('0');
    expect(rate(3.456)).toBe('3.46');
    expect(rate(42)).toBe('42');
    expect(bytes(512)).toBe('512 B');
    expect(bytes(1536)).toBe('1.5 KB');
    expect(duration(59_000)).toBe('59s');
    expect(duration(3_725_000)).toBe('1h 2m');
    expect(duration(90_000_000)).toBe('1d 1h');
    expect(ago(1000, 1500)).toBe('just now');
    expect(ago(0, 65_000)).toBe('1m 5s ago');
  });

  it('builds clean axis ticks that cover the maximum', () => {
    expect(niceTicks(0)).toEqual([0, 1]);
    expect(niceTicks(87)).toEqual([0, 25, 50, 75, 100]);
    expect(niceTicks(1)).toEqual([0, 0.25, 0.5, 0.75, 1]);
    expect(niceTicks(0.03)).toEqual([0, 0.01, 0.02, 0.03]);
    for (const max of [0.7, 3, 13, 999, 12_345]) {
      const ticks = niceTicks(max);
      expect(ticks[0]).toBe(0);
      expect(ticks.at(-1)).toBeGreaterThanOrEqual(max);
      expect(ticks.length).toBeLessThanOrEqual(7);
    }
  });
});
