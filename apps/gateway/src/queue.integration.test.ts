import Fastify from 'fastify';
import type { GatewayRequest } from '@gateway/shared';
import { afterEach, expect, it, vi } from 'vitest';
import { loadConfig } from './config.js';
import { createApp } from './app.js';
import { createWorkerDispatch } from './dispatch.js';
import { GatewayError } from './errors.js';

const closers: Array<() => Promise<unknown>> = [];
const drains: Array<() => void> = [];
afterEach(async () => {
  for (const drain of drains.splice(0)) drain();
  for (const close of closers.splice(0).reverse()) await close();
});

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function heldWorker() {
  const arrivals: string[] = [];
  const gates: Array<() => void> = [];
  let active = 0;
  let maxActive = 0;
  const worker = Fastify();
  worker.get('/health', async () => ({ ok: true }));
  worker.get('/v1/models', async () => ({ data: [{ id: 'mock-model' }] }));
  worker.post('/v1/chat/completions', async (request) => {
    const body = request.body as { messages: Array<{ content: string }> };
    arrivals.push(body.messages.at(-1)!.content);
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise<void>((resolve) =>
      gates.push(() => {
        active--;
        resolve();
      }),
    );
    return { choices: [], model: 'mock-model' };
  });
  const baseUrl = await worker.listen({ port: 0, host: '127.0.0.1' });
  closers.push(() => worker.close());
  drains.push(() => {
    while (gates.length) gates.shift()!();
  });
  return {
    baseUrl,
    arrivals,
    get maxActive() {
      return maxActive;
    },
    release() {
      const gate = gates.shift();
      if (!gate) throw new Error('No pending worker request');
      gate();
    },
  };
}

async function appFixture(options: {
  queueTimeoutMs: number;
  maxQueue?: number;
}) {
  const worker = await heldWorker();
  const config = await loadConfig('config/gateway.yaml', {});
  config.logging.level = 'silent';
  config.routing.strategy = 'round_robin';
  config.routing.queueTimeoutMs = options.queueTimeoutMs;
  config.routing.maxQueue = options.maxQueue ?? 100;
  config.workers[0].baseUrl = worker.baseUrl;
  config.workers[0].maxConcurrency = 1;
  const app = createApp(config);
  closers.push(() => app.close());
  await app.ready();
  const inFlight = () =>
    app.workerRegistry.entries.get('mock-1')!.state.inFlight;
  return { worker, app, inFlight };
}

async function dispatchFixture(queueTimeoutMs: number) {
  const worker = await heldWorker();
  const config = await loadConfig('config/gateway.yaml', {});
  config.logging.level = 'silent';
  config.workers[0].baseUrl = worker.baseUrl;
  config.workers[0].maxConcurrency = 1;
  config.routing.queueTimeoutMs = queueTimeoutMs;
  const dispatch = createWorkerDispatch(config);
  closers.push(() => dispatch.close());
  await dispatch.registry.start();
  const inFlight = () =>
    dispatch.registry.entries.get('mock-1')!.state.inFlight;
  return { worker, dispatch, inFlight };
}

const request = (content: string) => ({
  method: 'POST' as const,
  url: '/v1/chat/completions',
  payload: { model: 'mock-model', messages: [{ role: 'user', content }] },
});

function gatewayRequest(
  id: string,
  controller = new AbortController(),
  timeoutMs = 10000,
): GatewayRequest {
  return {
    id,
    keyId: 'anonymous',
    endpoint: 'chat',
    body: {
      model: 'mock-model',
      messages: [{ role: 'user', content: id }],
    },
    model: 'mock-model',
    stream: false,
    priority: 'balanced',
    signal: controller.signal,
    deadlineAt: Date.now() + timeoutMs,
  };
}

it('queues saturated requests per model and dispatches them FIFO without exceeding capacity', async () => {
  const { worker, app, inFlight } = await appFixture({ queueTimeoutMs: 5000 });
  const first = app.inject(request('first'));
  // The lease is taken before the request reaches the worker: wait for arrival.
  await vi.waitFor(() => expect(worker.arrivals).toEqual(['first']));
  expect(inFlight()).toBe(1);
  const second = app.inject(request('second'));
  await delay(5);
  const third = app.inject(request('third'));
  await delay(30);
  expect(worker.arrivals).toEqual(['first']);
  worker.release();
  await vi.waitFor(() => expect(worker.arrivals).toEqual(['first', 'second']));
  expect(inFlight()).toBe(1);
  worker.release();
  await vi.waitFor(() =>
    expect(worker.arrivals).toEqual(['first', 'second', 'third']),
  );
  worker.release();
  const responses = await Promise.all([first, second, third]);
  expect(responses.map((response) => response.statusCode)).toEqual([
    200, 200, 200,
  ]);
  expect(worker.maxActive).toBe(1);
  expect(inFlight()).toBe(0);
});

