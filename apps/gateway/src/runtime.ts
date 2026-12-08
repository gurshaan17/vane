import type { AdminReloadResult } from '@gateway/shared';
import type { ResolvedConfig } from './config.js';
import { Authenticator } from './auth.js';
import { createWorkerDispatch } from './dispatch.js';
import { GatewayError } from './errors.js';
import type { FinalizedRequest } from './lifecycle.js';
import { Admission, type RateLimitStore } from './ratelimit.js';
import {
  MemoryCacheStore,
  canonicalJson,
  sha256,
  type CacheStore,
} from './cache.js';
import { DecisionLog, RequestStats } from './stats.js';
import { GatewayMetrics } from './metrics.js';
import { Telemetry } from './tracing.js';
import { LoopMonitor } from './loop.js';
import { Database } from './db.js';
import { AccountService } from './accounts/service.js';
import type { AccountStore } from './accounts/store.js';
import { MongoAccountStore } from './accounts/mongo-store.js';
import { BillingService } from './billing/service.js';

export type WorkerDispatch = ReturnType<typeof createWorkerDispatch>;

/**
 * One validated configuration with the resources built from it. A request
 * captures the generation current at arrival and uses it until it finishes.
 */
export interface Generation {
  readonly version: number;
  readonly config: ResolvedConfig;
  readonly authenticator: Authenticator;
  readonly dispatch: WorkerDispatch;
  readonly modelIds: ReadonlySet<string>;
  /** Fingerprint of the model catalogue; part of every cache key. */
  readonly cacheRevision: string;
  readonly loadedAt: number;
  /** Requests still using this generation. */
  leases: number;
  retired: boolean;
  closed?: Promise<void>;
  retireTimer?: NodeJS.Timeout;
}

/**
 * Settings bound to listeners, process-wide services or store backends. A
 * reload that changes any of them is rejected: they require a restart.
 */
const RESTART_ONLY: ReadonlyArray<readonly string[]> = [
  ['server'],
  ['logging'],
  ['observability'],
  ['rateLimit', 'store'],
  ['rateLimit', 'failMode'],
  ['cache', 'store'],
  ['database'],
  ['accounts'],
];

const at = (config: unknown, path: readonly string[]) =>
  path.reduce<unknown>(
    (value, key) => (value as Record<string, unknown> | undefined)?.[key],
    config,
  );
/** Deep equality on configuration values; optional sections may be undefined. */
const same = (a: unknown, b: unknown) =>
  a === b ||
  (a !== undefined && b !== undefined && canonicalJson(a) === canonicalJson(b));

/** Cache limits that size the store; changing them rebuilds it. */
const cacheLimits = (config: ResolvedConfig) => ({
  maxEntries: config.cache.maxEntries,
  maxEntryBytes: config.cache.maxEntryBytes,
  maxTotalBytes: config.cache.maxTotalBytes,
  ttlMs: config.cache.ttlSeconds * 1000,
});

export interface RuntimeOptions {
  rateLimitStore?: RateLimitStore;
  cacheStore?: CacheStore;
  /** Re-reads and validates the configuration source for reloads. */
  loadConfig?: () => Promise<ResolvedConfig>;
  /** Defaults to Prometheus metrics plus OTLP tracing when configured. */
  telemetry?: Telemetry;
  /** Defaults to a monitor using limits.maxEventLoopLagMs. */
  loop?: LoopMonitor;
  /** Defaults to a connection built from the database section, when present. */
  database?: Database;
  /** Account persistence override (tests use the in-memory store, with no database). */
  accountStore?: AccountStore;
  log?: {
    info(object: unknown, message: string): void;
    warn?(object: unknown, message: string): void;
    error(object: unknown, message: string): void;
  };
}

/**
 * Owns the active configuration generation and the state that outlives
 * reloads: admission counters, quota buckets, the response cache, decision
 * history and statistics.
 */
export class Runtime {
  current: Generation;
  private readonly generations = new Set<Generation>();
  private reloading = false;
  private closing?: Promise<void>;
  private cacheInjected: boolean;
  readonly admission: Admission;
  cache: CacheStore;
  readonly decisions: DecisionLog;
  readonly stats = new RequestStats();
  readonly telemetry: Telemetry;
  readonly loop: LoopMonitor;
  /** Present when the configuration has a database section. */
  readonly database?: Database;
  /** Present when the configuration has an accounts section. */
  readonly accounts?: AccountService;
  /** Charges accounts for requests; present with accounts. */
  readonly billing?: BillingService;

