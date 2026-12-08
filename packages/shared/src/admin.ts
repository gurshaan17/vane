import type {
  BreakerState,
  Capability,
  DecisionRecord,
  Health,
  Task,
} from './contracts.js';

/** Transport shapes served by the admin listener and read by the dashboard. */

export interface Percentiles {
  p50: number;
  p95: number;
  p99: number;
}

export interface AdminWorker {
  id: string;
  backend: string;
  baseUrl: string;
  /** Canonical model IDs this worker is configured to serve. */
  models: string[];
  /** Canonical model IDs the last probe found loaded. */
  loadedModels: string[];
  health: Health;
  breaker: BreakerState;
  inFlight: number;
  maxConcurrency: number;
  queueDepth?: number;
  ewmaLatencyMs: number;
  ewmaTtftMs: number;
  recentErrorRate: number;
  sampleCount: number;
  /** Canonical model IDs paused after an upstream 429, with wall-clock resume times. */
  rateLimitedModels?: Record<string, number>;
  /** Wall-clock time of the last probe, or null before the first one. */
  lastProbeAt: number | null;
}

export interface AdminModel {
  id: string;
  aliases: string[];
  capabilities: Capability[];
  contextWindow: number;
  qualitySource: 'placeholder' | 'evaluation';
  quality: Partial<Record<Task, number>>;
  costPer1kTokens?: number;
  /** Provider list price in USD per million tokens, before markup. */
  pricing?: { inputPer1M: number; outputPer1M: number };
  baseline: { ttftMs: number; tokensPerSec: number };
  /** Live estimate once enough samples exist; otherwise null and the baseline applies. */
  live: { ttftMs: number; tokensPerSec: number } | null;
  eligibleWorkers: string[];
}

export interface AdminDecisions {
  decisions: DecisionRecord[];
  /** Capacity of the bounded history. */
  capacity: number;
}

export interface AdminStats {
  at: number;
  uptimeMs: number;
  configVersion: number;
  /** Requests currently admitted by the gateway. */
  inFlight: number;
  window: {
    seconds: number;
    requests: number;
    ratePerSec: number;
    /** Share of finished requests with a 5xx status. */
    errorRate: number;
    cancelled: number;
    latencyMs: Percentiles | null;
    ttftMs: Percentiles | null;
    /** Share of cache-eligible requests served from the cache. */
    cacheHitRate: number | null;
    coalesced: number;
    models: Record<string, { requests: number; errors: number }>;
  };
  totals: {
    requests: number;
    errors: number;
    cacheHits: number;
    coalesced: number;
  };
  cache: { entries: number; bytes: number };
  workers: AdminWorker[];
  /** Event-loop delay over the last sampling interval. */
  eventLoopDelayMs: { p50: number; p99: number; max: number };
}

export interface AdminReloadResult {
  version: number;
  previousVersion: number;
  /** Top-level configuration sections that changed. */
  changed: string[];
  loadedAt: number;
}