it('returns gateway_overloaded when the bounded wait expires', async () => {
  const { worker, app } = await appFixture({ queueTimeoutMs: 80 });
  const first = app.inject(request('first'));
  await vi.waitFor(() => expect(worker.arrivals).toEqual(['first']));
  const startedAt = Date.now();
  const overloaded = await app.inject(request('second'));
  expect(overloaded.statusCode).toBe(503);
  expect(overloaded.json().error.code).toBe('gateway_overloaded');
  expect(Date.now() - startedAt).toBeLessThan(1000);
  expect(worker.arrivals).toEqual(['first']);
  worker.release();
  expect((await first).statusCode).toBe(200);
});

it('reports absent capacity instead of overload when healthy work disappears during the wait', async () => {
  const { worker, app } = await appFixture({ queueTimeoutMs: 5000 });
  const first = app.inject(request('first'));
  await vi.waitFor(() => expect(worker.arrivals).toEqual(['first']));
  const queued = app.inject(request('second'));
  await delay(30);
  app.workerRegistry.drain('mock-1');
  const response = await queued;
  expect(response.statusCode).toBe(503);
  expect(response.json().error.code).toBe('no_healthy_worker');
  worker.release();
  expect((await first).statusCode).toBe(200);
});

it('rejects new arrivals immediately when the per-model queue is full', async () => {
  const { worker, app } = await appFixture({
    queueTimeoutMs: 5000,
    maxQueue: 1,
  });
  const first = app.inject(request('first'));
  await vi.waitFor(() => expect(worker.arrivals).toEqual(['first']));
  const second = app.inject(request('second'));
  await delay(10);
  const startedAt = Date.now();
  const rejected = await app.inject(request('third'));
  expect(rejected.statusCode).toBe(503);
  expect(rejected.json().error.code).toBe('gateway_overloaded');
  expect(Date.now() - startedAt).toBeLessThan(1000);
  worker.release();
  await vi.waitFor(() => expect(worker.arrivals).toEqual(['first', 'second']));
  worker.release();
  const responses = await Promise.all([first, second]);
  expect(responses.map((response) => response.statusCode)).toEqual([200, 200]);
});

it('cancels queued work on client abort without consuming worker capacity', async () => {
  const { worker, dispatch, inFlight } = await dispatchFixture(5000);
  const first = dispatch.chat(gatewayRequest('first'), {});
  await vi.waitFor(() => expect(inFlight()).toBe(1));
  const controller = new AbortController();
  const queued = dispatch.chat(gatewayRequest('second', controller), {});
  await delay(30);
  const reason = new GatewayError(
    499,
    'client_cancelled',
    'Client disconnected',
    'server_error',
  );
  controller.abort(reason);
  await expect(queued).rejects.toBe(reason);
  worker.release();
  expect((await first).statusCode).toBe(200);
  expect(worker.arrivals).toEqual(['first']);
  const third = dispatch.chat(gatewayRequest('third'), {});
  await vi.waitFor(() => expect(worker.arrivals).toEqual(['first', 'third']));
  worker.release();
  expect((await third).statusCode).toBe(200);
  expect(inFlight()).toBe(0);
});

it('rejects remaining waiters during shutdown', async () => {
  const { worker, dispatch, inFlight } = await dispatchFixture(5000);
  const first = dispatch.chat(gatewayRequest('first'), {});
  await vi.waitFor(() => expect(inFlight()).toBe(1));
  const queued = dispatch.chat(gatewayRequest('second'), {});
  await delay(30);
  dispatch.registry.stop();
  await expect(queued).rejects.toMatchObject({
    statusCode: 503,
    code: 'no_healthy_worker',
  });
  worker.release();
  expect((await first).statusCode).toBe(200);
});

it('bounds the usable wait by the request deadline', async () => {
  const { worker, dispatch } = await dispatchFixture(5000);
  const first = dispatch.chat(gatewayRequest('first'), {});
  await vi.waitFor(() => expect(worker.arrivals).toEqual(['first']));
  const startedAt = Date.now();
  const queued = dispatch.chat(gatewayRequest('second', undefined, 150), {});
  await expect(queued).rejects.toMatchObject({
    statusCode: 504,
    code: 'upstream_timeout',
  });
  expect(Date.now() - startedAt).toBeLessThan(1000);
  expect(worker.arrivals).toEqual(['first']);
  worker.release();
  expect((await first).statusCode).toBe(200);
});
