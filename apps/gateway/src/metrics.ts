import {
  Counter,
  Gauge,
  Histogram,
  Registry,
  collectDefaultMetrics,
} from 'prom-client';
import type { DecisionRecord, Health, BreakerState } from '@gateway/shared';
import type { FinalizedRequest } from './lifecycle.js';

/** Latency buckets in seconds, from sub-millisecond overhead to long generations. */
const LATENCY_BUCKETS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120,
];
const OVERHEAD_BUCKETS = [
  0.00005, 0.0001, 0.00025, 0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.1,
];

const HEALTH: Record<Health, number> = {
  unhealthy: 0,
  draining: 0,
  degraded: 1,
  healthy: 2,
};
const CIRCUIT: Record<BreakerState, number> = {
  closed: 0,
  half_open: 1,
  open: 2,
};

export type Stage = 'auth' | 'ratelimit' | 'analyze' | 'select' | 'route';
export type Limit =
  | 'requests'
  | 'tokens'
  | 'concurrency'
  | 'global'
  | 'event_loop';

/** Live values read at scrape time, from whichever generation is current. */
export interface MetricsSource {
  workers(): Array<{
    id: string;
    inFlight: number;
    health: Health;
    breaker: BreakerState;
  }>;
  queueDepths(): Map<string, number>;
  /** Known label values: anything else is reported as "other". */
  models(): ReadonlySet<string>;
  eventLoopDelaySeconds(): number;
}

const ROUTES = new Set(['/v1/chat/completions', '/v1/models']);

/**
 * The gateway's Prometheus inventory. Labels are bounded: request IDs, key IDs
 * and request text never become labels, and model labels outside the
 * configured catalogue collapse to "other".
 */
export class GatewayMetrics {
  readonly registry = new Registry();
  private source?: MetricsSource;

  readonly requests = new Counter({
    name: 'gateway_requests_total',
    help: 'Finished API requests',
    labelNames: ['route', 'status', 'model', 'priority', 'cache', 'strategy'],
    registers: [this.registry],
  });
  readonly duration = new Histogram({
    name: 'gateway_request_duration_seconds',
    help: 'End-to-end request duration',
    labelNames: ['route', 'model'],
    buckets: LATENCY_BUCKETS,
    registers: [this.registry],
  });
  readonly ttft = new Histogram({
    name: 'gateway_ttft_seconds',
    help: 'Time to first streamed event',
    labelNames: ['model', 'worker'],
    buckets: LATENCY_BUCKETS,
    registers: [this.registry],
  });
  readonly upstream = new Histogram({
    name: 'gateway_upstream_duration_seconds',
    help: 'Duration of one upstream attempt',
    labelNames: ['worker'],
    buckets: LATENCY_BUCKETS,
    registers: [this.registry],
  });
  readonly overhead = new Histogram({
    name: 'gateway_routing_overhead_seconds',
    help: 'Gateway processing time per pipeline stage (queue wait excluded)',
    labelNames: ['stage'],
    buckets: OVERHEAD_BUCKETS,
    registers: [this.registry],
  });
  readonly retries = new Counter({
    name: 'gateway_retries_total',
    help: 'Upstream attempts retried, by failure kind',
    labelNames: ['reason'],
    registers: [this.registry],
  });
  readonly failovers = new Counter({
    name: 'gateway_failovers_total',
    help: 'Moves to another worker or (auto only) a lower-ranked model',
    labelNames: ['kind'],
    registers: [this.registry],
  });
  readonly streamInterrupted = new Counter({
    name: 'gateway_stream_interrupted_total',
    help: 'Streams that failed after the response started',
    labelNames: ['worker'],
    registers: [this.registry],
  });
  readonly rateLimited = new Counter({
    name: 'gateway_rate_limited_total',
    help: 'Admission rejections by limit',
    labelNames: ['limit'],
    registers: [this.registry],
  });
  readonly cacheEvents = new Counter({
    name: 'gateway_cache_events_total',
    help: 'Response cache lookups and stores',
    labelNames: ['result'],
    registers: [this.registry],
  });
  readonly coalesced = new Counter({
    name: 'gateway_coalesced_requests_total',
    help: 'Requests that joined an identical in-flight execution',
    registers: [this.registry],
  });
  readonly queueWait = new Histogram({
    name: 'gateway_queue_wait_seconds',
    help: 'Time spent waiting for worker capacity',
    labelNames: ['model'],
    buckets: LATENCY_BUCKETS,
    registers: [this.registry],
  });
  readonly modelSelection = new Counter({
    name: 'gateway_model_selection_total',
    help: 'Automatic model selections by task, priority and chosen model',
    labelNames: ['task', 'priority', 'model'],
    registers: [this.registry],
  });
  readonly tokens = new Counter({
    name: 'gateway_tokens_total',
    help: 'Upstream tokens; cache hits and coalesced followers are not counted again',
    labelNames: ['direction', 'model'],
    registers: [this.registry],
  });

