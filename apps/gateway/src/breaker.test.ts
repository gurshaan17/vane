import { afterEach, expect, it } from 'vitest';
import type { GatewayRequest, RouteContext } from '@gateway/shared';
import { CircuitBreaker, type BreakerSettings } from './breaker.js';
import { loadConfig } from './config.js';
import { WorkerRegistry } from './registry.js';
import { WorkerRouter } from './router.js';

const settings: BreakerSettings = {
  consecutiveFailures: 5,
  errorRate: 0.5,
  minRequests: 20,
  windowMs: 30000,
  openMs: 10000,
  maxOpenMs: 60000,
  halfOpenMax: 2,
};

function clock() {
  let now = 0;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function open(breaker: CircuitBreaker) {
  for (let i = 0; i < settings.consecutiveFailures; i++)
    breaker.record({ failed: true });
  expect(breaker.state).toBe('open');
}

const registries: WorkerRegistry[] = [];
afterEach(async () => {
  await Promise.all(registries.splice(0).map((registry) => registry.close()));
});

it('trips on consecutive failures, ignores cancellations, and resets on success', () => {
  const time = clock();
  const breaker = new CircuitBreaker(settings, time.now);
  for (let i = 0; i < 4; i++) breaker.record({ failed: true });
  for (let i = 0; i < 5; i++) breaker.record({ cancelled: true });
  expect(breaker.state).toBe('closed');
  breaker.record({ failed: true });
  expect(breaker.state).toBe('open');
  expect(breaker.canAdmit()).toBe(false);

  const recovered = new CircuitBreaker(settings, time.now);
  for (let i = 0; i < 4; i++) recovered.record({ failed: true });
  recovered.record({ failed: false });
  for (let i = 0; i < 4; i++) recovered.record({ failed: true });
  expect(recovered.state).toBe('closed');
  recovered.record({ failed: true });
  expect(recovered.state).toBe('open');
});

it('trips on the rolling error rate once the minimum sample count is reached', () => {
  const time = clock();
  const breaker = new CircuitBreaker(settings, time.now);
  for (let i = 0; i < 10; i++) {
    breaker.record({ failed: true });
    breaker.record({});
  }
  expect(breaker.state).toBe('open');

  const pruned = new CircuitBreaker(settings, time.now);
  for (let i = 0; i < 9; i++) {
    pruned.record({ failed: true });
    pruned.record({});
  }
  expect(pruned.state).toBe('closed');
  time.advance(settings.windowMs + 1);
  pruned.record({ failed: true });
  pruned.record({});
  expect(pruned.state).toBe('closed');
});

it('opens for a doubling backoff, caps it, and resets after recovery', () => {
  const time = clock();
  const breaker = new CircuitBreaker(settings, time.now);
  open(breaker);

  time.advance(settings.openMs - 1);
  expect(breaker.canAdmit()).toBe(false);
  time.advance(1);
  expect(breaker.canAdmit()).toBe(true);
  expect(breaker.admit()).toBe(true);
  expect(breaker.state).toBe('half_open');
  breaker.record({ failed: true });

  time.advance(settings.openMs * 2 - 1);
  expect(breaker.canAdmit()).toBe(false);
  time.advance(1);
  expect(breaker.admit()).toBe(true);
  breaker.record({ failed: true });

  time.advance(settings.openMs * 4);
  expect(breaker.admit()).toBe(true);
  breaker.record({ failed: true });

  time.advance(settings.maxOpenMs);
  expect(breaker.admit()).toBe(true);
  breaker.record({});
  breaker.record({});
  expect(breaker.state).toBe('closed');

  open(breaker);
  time.advance(settings.openMs - 1);
  expect(breaker.canAdmit()).toBe(false);
});

it('bounds half-open trials and releases seats on every outcome', () => {
  const time = clock();
  const breaker = new CircuitBreaker(settings, time.now);
  open(breaker);
  time.advance(settings.openMs);

  expect(breaker.admit()).toBe(true);
  expect(breaker.admit()).toBe(true);
  expect(breaker.admit()).toBe(false);

  breaker.record({ cancelled: true });
  expect(breaker.state).toBe('half_open');
  expect(breaker.admit()).toBe(true);

  breaker.record({});
  expect(breaker.state).toBe('half_open');
  breaker.record({ cancelled: true });
  expect(breaker.admit()).toBe(true);
  breaker.record({});
  expect(breaker.state).toBe('closed');
});

it('reopens on any half-open failure and ignores late trial outcomes', () => {
  const time = clock();
  const breaker = new CircuitBreaker(settings, time.now);
  open(breaker);
  time.advance(settings.openMs);
  expect(breaker.admit()).toBe(true);
  expect(breaker.admit()).toBe(true);

  breaker.record({ failed: true });
  expect(breaker.state).toBe('open');
  breaker.record({});
  breaker.record({ failed: true });
  expect(breaker.state).toBe('open');
  expect(breaker.canAdmit()).toBe(false);
});

it('keeps open workers out of ordinary routing and limits half-open trials', async () => {
  const time = clock();
  const config = await loadConfig('config/gateway.yaml', {});
  const template = config.workers[0];
  config.workers = ['w0', 'w1'].map((id) => ({ ...template, id }));
  const registry = new WorkerRegistry(
    config,
    () => ({
      health: async () => ({ ok: true, latencyMs: 1 }),
      listModels: async () => ['mock-model'],
      chat: async () => ({ statusCode: 200, body: {} }),
      chatStream: async () => {
        throw new Error('Unused');
      },
      close: async () => {},
    }),
    () => 0,
    time.now,
  );
  registries.push(registry);
  await registry.start();
  const router = new WorkerRouter(registry, () => 0, registry.breakerAdmission);
  const w0 = registry.entries.get('w0')!;
  const w1 = registry.entries.get('w1')!;
  for (let i = 0; i < settings.consecutiveFailures; i++)
    registry.reserve(w0)({ failed: true, latencyMs: 1 });
  expect(w0.state.breaker).toBe('open');
  expect(w0.state.health).not.toBe('unhealthy');

  const request: GatewayRequest = {
    id: 'test',
    keyId: 'anonymous',
    endpoint: 'chat',
    body: {},
    model: 'mock-model',
    stream: false,
    priority: 'balanced',
    signal: new AbortController().signal,
    deadlineAt: Date.now() + 10000,
  };
  const ctx: RouteContext = {
    request,
    model: 'mock-model',
    triedWorkerIds: new Set(),
    attempt: 1,
  };
  for (let i = 0; i < 10; i++) {
    const result = router.select(ctx, 'round_robin');
    expect(result.entry).toBe(w1);
    result.release({ latencyMs: 1 });
  }

  time.advance(settings.openMs);
  const trials: Array<ReturnType<WorkerRouter['select']>> = [];
  for (let i = 0; i < 8; i++) {
    const result = router.select(ctx, 'round_robin');
    if (result.entry === w0) trials.push(result);
    else result.release({ latencyMs: 1 });
  }
  expect(trials).toHaveLength(settings.halfOpenMax);
  expect(w0.state.breaker).toBe('half_open');
  for (const trial of trials) trial.release({ latencyMs: 1 });
  expect(w0.state.breaker).toBe('closed');

  const reached = Array.from({ length: 4 }, () => {
    const result = router.select(ctx, 'round_robin');
    result.release({ latencyMs: 1 });
    return result.entry;
  });
  expect(reached).toContain(w0);
});