  constructor(
    config: ResolvedConfig,
    private readonly options: RuntimeOptions = {},
  ) {
    for (const [path, value] of [
      ['rateLimit.store', config.rateLimit.store],
      ['cache.store', config.cache.store],
    ])
      if (value !== 'memory')
        throw new Error(
          `${path}: only the memory store is implemented; Redis is deferred work`,
        );
    this.admission = new Admission(
      config.limits.maxGlobalInFlight,
      options.rateLimitStore,
    );
    this.database =
      options.database ??
      (config.database && !options.accountStore
        ? new Database({
            uri: config.database.uri,
            name: config.database.name,
            connectTimeoutMs: config.database.connectTimeoutMs,
          })
        : undefined);
    const store =
      options.accountStore ??
      (this.database && new MongoAccountStore(this.database.db));
    if (config.accounts && store) {
      this.accounts = new AccountService(store, config.accounts);
      const log = options.log;
      this.billing = new BillingService(
        store,
        {
          error: (object, message) => log?.error(object, message),
          warn: (object, message) =>
            (log?.warn ?? log?.error)?.call(log, object, message),
        },
        // Requests end by their deadline, so an older hold is abandoned.
        Math.max(600_000, 2 * config.server.defaultTimeoutMs),
      );
    }
    this.cacheInjected = options.cacheStore !== undefined;
    this.cache =
      options.cacheStore ?? new MemoryCacheStore(cacheLimits(config));
    this.decisions = new DecisionLog(config.observability.decisionBuffer);
    this.telemetry =
      options.telemetry ??
      new Telemetry(new GatewayMetrics(), {
        otlpEndpoint: config.observability.otlpEndpoint,
      });
    this.loop =
      options.loop ?? new LoopMonitor(config.limits.maxEventLoopLagMs);
    const metrics = this.telemetry.metrics;
    this.admission.shed = () => this.loop.overloaded;
    this.admission.onReject = (limit) => metrics.rateLimited.inc({ limit });
    metrics.attach({
      workers: () =>
        [...this.current.dispatch.registry.entries.values()].map(
          ({ config: worker, state }) => ({
            id: worker.id,
            inFlight: state.inFlight,
            health: state.health,
            breaker: state.breaker,
          }),
        ),
      queueDepths: () => this.current.dispatch.queue.depths(),
      models: () => this.current.modelIds,
      eventLoopDelaySeconds: () => this.loop.delay.p99 / 1000,
    });
    this.current = this.build(config, 1);
  }

  get metrics() {
    return this.telemetry.metrics;
  }

  private build(config: ResolvedConfig, version: number): Generation {
    const generation: Generation = {
      version,
      config,
      authenticator: new Authenticator(config.auth.keys, {
        // With accounts, callers without a key are refused rather than served openly.
        closed: config.accounts !== undefined,
      }),
      dispatch: createWorkerDispatch(config, this.telemetry),
      modelIds: new Set(config.models.map((model) => model.id)),
      cacheRevision: sha256(canonicalJson(config.models)).slice(0, 16),
      loadedAt: Date.now(),
      leases: 0,
      retired: false,
    };
    this.generations.add(generation);
    return generation;
  }

  /**
   * Connect the database, then probe the first generation's workers, before
   * the public listener opens.
   */
  async start() {
    this.loop.start();
    await this.database?.start();
    this.billing?.start();
    await this.current.dispatch.registry.start();
  }

  /** Take a lease on the current generation for one request. */
  acquire(): Generation {
    const generation = this.current;
    generation.leases++;
    return generation;
  }

  release(generation: Generation) {
    generation.leases--;
    if (generation.retired && generation.leases <= 0) this.retire(generation);
  }

  /** Record a finished request for the admin history and statistics. */
  record(result: FinalizedRequest) {
    try {
      if (result.decision) this.decisions.push(result.decision);
      this.stats.record(result);
      this.metrics.recordRequest(result);
    } catch (error) {
      // Observability must never prevent request cleanup.
      this.options.log?.error({ err: error }, 'failed to record request');
    }
  }

