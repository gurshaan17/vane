import type { WorkerState } from '@gateway/shared';
import type { ResolvedConfig } from './config.js';
import { createWorkerAdapter, type WorkerAdapter } from './adapter.js';
import { CircuitBreaker, type BreakerAdmission } from './breaker.js';

export interface WorkerEntry {
  readonly config: ResolvedConfig['workers'][number];
  readonly adapter: WorkerAdapter;
  readonly state: WorkerState;
}
interface ProbeState {
  failures: number;
  successes: number;
  observed: boolean;
  latencySamples: number;
  ttftSamples: number;
  modelObservations: Map<string, ModelObservation>;
  outcomes: Array<{ at: number; failed: boolean }>;
  timer?: NodeJS.Timeout;
  controller?: AbortController;
  pending?: Promise<void>;
}
export interface WorkerOutcome {
  failed?: boolean;
  cancelled?: boolean;
  latencyMs: number;
  ttftMs?: number;
  generation?: { ttftMs: number; tokensPerSec: number };
}

interface ModelObservation {
  count: number;
  ttftMs: number;
  tokensPerSec: number;
}

/** Owns worker resources and observations; routing algorithms consume eligible entries later. */
export class WorkerRegistry {
  readonly entries = new Map<string, WorkerEntry>();
  private readonly probes = new Map<string, ProbeState>();
  private readonly breakers = new Map<string, CircuitBreaker>();
  private readonly listeners = new Set<
    (models: string[], stopped: boolean) => void
  >();
  /** Worker ID → canonical model → wall-clock time the upstream 429 pause ends. */
  private readonly cooldowns = new Map<string, Map<string, number>>();
  private stopped = false;
  private started = false;
  private closing?: Promise<void>;

  constructor(
    private readonly config: ResolvedConfig,
    factory: (worker: ResolvedConfig['workers'][number]) => WorkerAdapter = (
      worker,
    ) => createWorkerAdapter(worker, config.resilience),
    private readonly random = Math.random,
    clock: () => number = Date.now,
  ) {
    for (const worker of config.workers) {
      const entry: WorkerEntry = {
        config: structuredClone(worker),
        adapter: factory(worker),
        state: {
          id: worker.id,
          health: 'unhealthy',
          breaker: 'closed',
          inFlight: 0,
          ewmaLatencyMs: 0,
          ewmaTtftMs: 0,
          recentErrorRate: 0,
          sampleCount: 0,
          loadedModels: new Set(),
          lastProbeAt: 0,
        },
      };
      this.entries.set(worker.id, entry);
      this.breakers.set(
        worker.id,
        new CircuitBreaker(config.resilience.breaker, clock, (state) => {
          entry.state.breaker = state;
        }),
      );
      this.probes.set(worker.id, {
        failures: 0,
        successes: 0,
        observed: false,
        latencySamples: 0,
        ttftSamples: 0,
        modelObservations: new Map(),
        outcomes: [],
      });
    }
  }

  get breakerAdmission(): BreakerAdmission {
    return {
      canAdmit: (entry) => this.breakers.get(entry.config.id)!.canAdmit(),
      admit: (entry) => this.breakers.get(entry.config.id)!.admit(),
    };
  }

