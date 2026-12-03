import { performance } from 'node:perf_hooks';
import type { Principal } from './auth.js';
import { GatewayError } from './errors.js';

/** A bucket holding `capacity` units that refills fully over one minute. */
export interface BucketLimit {
  capacity: number;
}
export interface TakeResult {
  ok: boolean;
  /** Whole units left after this call (never negative). */
  remaining: number;
  /** Time until `cost` would fit; Infinity when cost exceeds capacity. */
  retryAfterMs: number;
}

/**
 * Per-key quota state. Each call is atomic with respect to other calls.
 * The in-memory store is synchronous; a shared (Redis) store is deferred work
 * and would need an asynchronous variant of this interface.
 */
export interface RateLimitStore {
  take(key: string, limit: BucketLimit, cost: number): TakeResult;
  /** Unconditional credit (> 0) or debit (< 0). Debits may leave a debt. */
  adjust(key: string, limit: BucketLimit, delta: number): number;
  acquire(key: string, max: number): boolean;
  release(key: string): void;
}

const MINUTE_MS = 60_000;

export class MemoryRateLimitStore implements RateLimitStore {
  private readonly buckets = new Map<string, { level: number; at: number }>();
  private readonly concurrent = new Map<string, number>();

  constructor(private readonly now: () => number = () => performance.now()) {}

  private bucket(key: string, limit: BucketLimit) {
    const now = this.now();
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { level: limit.capacity, at: now };
      this.buckets.set(key, bucket);
    } else {
      const refill = ((now - bucket.at) * limit.capacity) / MINUTE_MS;
      bucket.level = Math.min(
        limit.capacity,
        bucket.level + Math.max(0, refill),
      );
      bucket.at = now;
    }
    return bucket;
  }

  take(key: string, limit: BucketLimit, cost: number): TakeResult {
    const bucket = this.bucket(key, limit);
    if (bucket.level >= cost) {
      bucket.level -= cost;
      return { ok: true, remaining: Math.floor(bucket.level), retryAfterMs: 0 };
    }
    return {
      ok: false,
      remaining: Math.max(0, Math.floor(bucket.level)),
      retryAfterMs:
        cost > limit.capacity
          ? Infinity
          : Math.ceil(((cost - bucket.level) * MINUTE_MS) / limit.capacity),
    };
  }

  adjust(key: string, limit: BucketLimit, delta: number) {
    const bucket = this.bucket(key, limit);
    bucket.level = Math.min(limit.capacity, bucket.level + delta);
    return Math.max(0, Math.floor(bucket.level));
  }

  acquire(key: string, max: number) {
    const current = this.concurrent.get(key) ?? 0;
    if (current >= max) return false;
    this.concurrent.set(key, current + 1);
    return true;
  }

  release(key: string) {
    const current = this.concurrent.get(key) ?? 0;
    if (current <= 1) this.concurrent.delete(key);
    else this.concurrent.set(key, current - 1);
  }

  concurrency(key: string) {
    return this.concurrent.get(key) ?? 0;
  }
}

function limited(
  message: string,
  retryAfterMs: number,
  headers: Record<string, string>,
  type: 'requests' | 'tokens' = 'requests',
) {
  return new GatewayError(429, 'rate_limit_exceeded', message, type, {
    ...headers,
    'retry-after': String(Math.max(1, Math.ceil(retryAfterMs / 1000))),
  });
}

export interface Settlement {
  /** Actual upstream token usage, when the response reported it. */
  usedTokens?: number;
  /** True once a worker was engaged; unknown usage then keeps the estimate. */
  dispatched: boolean;
}

/**
 * One client request's admission. It holds a global in-flight slot, a key
 * concurrency slot, one request and (after a cache miss) a token reservation.
 * Rollback and settlement are idempotent and mutually exclusive.
 */
export class AdmissionTicket {
  private reservedTokens = 0;
  private reserved = false;
  private remainingRequests?: number;
  private remainingTokens?: number;
  private closed = false;

  constructor(
    private readonly owner: Admission,
    private readonly principal: Principal,
    private readonly holdsConcurrency: boolean,
    private readonly requestTaken: boolean,
    remainingRequests?: number,
  ) {
    this.remainingRequests = remainingRequests;
  }

  get tokens() {
    return this.reservedTokens;
  }

  headers(): Record<string, string> {
    const headers: Record<string, string> = {};
    if (this.remainingRequests !== undefined)
      headers['x-ratelimit-remaining-requests'] = String(
        this.remainingRequests,
      );
    if (this.remainingTokens !== undefined)
      headers['x-ratelimit-remaining-tokens'] = String(this.remainingTokens);
    return headers;
  }

