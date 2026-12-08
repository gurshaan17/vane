import { describe, expect, it } from 'vitest';
import { AttemptLimiter } from './limiter.js';
import { TtlCache } from './ttl-cache.js';

describe('attempt limiter', () => {
  it('allows up to the limit per window, then reports the wait', () => {
    let now = 0;
    const limiter = new AttemptLimiter(100, () => now);
    for (let i = 0; i < 3; i++) expect(limiter.hit('a', 3, 1000)).toBe(0);
    expect(limiter.hit('a', 3, 1000)).toBe(1000);
    expect(limiter.hit('b', 3, 1000)).toBe(0);
    now = 400;
    expect(limiter.blocked('a', 3)).toBe(600);
    now = 1000;
    expect(limiter.blocked('a', 3)).toBe(0);
    expect(limiter.hit('a', 3, 1000)).toBe(0);
  });
  it('can be reset and stays within its size bound', () => {
    const limiter = new AttemptLimiter(2, () => 0);
    limiter.hit('a', 1, 1000);
    expect(limiter.blocked('a', 1)).toBe(1000);
    limiter.reset('a');
    expect(limiter.blocked('a', 1)).toBe(0);
    for (const key of ['x', 'y', 'z']) limiter.hit(key, 1, 1000);
    // The oldest window was dropped to make room.
    expect(limiter.blocked('x', 1)).toBe(0);
    expect(limiter.blocked('z', 1)).toBe(1000);
  });
});

describe('TTL cache', () => {
  it('expires entries and evicts the oldest when full', () => {
    let now = 0;
    const cache = new TtlCache<number>(100, 2, () => now);
    cache.set('a', 1);
    cache.set('b', 2, 50);
    now = 60;
    expect(cache.get('a')).toBe(1);
    expect(cache.get('b')).toBeUndefined();
    cache.set('c', 3);
    cache.set('d', 4);
    expect(cache.get('a')).toBeUndefined();
    cache.deleteWhere((value) => value === 4);
    expect(cache.get('d')).toBeUndefined();
    expect(cache.get('c')).toBe(3);
  });
});
