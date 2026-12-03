import { describe, expect, it } from 'vitest';
import type { Principal } from './auth.js';
import { GatewayError } from './errors.js';
import { Admission, MemoryRateLimitStore } from './ratelimit.js';

function setup(limits = { rpm: 60, tpm: 600, maxConcurrent: 2 }, global = 10) {
  let now = 0;
  const store = new MemoryRateLimitStore(() => now);
  const admission = new Admission(global, store);
  const principal: Principal = {
    keyId: 'team',
    roles: new Set(['client']),
    limits,
  };
  return {
    store,
    admission,
    principal,
    advance: (ms: number) => (now += ms),
  };
}
function rejection(fn: () => unknown) {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(GatewayError);
    return error as GatewayError;
  }
  throw new Error('Expected a rejection');
}

describe('MemoryRateLimitStore', () => {
  it('refills continuously over one minute and caps at capacity', () => {
    const { store, advance } = setup();
    const limit = { capacity: 60 };
    expect(store.take('k', limit, 60)).toMatchObject({
      ok: true,
      remaining: 0,
    });
    expect(store.take('k', limit, 1)).toEqual({
      ok: false,
      remaining: 0,
      retryAfterMs: 1000,
    });
    advance(30_000);
    expect(store.take('k', limit, 30)).toMatchObject({
      ok: true,
      remaining: 0,
    });
    advance(10 * 60_000);
    expect(store.take('k', limit, 0)).toMatchObject({ remaining: 60 });
  });

  it('reports an infinite wait for a cost above capacity', () => {
    const { store } = setup();
    expect(store.take('k', { capacity: 10 }, 11)).toMatchObject({
      ok: false,
      retryAfterMs: Infinity,
    });
  });

  it('records debt from unconditional debits and repays it by refill', () => {
    const { store, advance } = setup();
    const limit = { capacity: 60 };
    expect(store.adjust('k', limit, -90)).toBe(0);
    expect(store.take('k', limit, 1)).toMatchObject({
      ok: false,
      retryAfterMs: 31_000,
    });
    advance(31_000);
    expect(store.take('k', limit, 1).ok).toBe(true);
  });

  it('bounds concurrency and forgets idle keys', () => {
    const { store } = setup();
    expect(store.acquire('k', 1)).toBe(true);
    expect(store.acquire('k', 1)).toBe(false);
    store.release('k');
    expect(store.concurrency('k')).toBe(0);
    expect(store.acquire('k', 1)).toBe(true);
  });
});

describe('Admission', () => {
  it('checks concurrency before requests and leaves no residue on rejection', () => {
    const { admission, principal, store } = setup({
      rpm: 1,
      tpm: 100,
      maxConcurrent: 1,
    });
    const first = admission.admit(principal);
    const busy = rejection(() => admission.admit(principal));
    expect(busy.statusCode).toBe(429);
    expect(busy.message).toMatch(/Concurrent/);
    first.settle({ dispatched: false });
    // The request bucket is now empty: the concurrency slot must be released.
    const limited = rejection(() => admission.admit(principal));
    expect(limited.message).toMatch(/Request rate/);
    expect(limited.headers['retry-after']).toBe('60');
    expect(store.concurrency('team')).toBe(0);
    expect(admission.inFlight).toBe(0);
  });

  it('rolls back the request, concurrency and global slots when tokens are rejected', () => {
    const { admission, principal, store } = setup({
      rpm: 2,
      tpm: 100,
      maxConcurrent: 5,
    });
    const holder = admission.admit(principal);
    holder.reserveTokens(80);
    const ticket = admission.admit(principal);
    const error = rejection(() => ticket.reserveTokens(50));
    expect(error.statusCode).toBe(429);
    expect(error.type).toBe('tokens');
    expect(error.headers).toMatchObject({
      'x-ratelimit-remaining-requests': '0',
      'x-ratelimit-remaining-tokens': '20',
      'retry-after': '18',
    });
    expect(admission.inFlight).toBe(1);
    expect(store.concurrency('team')).toBe(1);
    // The refunded request can be used again.
    expect(store.take('team:rpm', { capacity: 2 }, 1).ok).toBe(true);
    ticket.settle({ usedTokens: 1, dispatched: true }); // no-op after rollback
    expect(store.take('team:tpm', { capacity: 100 }, 0).remaining).toBe(20);
  });

  it('rejects a reservation larger than the bucket as too large, not retryable', () => {
    const { admission, principal } = setup();
    const ticket = admission.admit(principal);
    const error = rejection(() => ticket.reserveTokens(601));
    expect(error.statusCode).toBe(413);
    expect(error.code).toBe('request_too_large');
    expect(admission.inFlight).toBe(0);
  });

  it('refunds unused tokens and records excess usage exactly once', () => {
    const { admission, principal, store } = setup();
    const tpm = () => store.take('team:tpm', { capacity: 600 }, 0).remaining;
    const under = admission.admit(principal);
    under.reserveTokens(200);
    expect(under.headers()['x-ratelimit-remaining-tokens']).toBe('400');
    under.settle({ usedTokens: 50, dispatched: true });
    under.settle({ usedTokens: 0, dispatched: true });
    expect(tpm()).toBe(550);
    const over = admission.admit(principal);
    over.reserveTokens(100);
    over.settle({ usedTokens: 700, dispatched: true });
    expect(tpm()).toBe(0); // 550 - 700 leaves a debt of 150
    expect(store.take('team:tpm', { capacity: 600 }, 1).retryAfterMs).toBe(
      15_100,
    );
  });

  it('keeps the estimate when usage is unknown after dispatch, refunds it otherwise', () => {
    const { admission, principal, store } = setup();
    const tpm = () => store.take('team:tpm', { capacity: 600 }, 0).remaining;
    const aborted = admission.admit(principal);
    aborted.reserveTokens(100);
    aborted.settle({ dispatched: true });
    expect(tpm()).toBe(500);
    const rejected = admission.admit(principal);
    rejected.reserveTokens(100);
    rejected.settle({ dispatched: false });
    expect(tpm()).toBe(500);
  });

  it('charges a request but no tokens when no reservation is made (cache hit)', () => {
    const { admission, principal, store } = setup();
    const hit = admission.admit(principal);
    hit.settle({ usedTokens: 40, dispatched: false });
    expect(store.take('team:rpm', { capacity: 60 }, 0).remaining).toBe(59);
    expect(store.take('team:tpm', { capacity: 600 }, 0).remaining).toBe(600);
    expect(admission.inFlight).toBe(0);
  });

  it('sheds above the global in-flight cap before touching key quotas', () => {
    const { admission, principal, store } = setup(undefined, 1);
    const open: Principal = { keyId: 'anonymous', roles: new Set() };
    const first = admission.admit(open);
    const shed = rejection(() => admission.admit(principal));
    expect(shed).toMatchObject({ statusCode: 503, code: 'gateway_overloaded' });
    expect(shed.headers['retry-after']).toBe('1');
    expect(store.take('team:rpm', { capacity: 60 }, 0).remaining).toBe(60);
    first.settle({ dispatched: false });
    admission.admit(principal).rollback();
    expect(admission.inFlight).toBe(0);
    expect(store.take('team:rpm', { capacity: 60 }, 0).remaining).toBe(60);
  });
});