  /** Report the token balance without reserving anything (cache hits). */
  observeTokens() {
    const limits = this.principal.limits;
    if (this.closed || !limits) return;
    this.remainingTokens = this.owner.store.take(
      `${this.principal.keyId}:tpm`,
      { capacity: limits.tpm },
      0,
    ).remaining;
  }

  /** Reserve estimated tokens. Call only after a cache miss. */
  reserveTokens(estimate: number) {
    const limits = this.principal.limits;
    if (this.closed || !limits) return;
    const cost = Math.max(0, Math.ceil(estimate));
    const result = this.owner.store.take(
      `${this.principal.keyId}:tpm`,
      { capacity: limits.tpm },
      cost,
    );
    this.remainingTokens = result.remaining;
    if (result.ok) {
      this.reservedTokens = cost;
      this.reserved = true;
      return;
    }
    const headers = this.headers();
    this.rollback();
    this.owner.onReject?.('tokens');
    if (result.retryAfterMs === Infinity)
      throw new GatewayError(
        413,
        'request_too_large',
        `Estimated tokens (${cost}) exceed this key's limit of ${limits.tpm} tokens per minute`,
      );
    throw limited(
      'Token rate limit exceeded',
      result.retryAfterMs,
      headers,
      'tokens',
    );
  }

  /** Undo every admission effect, as if the request had never been admitted. */
  rollback() {
    if (this.closed) return;
    this.closed = true;
    const limits = this.principal.limits;
    if (limits && this.requestTaken)
      this.owner.store.adjust(
        `${this.principal.keyId}:rpm`,
        { capacity: limits.rpm },
        1,
      );
    if (limits && this.reservedTokens)
      this.owner.store.adjust(
        `${this.principal.keyId}:tpm`,
        { capacity: limits.tpm },
        this.reservedTokens,
      );
    this.reservedTokens = 0;
    this.releaseSlots();
  }

  /** Reconcile once: refund unused tokens, record excess usage as debt. */
  settle({ usedTokens, dispatched }: Settlement) {
    if (this.closed) return;
    this.closed = true;
    const limits = this.principal.limits;
    // Requests that never reserved tokens (early errors, cache hits) cost none.
    if (limits && this.reserved) {
      const delta =
        usedTokens !== undefined
          ? this.reservedTokens - usedTokens
          : dispatched
            ? 0 // Usage unknown after dispatch: keep the conservative estimate.
            : this.reservedTokens;
      if (delta)
        this.owner.store.adjust(
          `${this.principal.keyId}:tpm`,
          { capacity: limits.tpm },
          delta,
        );
    }
    this.releaseSlots();
  }

  private releaseSlots() {
    if (this.holdsConcurrency) this.owner.store.release(this.principal.keyId);
    this.owner.releaseGlobal();
  }
}

export type AdmissionLimit =
  | 'requests'
  | 'tokens'
  | 'concurrency'
  | 'global'
  | 'event_loop';

export class Admission {
  private global = 0;

  /** Returns true while the event loop is overloaded and new work should be shed. */
  shed?: () => boolean;
  /** Observes every admission rejection, for metrics. */
  onReject?: (limit: AdmissionLimit) => void;

  constructor(
    /** Mutable: a configuration reload can raise or lower the cap. */
    public maxGlobalInFlight: number,
    readonly store: RateLimitStore = new MemoryRateLimitStore(),
  ) {}

  get inFlight() {
    return this.global;
  }

  /** @internal Called by tickets only. */
  releaseGlobal() {
    this.global--;
  }

  /** Check global shedding, then key concurrency, then the request bucket. */
  admit(principal: Principal): AdmissionTicket {
    if (this.shed?.()) {
      this.onReject?.('event_loop');
      throw new GatewayError(
        503,
        'gateway_overloaded',
        'Gateway event loop is overloaded',
        'server_error',
        { 'retry-after': '1' },
      );
    }
    if (this.global >= this.maxGlobalInFlight) {
      this.onReject?.('global');
      throw new GatewayError(
        503,
        'gateway_overloaded',
        'Gateway is at its global in-flight limit',
        'server_error',
        { 'retry-after': '1' },
      );
    }
    const limits = principal.limits;
    if (!limits) {
      this.global++;
      return new AdmissionTicket(this, principal, false, false);
    }
    if (!this.store.acquire(principal.keyId, limits.maxConcurrent)) {
      this.onReject?.('concurrency');
      throw limited('Concurrent request limit exceeded', 1000, {});
    }
    const requests = this.store.take(
      `${principal.keyId}:rpm`,
      { capacity: limits.rpm },
      1,
    );
    if (!requests.ok) {
      this.store.release(principal.keyId);
      this.onReject?.('requests');
      throw limited('Request rate limit exceeded', requests.retryAfterMs, {
        'x-ratelimit-remaining-requests': String(requests.remaining),
      });
    }
    this.global++;
    return new AdmissionTicket(this, principal, true, true, requests.remaining);
  }
}