  /** Generations still holding resources, current first. */
  get live() {
    return [...this.generations].sort((a, b) => b.version - a.version);
  }

  /**
   * Re-read, validate and build a replacement, then swap it in atomically.
   * Any failure leaves the active generation untouched.
   */
  async reload(): Promise<AdminReloadResult> {
    if (!this.options.loadConfig)
      throw new GatewayError(
        501,
        'reload_unavailable',
        'This gateway has no configuration source to reload from',
      );
    if (this.closing)
      throw new GatewayError(
        503,
        'shutting_down',
        'Gateway is shutting down',
        'server_error',
      );
    if (this.reloading)
      throw new GatewayError(
        409,
        'reload_in_progress',
        'A configuration reload is already running',
      );
    this.reloading = true;
    let next: Generation | undefined;
    try {
      let config: ResolvedConfig;
      try {
        config = await this.options.loadConfig();
      } catch (error) {
        throw invalid((error as Error)?.message ?? String(error));
      }
      const previous = this.current;
      const restart = RESTART_ONLY.filter(
        (path) => !same(at(previous.config, path), at(config, path)),
      ).map((path) => path.join('.'));
      if (restart.length)
        throw invalid(
          `These settings require a restart and cannot be reloaded: ${restart.join(', ')}`,
        );
      try {
        next = this.build(config, previous.version + 1);
      } catch (error) {
        throw invalid((error as Error)?.message ?? String(error));
      }
      // Probe the replacement workers so the swap does not cost readiness.
      await next.dispatch.registry.start();
      if (this.closing)
        throw new GatewayError(
          503,
          'shutting_down',
          'Gateway is shutting down',
          'server_error',
        );
      const changed = Object.keys({ ...previous.config, ...config }).filter(
        (key) =>
          !same(
            (previous.config as Record<string, unknown>)[key],
            (config as Record<string, unknown>)[key],
          ),
      );
      // Activation: synchronous from here, so no request sees a half-swapped state.
      this.current = next;
      next = undefined;
      this.admission.maxGlobalInFlight = config.limits.maxGlobalInFlight;
      this.loop.thresholdMs = config.limits.maxEventLoopLagMs;
      if (
        !this.cacheInjected &&
        !same(cacheLimits(previous.config), cacheLimits(config))
      )
        this.cache = new MemoryCacheStore(cacheLimits(config));
      else if (changed.includes('models') || changed.includes('auth'))
        // Conservative: permissions or the catalogue changed, so drop reuse.
        this.cache.clear();
      previous.retired = true;
      if (previous.leases <= 0) this.retire(previous);
      else {
        previous.retireTimer = setTimeout(
          () => this.retire(previous),
          previous.config.server.shutdownGraceMs,
        );
        previous.retireTimer.unref();
      }
      const result = {
        version: this.current.version,
        previousVersion: previous.version,
        changed,
        loadedAt: this.current.loadedAt,
      };
      this.options.log?.info(result, 'configuration reloaded');
      return result;
    } catch (error) {
      this.options.log?.error(
        { err: error },
        'configuration reload rejected; keeping the active configuration',
      );
      throw error;
    } finally {
      if (next) {
        this.generations.delete(next);
        await next.dispatch.close();
      }
      this.reloading = false;
    }
  }

  /** Close a retired generation's pools and probes once (bounded by its timer). */
  private retire(generation: Generation) {
    clearTimeout(generation.retireTimer);
    generation.closed ??= generation.dispatch.close().finally(() => {
      this.generations.delete(generation);
    });
  }

  /** Stop routing on every generation (public listener is closing). */
  stop() {
    for (const generation of this.generations)
      generation.dispatch.registry.stop();
  }

  close() {
    this.closing ??= (async () => {
      this.loop.stop();
      await Promise.all(
        [...this.generations].map((generation) => {
          this.retire(generation);
          return generation.closed;
        }),
      );
      // Settlements in flight write to the database, so they finish first.
      await this.billing?.drain();
      await this.database?.close();
      // Flush buffered spans last, so spans from the final requests are exported.
      await this.telemetry.shutdown();
    })();
    return this.closing;
  }
}

function invalid(message: string) {
  return new GatewayError(400, 'invalid_config', message);
}
