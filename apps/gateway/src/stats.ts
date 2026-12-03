import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import type { AdminStats, DecisionRecord, Percentiles } from '@gateway/shared';
import type { FinalizedRequest } from './lifecycle.js';

/** Fixed-capacity ring of the most recent decision records. */
export class DecisionLog {
  private items: DecisionRecord[] = [];
  private next = 0;

  constructor(readonly capacity: number) {}

  push(decision: DecisionRecord) {
    if (this.items.length < this.capacity) this.items.push(decision);
    else this.items[this.next] = decision;
    this.next = (this.next + 1) % this.capacity;
  }

  /** Newest first. */
  recent(limit = this.capacity): DecisionRecord[] {
    const ordered =
      this.items.length < this.capacity
        ? this.items.slice()
        : [...this.items.slice(this.next), ...this.items.slice(0, this.next)];
    return ordered.reverse().slice(0, Math.max(0, limit));
  }
}

interface Sample {
  at: number;
  status: number;
  outcome: FinalizedRequest['outcome'];
  latencyMs: number;
  ttftMs?: number;
  model?: string;
  cache?: DecisionRecord['cache'];
  coalesced: boolean;
}

export function percentiles(values: number[]): Percentiles | null {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const at = (q: number) =>
    sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99) };
}

const WINDOW_MS = 60_000;
/** Hard cap so a request flood cannot grow the window without bound. */
const MAX_SAMPLES = 50_000;

/**
 * Rolling request statistics fed by the lifecycle finalizer. Totals are
 * cumulative since start; window figures cover the last minute.
 */
export class RequestStats {
  private samples: Sample[] = [];
  private head = 0;
  readonly totals = { requests: 0, errors: 0, cacheHits: 0, coalesced: 0 };
  private readonly startedAt = performance.now();
  private readonly loop = monitorEventLoopDelay({ resolution: 10 });
  private loopSnapshot = { p50: 0, p99: 0, max: 0 };
  private loopTimer: NodeJS.Timeout;

  constructor(
    private readonly now: () => number = () => Date.now(),
    loopIntervalMs = 5000,
  ) {
    this.loop.enable();
    this.loopTimer = setInterval(() => this.sampleLoop(), loopIntervalMs);
    this.loopTimer.unref();
  }

  record(result: FinalizedRequest) {
    const decision = result.decision;
    const error = result.statusCode >= 500;
    this.totals.requests++;
    if (error) this.totals.errors++;
    if (decision?.cache === 'hit') this.totals.cacheHits++;
    if (decision?.coalesced) this.totals.coalesced++;
    this.samples.push({
      at: this.now(),
      status: result.statusCode,
      outcome: result.outcome,
      latencyMs: result.durationMs,
      ttftMs: result.ttftMs,
      model: decision?.modelSelected,
      cache: decision?.cache,
      coalesced: decision?.coalesced ?? false,
    });
    if (this.samples.length - this.head > MAX_SAMPLES) this.head++;
    this.compact();
  }

  private compact() {
    const cutoff = this.now() - WINDOW_MS;
    while (
      this.head < this.samples.length &&
      this.samples[this.head].at < cutoff
    )
      this.head++;
    // Reclaim the consumed prefix occasionally rather than shifting per sample.
    if (this.head > 1024 && this.head * 2 > this.samples.length) {
      this.samples = this.samples.slice(this.head);
      this.head = 0;
    }
  }

  private sampleLoop() {
    const ms = (ns: number) => Math.round(ns / 1e4) / 100;
    this.loopSnapshot = {
      p50: ms(this.loop.percentile(50)),
      p99: ms(this.loop.percentile(99)),
      max: ms(this.loop.max),
    };
    this.loop.reset();
  }

  window(): Omit<AdminStats['window'], never> {
    this.compact();
    const window = this.samples.slice(this.head);
    const finished = window.filter((sample) => sample.outcome !== 'cancelled');
    const eligible = window.filter(
      (sample) => sample.cache === 'hit' || sample.cache === 'miss',
    );
    const models: AdminStats['window']['models'] = {};
    for (const sample of window) {
      if (!sample.model) continue;
      const entry = (models[sample.model] ??= { requests: 0, errors: 0 });
      entry.requests++;
      if (sample.status >= 500) entry.errors++;
    }
    return {
      seconds: WINDOW_MS / 1000,
      requests: window.length,
      ratePerSec: window.length / (WINDOW_MS / 1000),
      errorRate: finished.length
        ? finished.filter((sample) => sample.status >= 500).length /
          finished.length
        : 0,
      cancelled: window.length - finished.length,
      latencyMs: percentiles(finished.map((sample) => sample.latencyMs)),
      ttftMs: percentiles(
        window.flatMap((sample) =>
          sample.ttftMs === undefined ? [] : [sample.ttftMs],
        ),
      ),
      cacheHitRate: eligible.length
        ? eligible.filter((sample) => sample.cache === 'hit').length /
          eligible.length
        : null,
      coalesced: window.filter((sample) => sample.coalesced).length,
      models,
    };
  }

  get uptimeMs() {
    return Math.round(performance.now() - this.startedAt);
  }

  get eventLoopDelayMs() {
    return this.loopSnapshot;
  }

  close() {
    clearInterval(this.loopTimer);
    this.loop.disable();
  }
}