  constructor(options: { defaultMetrics?: boolean } = {}) {
    // Gauge collect() callbacks bind `this` to the gauge, so capture accessors here.
    const workers = () => this.source?.workers() ?? [];
    const queueDepths = () => this.source?.queueDepths() ?? new Map();
    const label = (model: string) => this.model(model);
    const loopDelay = () => this.source?.eventLoopDelaySeconds() ?? 0;
    new Gauge({
      name: 'gateway_inflight_requests',
      help: 'Upstream requests in flight per worker',
      labelNames: ['worker'],
      registers: [this.registry],
      collect() {
        this.reset();
        for (const worker of workers())
          this.set({ worker: worker.id }, worker.inFlight);
      },
    });
    new Gauge({
      name: 'gateway_worker_health',
      help: 'Worker health: 0 unhealthy or draining, 1 degraded, 2 healthy',
      labelNames: ['worker'],
      registers: [this.registry],
      collect() {
        this.reset();
        for (const worker of workers())
          this.set({ worker: worker.id }, HEALTH[worker.health]);
      },
    });
    new Gauge({
      name: 'gateway_circuit_state',
      help: 'Circuit breaker: 0 closed, 1 half_open, 2 open',
      labelNames: ['worker'],
      registers: [this.registry],
      collect() {
        this.reset();
        for (const worker of workers())
          this.set({ worker: worker.id }, CIRCUIT[worker.breaker]);
      },
    });
    new Gauge({
      name: 'gateway_queue_depth',
      help: 'Requests waiting for worker capacity per model',
      labelNames: ['model'],
      registers: [this.registry],
      collect() {
        this.reset();
        for (const [model, depth] of queueDepths())
          this.set({ model: label(model) }, depth);
      },
    });
    new Gauge({
      name: 'gateway_event_loop_delay_seconds',
      help: 'p99 event-loop delay over the last sampling interval (drives load shedding)',
      registers: [this.registry],
      collect() {
        this.set(loopDelay());
      },
    });
    // Includes nodejs_eventloop_lag_seconds, heap, GC and process metrics.
    if (options.defaultMetrics !== false)
      collectDefaultMetrics({ register: this.registry });
  }

  attach(source: MetricsSource) {
    this.source = source;
  }

  /** Bound a model label to the configured catalogue. */
  model(model: string | undefined) {
    if (!model) return 'none';
    return model === 'auto' || this.source?.models().has(model)
      ? model
      : 'other';
  }

  route(route: string | undefined) {
    return route && ROUTES.has(route) ? route : 'other';
  }

  observeStage(stage: Stage, seconds: number) {
    this.overhead.observe({ stage }, seconds);
  }

  /** Called once per finished request from the lifecycle finalizer. */
  recordRequest(result: FinalizedRequest) {
    const decision: Partial<DecisionRecord> = result.decision ?? {};
    const route = this.route(decision.route);
    const model = this.model(decision.modelSelected);
    this.requests.inc({
      route,
      status: String(result.statusCode),
      model,
      priority: decision.priority ?? 'none',
      cache: decision.cache ?? 'bypass',
      strategy: decision.strategy ?? 'none',
    });
    this.duration.observe({ route, model }, result.durationMs / 1000);
    if (result.ttftMs !== undefined && decision.workerId)
      this.ttft.observe(
        { model, worker: decision.workerId },
        result.ttftMs / 1000,
      );
    if (decision.coalesced) this.coalesced.inc();
    // Physical upstream tokens: count each execution once.
    if (decision.cache !== 'hit' && !decision.coalesced && result.usage) {
      for (const [direction, field] of [
        ['prompt', 'prompt_tokens'],
        ['completion', 'completion_tokens'],
      ] as const) {
        const value = result.usage[field];
        if (
          typeof value === 'number' &&
          Number.isSafeInteger(value) &&
          value > 0
        )
          this.tokens.inc({ direction, model }, value);
      }
    }
  }

  async render() {
    return {
      contentType: this.registry.contentType,
      body: await this.registry.metrics(),
    };
  }
}