  subscribe(listener: (models: string[], stopped: boolean) => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private changed(entry: WorkerEntry) {
    const models = Object.keys(entry.config.models);
    for (const listener of this.listeners) listener(models, this.stopped);
  }

  async start() {
    if (this.started || this.stopped) return;
    this.started = true;
    await Promise.all([...this.entries.keys()].map((id) => this.probe(id)));
  }

  private refresh(entry: WorkerEntry, probe: ProbeState) {
    const now = Date.now();
    probe.outcomes = probe.outcomes
      .filter((outcome) => now - outcome.at < 60000)
      .slice(-50);
    entry.state.recentErrorRate = probe.outcomes.length
      ? probe.outcomes.filter((outcome) => outcome.failed).length /
        probe.outcomes.length
      : 0;
  }

  eligible(model?: string) {
    if (this.stopped) return [];
    return [...this.entries.values()].filter((entry) => {
      this.refresh(entry, this.probes.get(entry.config.id)!);
      const state = entry.state;
      return (
        (state.health === 'healthy' || state.health === 'degraded') &&
        (model
          ? Object.hasOwn(entry.config.models, model) &&
            state.loadedModels.has(entry.config.models[model])
          : Object.values(entry.config.models).some((name) =>
              state.loadedModels.has(name),
            ))
      );
    });
  }

  /** Pause one model on one worker after an upstream 429; other models keep serving. */
  coolDown(id: string, model: string, ms: number) {
    let models = this.cooldowns.get(id);
    if (!models) this.cooldowns.set(id, (models = new Map()));
    models.set(model, Math.max(models.get(model) ?? 0, Date.now() + ms));
  }

  coolingDown(entry: WorkerEntry, model: string) {
    const models = this.cooldowns.get(entry.config.id);
    const until = models?.get(model);
    if (until === undefined) return false;
    if (until > Date.now()) return true;
    models!.delete(model);
    return false;
  }

  /**
   * Milliseconds until the model can be tried again when every worker that
   * would otherwise serve it is paused; undefined if one is free or none serves it.
   */
  cooldownRemaining(model: string) {
    const serving = this.eligible(model);
    if (!serving.length || serving.some((e) => !this.coolingDown(e, model)))
      return undefined;
    const now = Date.now();
    return Math.min(
      ...serving.map(
        (entry) => this.cooldowns.get(entry.config.id)!.get(model)! - now,
      ),
    );
  }

  /** Active pauses for the admin plane. */
  rateLimitedModels(entry: WorkerEntry) {
    const active = Object.keys(entry.config.models).filter((model) =>
      this.coolingDown(entry, model),
    );
    return active.length
      ? Object.fromEntries(
          active.map((model) => [
            model,
            this.cooldowns.get(entry.config.id)!.get(model)!,
          ]),
        )
      : undefined;
  }

  get ready() {
    return this.eligible().length > 0;
  }

  probe(id: string): Promise<void> {
    const entry = this.entries.get(id)!;
    const probe = this.probes.get(id)!;
    if (this.stopped || entry.state.health === 'draining')
      return Promise.resolve();
    if (probe.pending) return probe.pending;
    clearTimeout(probe.timer);
    probe.pending = this.runProbe(entry, probe).finally(() => {
      probe.pending = undefined;
      if (!this.stopped && entry.state.health !== 'draining') {
        probe.timer = setTimeout(
          () => {
            void this.probe(id);
          },
          Math.max(1, this.probeInterval(entry) * (0.9 + this.random() * 0.2)),
        );
        probe.timer.unref();
      }
    });
    return probe.pending;
  }

  /**
   * A slower per-worker cadence applies only while the worker serves: an
   * unhealthy one is re-probed at the global interval, so one slow probe
   * (e.g. at startup) does not keep a hosted API out of rotation for minutes.
   */
  private probeInterval(entry: WorkerEntry) {
    const interval = this.health(entry).probeIntervalMs;
    return entry.state.health === 'unhealthy'
      ? Math.min(interval, this.config.health.probeIntervalMs)
      : interval;
  }

  /** Global health settings with this worker's overrides applied. */
  private health(entry: WorkerEntry) {
    return { ...this.config.health, ...entry.config.health };
  }

  private async runProbe(entry: WorkerEntry, probe: ProbeState) {
    const controller = new AbortController();
    probe.controller = controller;
    const timer = setTimeout(
      () => controller.abort(new Error('Worker probe timed out')),
      this.health(entry).probeTimeoutMs,
    );
    timer.unref();
    try {
      const { adapter } = entry;
      // Backends without a health route answer both from one listing call.
      const [health, models] = adapter.probe
        ? await adapter
            .probe(controller.signal)
            .then((result) => [result, result.models] as const)
        : await Promise.all([
            adapter.health(controller.signal),
            adapter.listModels(controller.signal),
          ]);
      controller.signal.throwIfAborted();
      if (!health.ok) throw new Error('Worker health probe failed');
      // Metrics are optional; absent or malformed metrics never invalidate a healthy model probe.
      let queueDepth: number | undefined;
      try {
        queueDepth = (await entry.adapter.metrics?.(controller.signal))
          ?.queueDepth;
      } catch {
        /* Optional endpoint. */
      }
      if (this.stopped || entry.state.health === 'draining') return;
      entry.state.loadedModels = new Set(models);
      entry.state.queueDepth = queueDepth;
      this.refresh(entry, probe);
      probe.failures = 0;
      probe.successes++;
      const slow = health.latencyMs > this.health(entry).degradedLatencyMs;
      const errors =
        entry.state.recentErrorRate > this.config.health.degradedErrorRate;
      if (
        !probe.observed ||
        entry.state.health !== 'unhealthy' ||
        probe.successes >= this.config.health.recoverAfterSuccesses
      )
        entry.state.health =
          slow || errors || entry.state.health === 'unhealthy'
            ? 'degraded'
            : 'healthy';
      probe.observed = true;
    } catch {
      controller.abort();
      if (this.stopped || entry.state.health === 'draining') return;
      probe.observed = true;
      probe.successes = 0;
      probe.failures++;
      if (
        probe.failures >= this.config.health.unhealthyAfterFailures ||
        entry.state.health === 'unhealthy'
      ) {
        entry.state.health = 'unhealthy';
        entry.state.loadedModels.clear();
      } else entry.state.health = 'degraded';
      entry.state.queueDepth = undefined;
    } finally {
      clearTimeout(timer);
      // Cancels sibling requests if one branch failed before the others finished.
      controller.abort();
      probe.controller = undefined;
      entry.state.lastProbeAt = Date.now();
      this.changed(entry);
    }
  }

  modelPerformance(model: string, eligible: readonly WorkerEntry[]) {
    let count = 0;
    let ttftMs = 0;
    let tokensPerSec = 0;
    for (const entry of eligible) {
      const observation = this.probes
        .get(entry.config.id)
        ?.modelObservations.get(model);
      if (!observation) continue;
      count += observation.count;
      const weight = observation.count / count;
      ttftMs += weight * (observation.ttftMs - ttftMs);
      tokensPerSec += weight * (observation.tokensPerSec - tokensPerSec);
    }
    if (count >= 20) return { ttftMs, tokensPerSec };
  }

  reserve(entry: WorkerEntry, model?: string) {
    const state = entry.state;
    const probe = this.probes.get(entry.config.id)!;
    const breaker = this.breakers.get(entry.config.id)!;
    state.inFlight++;
    let released = false;
    return (outcome: WorkerOutcome) => {
      if (released) return;
      released = true;
      state.inFlight--;
      breaker.record(outcome);
      this.changed(entry);
      if (outcome.cancelled) return;
      const alpha = this.config.health.ewmaAlpha;
      if (model && outcome.generation && !outcome.failed) {
        const previous = probe.modelObservations.get(model);
        const { ttftMs, tokensPerSec } = outcome.generation;
        probe.modelObservations.set(
          model,
          previous
            ? {
                count: previous.count + 1,
                ttftMs: previous.ttftMs + alpha * (ttftMs - previous.ttftMs),
                tokensPerSec:
                  previous.tokensPerSec +
                  alpha * (tokensPerSec - previous.tokensPerSec),
              }
            : { count: 1, ttftMs, tokensPerSec },
        );
      }
      probe.outcomes.push({ at: Date.now(), failed: outcome.failed === true });
      this.refresh(entry, probe);
      state.sampleCount++;
      state.ewmaLatencyMs = probe.latencySamples++
        ? alpha * outcome.latencyMs + (1 - alpha) * state.ewmaLatencyMs
        : outcome.latencyMs;
      if (outcome.ttftMs !== undefined)
        state.ewmaTtftMs = probe.ttftSamples++
          ? alpha * outcome.ttftMs + (1 - alpha) * state.ewmaTtftMs
          : outcome.ttftMs;
      if (
        state.health === 'healthy' &&
        state.recentErrorRate > this.config.health.degradedErrorRate
      )
        state.health = 'degraded';
    };
  }

  drain(id: string) {
    const entry = this.entries.get(id)!;
    const probe = this.probes.get(id)!;
    entry.state.health = 'draining';
    clearTimeout(probe.timer);
    probe.controller?.abort();
    this.changed(entry);
  }

  stop() {
    this.stopped = true;
    for (const id of this.entries.keys()) this.drain(id);
  }

  close(): Promise<void> {
    if (!this.closing) {
      this.stop();
      this.closing = (async () => {
        await Promise.all(
          [...this.probes.values()].map((probe) => probe.pending),
        );
        await Promise.all(
          [...this.entries.values()].map((entry) => entry.adapter.close()),
        );
      })();
    }
    return this.closing;
  }
}
