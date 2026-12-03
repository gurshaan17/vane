import Fastify from 'fastify';
import { Readable } from 'node:stream';
import type { GatewayRequest } from '@gateway/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateConfig } from '@gateway/shared';
import { resolveSecrets } from './config.js';
import { createApp } from './app.js';
import { createWorkerDispatch } from './dispatch.js';
import { hashKey } from './auth.js';
import { GatewayError } from './errors.js';
import { MemoryRateLimitStore } from './ratelimit.js';
import type { FinalizedRequest } from './lifecycle.js';

const closers: Array<() => Promise<unknown>> = [];
const drains: Array<() => void> = [];
afterEach(async () => {
  for (const drain of drains.splice(0)) drain();
  for (const close of closers.splice(0).reverse()) await close();
});

const USAGE = { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 };
type Mode = 'ok' | 'truncate' | 'tools' | 'error';

/** A worker that counts calls, can hold responses and records upstream aborts. */
async function fakeWorker() {
  const calls: Array<Record<string, unknown>> = [];
  const gates: Array<() => void> = [];
  const state = { mode: 'ok' as Mode, hold: false, aborted: 0, active: 0 };
  const worker = Fastify();
  worker.get('/health', async () => ({ ok: true }));
  worker.get('/v1/models', async () => ({ data: [{ id: 'm' }] }));
  worker.post('/v1/chat/completions', async (request, reply) => {
    const body = request.body as Record<string, unknown>;
    calls.push(body);
    state.active++;
    request.raw.socket.once('close', () => {
      if (!reply.sent) state.aborted++;
    });
    try {
      if (state.hold) await new Promise<void>((resolve) => gates.push(resolve));
    } finally {
      state.active--;
    }
    if (state.mode === 'error') return reply.code(500).send({});
    const content = `answer ${calls.length}`;
    const base = { id: `c${calls.length}`, created: 1, model: 'm' };
    if (!body.stream)
      return {
        ...base,
        object: 'chat.completion',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content },
            finish_reason: 'stop',
          },
        ],
        usage: USAGE,
      };
    const event = (choices: unknown[], extra = {}) =>
      `data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices, ...extra })}\n\n`;
    const events = [
      event([{ index: 0, delta: { role: 'assistant' }, finish_reason: null }]),
      event([
        {
          index: 0,
          delta:
            state.mode === 'tools'
              ? { tool_calls: [{ index: 0, id: 't' }] }
              : { content },
          finish_reason: null,
        },
      ]),
    ];
    if (state.mode !== 'truncate') {
      events.push(event([{ index: 0, delta: {}, finish_reason: 'stop' }]));
      if ((body.stream_options as { include_usage?: boolean })?.include_usage)
        events.push(event([], { usage: USAGE }));
      events.push('data: [DONE]\n\n');
    }
    return reply.type('text/event-stream').send(Readable.from(events));
  });
  const baseUrl = await worker.listen({ port: 0, host: '127.0.0.1' });
  closers.push(() => worker.close());
  drains.push(() => gates.splice(0).forEach((gate) => gate()));
  return {
    baseUrl,
    calls,
    state,
    release: () => gates.splice(0).forEach((gate) => gate()),
    pending: () => gates.length,
  };
}

const SECRETS = { team: 'sk-team', other: 'sk-other' };

function configFor(baseUrl: string, overrides: Record<string, unknown> = {}) {
  const limits = { rpm: 100, tpm: 10_000, maxConcurrent: 10 };
  return resolveSecrets(
    validateConfig({
      logging: { level: 'silent' },
      auth: {
        keys: Object.keys(SECRETS).map((id) => ({
          id,
          name: id,
          hashEnv: `KEY_${id.toUpperCase()}`,
          roles: ['client', 'bench'],
          allowedModels: ['*'],
          limits,
        })),
      },
      models: [
        {
          id: 'm',
          capabilities: ['chat', 'streaming', 'tools'],
          contextWindow: 8192,
          qualitySource: 'placeholder',
          quality: {},
          baseline: { ttftMs: 0, tokensPerSec: 100 },
        },
      ],
      workers: [
        {
          id: 'w1',
          backend: 'mock',
          baseUrl,
          models: { m: 'm' },
          maxConcurrency: 8,
        },
      ],
      ...overrides,
    }),
    Object.fromEntries(
      Object.entries(SECRETS).map(([id, secret]) => [
        `KEY_${id.toUpperCase()}`,
        hashKey(secret),
      ]),
    ),
  );
}

async function setup(overrides: Record<string, unknown> = {}) {
  const worker = await fakeWorker();
  const finalized: FinalizedRequest[] = [];
  const app = createApp(configFor(worker.baseUrl, overrides), {
    onFinalize: (result) => finalized.push(result),
    rateLimitStore: new MemoryRateLimitStore(() => 0),
  });
  closers.push(() => app.close());
  await app.ready();
  const chat = (
    body: Record<string, unknown> = {},
    headers: Record<string, string> = {},
    key: keyof typeof SECRETS = 'team',
  ) =>
    app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${SECRETS[key]}`, ...headers },
      payload: {
        model: 'm',
        messages: [{ role: 'user', content: 'Hello' }],
        temperature: 0,
        max_tokens: 100,
        ...body,
      },
    });
  return { app, worker, chat, finalized };
}

const sseData = (payload: string) =>
  payload
    .split('\n\n')
    .filter((event) => event.startsWith('data: '))
    .map((event) => event.slice(6));

describe('exact cache', () => {
  it('serves a repeat request without dispatch', async () => {
    const { worker, chat, finalized } = await setup();
    const miss = await chat();
    expect(miss.statusCode).toBe(200);
    expect(miss.headers['x-gateway-cache']).toBe('miss');
    const hit = await chat();
    expect(hit.statusCode).toBe(200);
    expect(hit.headers['x-gateway-cache']).toBe('hit');
    expect(hit.headers['x-gateway-model']).toBe('m');
    expect(hit.headers['x-gateway-attempts']).toBe('0');
    expect(hit.headers['x-gateway-worker']).toBeUndefined();
    expect(hit.json()).toEqual(miss.json());
    expect(worker.calls).toHaveLength(1);
    expect(finalized.at(-1)?.decision).toMatchObject({
      cache: 'hit',
      modelSelected: 'm',
      attempts: 0,
      status: 200,
    });
    expect(finalized.at(-1)?.decision).not.toHaveProperty('workerId');
  });

  it('never lets parameter, key or bypass differences collide', async () => {
    const { worker, chat } = await setup();
    await chat();
    const variants = [
      () => chat({ max_tokens: 50 }),
      () => chat({ temperature: 0, seed: 3 }),
      () => chat({ stop: ['\n'] }),
      () => chat({ messages: [{ role: 'user', content: 'Hello!' }] }),
      () => chat({}, { 'x-gateway-priority': 'high_quality' }),
      () => chat({}, { 'x-gateway-task': 'code' }),
      () => chat({}, {}, 'other'),
    ];
    for (const variant of variants)
      expect((await variant()).headers['x-gateway-cache']).toBe('miss');
    expect(worker.calls).toHaveLength(variants.length + 1);
    // Every variant is now cached under its own key.
    for (const variant of variants)
      expect((await variant()).headers['x-gateway-cache']).toBe('hit');
    expect(worker.calls).toHaveLength(variants.length + 1);
  });

  it('bypasses ineligible requests', async () => {
    const { worker, chat } = await setup();
    await chat();
    const bypassed = [
      () => chat({}, { 'x-gateway-cache': 'bypass' }),
      () => chat({ gateway: { cache: 'bypass' } }),
      () => chat({}, { 'x-gateway-routing': 'round_robin' }),
      () => chat({ temperature: 0.8 }),
      () => chat({ tools: [{ type: 'function', function: { name: 'f' } }] }),
      () => chat({ n: 2 }),
    ];
    for (const request of bypassed) {
      const response = await request();
      expect(response.statusCode).toBe(200);
      expect(response.headers['x-gateway-cache']).toBe('bypass');
    }
    // Each bypass reached the worker, and none was written for later reads.
    expect(worker.calls).toHaveLength(bypassed.length + 1);
    expect((await chat({ temperature: 0.8 })).headers['x-gateway-cache']).toBe(
      'bypass',
    );
  });

  it('does not store failures', async () => {
    const { worker, chat } = await setup({ resilience: { maxAttempts: 1 } });
    worker.state.mode = 'error';
    expect((await chat()).statusCode).toBe(502);
    worker.state.mode = 'ok';
    expect((await chat()).headers['x-gateway-cache']).toBe('miss');
    expect((await chat()).headers['x-gateway-cache']).toBe('hit');
  });

  it('charges a hit one request and no tokens', async () => {
    const { chat } = await setup();
    const miss = await chat();
    expect(miss.headers['x-ratelimit-remaining-requests']).toBe('99');
    const hit = await chat();
    expect(hit.headers['x-gateway-cache']).toBe('hit');
    expect(hit.headers['x-ratelimit-remaining-requests']).toBe('98');
    // The miss settled to its reported usage; the hit reserved nothing.
    expect(hit.headers['x-ratelimit-remaining-tokens']).toBe(
      String(10_000 - USAGE.total_tokens),
    );
    const next = await chat({ max_tokens: 99 });
    expect(next.headers['x-gateway-cache']).toBe('miss');
    expect(Number(next.headers['x-ratelimit-remaining-tokens'])).toBeLessThan(
      10_000 - USAGE.total_tokens,
    );
  });

  it('disables reads and writes when the cache is off', async () => {
    const { worker, chat } = await setup({ cache: { enabled: false } });
    expect((await chat()).headers['x-gateway-cache']).toBe('bypass');
    expect((await chat()).headers['x-gateway-cache']).toBe('bypass');
    expect(worker.calls).toHaveLength(2);
  });
});

describe('streaming cache', () => {
  const streaming = { stream: true, stream_options: { include_usage: true } };

  it('stores a clean stream and replays it with usage', async () => {
    const { worker, chat, finalized } = await setup();
    const miss = await chat(streaming);
    expect(miss.headers['x-gateway-cache']).toBe('miss');
    expect(miss.body).toContain('data: [DONE]');
    const hit = await chat(streaming);
    expect(hit.statusCode).toBe(200);
    expect(hit.headers['content-type']).toContain('text/event-stream');
    expect(hit.headers['x-gateway-cache']).toBe('hit');
    expect(worker.calls).toHaveLength(1);
    const data = sseData(hit.body);
    expect(data.at(-1)).toBe('[DONE]');
    const chunks = data.slice(0, -1).map((item) => JSON.parse(item));
    expect(
      chunks.map((chunk) => chunk.choices[0]?.delta?.content ?? '').join(''),
    ).toBe('answer 1');
    expect(chunks.at(-1).usage).toEqual(USAGE);
    expect(finalized.at(-1)).toMatchObject({
      outcome: 'completed',
      usage: USAGE,
      decision: { cache: 'hit' },
    });
    // The same entry answers a JSON client.
    const json = await chat();
    expect(json.headers['x-gateway-cache']).toBe('hit');
    expect(json.json().choices[0].message.content).toBe('answer 1');
    expect(worker.calls).toHaveLength(1);
  });

  it('replays a JSON-cached answer to a streaming client', async () => {
    const { worker, chat } = await setup();
    await chat();
    const hit = await chat(streaming);
    expect(hit.headers['x-gateway-cache']).toBe('hit');
    expect(hit.body).toContain('"content":"answer 1"');
    expect(hit.body).toContain('"usage"');
    expect(worker.calls).toHaveLength(1);
  });

  it('never stores truncated or unsupported streams', async () => {
    const { worker, chat } = await setup();
    worker.state.mode = 'truncate';
    const truncated = await chat(streaming);
    expect(truncated.body).toContain('event: error');
    worker.state.mode = 'tools';
    await chat(streaming);
    worker.state.mode = 'ok';
    expect((await chat(streaming)).headers['x-gateway-cache']).toBe('miss');
    expect(worker.calls).toHaveLength(3);
  });

  it('treats an entry without usage as a miss for an include_usage client', async () => {
    const { worker, chat } = await setup();
    await chat({ stream: true }); // stored without usage
    const plain = await chat({ stream: true });
    expect(plain.headers['x-gateway-cache']).toBe('hit');
    expect(plain.body).not.toContain('"usage"');
    const withUsage = await chat(streaming);
    expect(withUsage.headers['x-gateway-cache']).toBe('miss');
    expect(worker.calls).toHaveLength(2);
  });

  it('does not replay streams when replayStreaming is off', async () => {
    const { worker, chat } = await setup({ cache: { replayStreaming: false } });
    await chat();
    expect((await chat(streaming)).headers['x-gateway-cache']).toBe('miss');
    expect(worker.calls).toHaveLength(2);
  });
});

describe('coalescing', () => {
  it('shares one upstream call between concurrent identical requests', async () => {
    const { app, worker, chat, finalized } = await setup();
    worker.state.hold = true;
    const requests = [chat(), chat(), chat()];
    await vi.waitFor(() => expect(worker.pending()).toBe(1));
    expect(app.coalescer.waiters).toBe(3);
    worker.release();
    const responses = await Promise.all(requests);
    expect(responses.map((response) => response.statusCode)).toEqual([
      200, 200, 200,
    ]);
    expect(new Set(responses.map((r) => r.body)).size).toBe(1);
    expect(worker.calls).toHaveLength(1);
    expect(
      finalized.map((result) => result.decision?.coalesced).sort(),
    ).toEqual([false, true, true]);
    // Each caller is charged its own logical usage and every caller saw the worker.
    expect(finalized.every((r) => r.decision?.workerId === 'w1')).toBe(true);
    expect(finalized.every((r) => r.usage?.total_tokens === 10)).toBe(true);
    expect(app.coalescer.size).toBe(0);
    expect(app.workerRegistry.entries.get('w1')!.state.inFlight).toBe(0);
    expect((await chat()).headers['x-gateway-cache']).toBe('hit');
  });

  it('coalesces even when the cache is disabled, but never streams or bypasses', async () => {
    const { worker, chat } = await setup({ cache: { enabled: false } });
    worker.state.hold = true;
    const shared = [chat(), chat()];
    const separate = [
      chat({}, { 'x-gateway-cache': 'bypass' }),
      chat({ stream: true }),
    ];
    await vi.waitFor(() => expect(worker.pending()).toBe(3));
    worker.release();
    await Promise.all([...shared, ...separate]);
    expect(worker.calls).toHaveLength(3);
  });
});

describe('coalescing cancellation', () => {
  async function fixture() {
    const worker = await fakeWorker();
    worker.state.hold = true;
    const dispatch = createWorkerDispatch(configFor(worker.baseUrl));
    closers.push(() => dispatch.close());
    await dispatch.registry.start();
    const request = (
      controller = new AbortController(),
      timeoutMs = 10_000,
    ): GatewayRequest => ({
      id: 'r',
      keyId: 'team',
      endpoint: 'chat',
      body: { model: 'm', messages: [{ role: 'user', content: 'x' }] },
      model: 'm',
      stream: false,
      priority: 'balanced',
      signal: controller.signal,
      deadlineAt: Date.now() + timeoutMs,
    });
    const run = (controller?: AbortController, timeoutMs?: number) =>
      dispatch.chat(
        request(controller, timeoutMs),
        {},
        undefined,
        undefined,
        undefined,
        { coalesceKey: 'same' },
      );
    const inFlight = () => dispatch.registry.entries.get('w1')!.state.inFlight;
    return { worker, dispatch, run, inFlight };
  }
  const cancelled = () =>
    new GatewayError(499, 'client_cancelled', 'gone', 'server_error');

  it('keeps followers served when the leader cancels', async () => {
    const { worker, dispatch, run, inFlight } = await fixture();
    const leader = new AbortController();
    const first = run(leader);
    await vi.waitFor(() => expect(worker.pending()).toBe(1));
    const second = run();
    leader.abort(cancelled());
    await expect(first).rejects.toMatchObject({ code: 'client_cancelled' });
    expect(inFlight()).toBe(1);
    worker.release();
    await expect(second).resolves.toMatchObject({
      statusCode: 200,
      coalesced: true,
    });
    expect(worker.state.aborted).toBe(0);
    expect(worker.calls).toHaveLength(1);
    await vi.waitFor(() => expect(inFlight()).toBe(0));
    expect(dispatch.coalescer.size).toBe(0);
  });

  it('aborts the upstream call when the last waiter leaves', async () => {
    const { worker, dispatch, run, inFlight } = await fixture();
    const controllers = [new AbortController(), new AbortController()];
    const waiters = controllers.map((controller) => run(controller));
    await vi.waitFor(() => expect(worker.pending()).toBe(1));
    for (const controller of controllers) controller.abort(cancelled());
    for (const waiter of waiters)
      await expect(waiter).rejects.toMatchObject({ code: 'client_cancelled' });
    await vi.waitFor(() => expect(worker.state.aborted).toBe(1));
    await vi.waitFor(() => expect(inFlight()).toBe(0));
    expect(dispatch.coalescer.size).toBe(0);
    expect(dispatch.coalescer.waiters).toBe(0);
    // Breaker accounting treats the abort as a cancellation, not a worker failure.
    expect(dispatch.registry.entries.get('w1')!.state.breaker).toBe('closed');
  });

  it('removes a follower whose deadline expires without affecting the rest', async () => {
    const { worker, run, inFlight } = await fixture();
    const leader = run();
    await vi.waitFor(() => expect(worker.pending()).toBe(1));
    const shortController = new AbortController();
    const short = run(shortController);
    shortController.abort(
      new GatewayError(504, 'upstream_timeout', 'deadline', 'server_error'),
    );
    await expect(short).rejects.toMatchObject({ code: 'upstream_timeout' });
    worker.release();
    await expect(leader).resolves.toMatchObject({ coalesced: false });
    await vi.waitFor(() => expect(inFlight()).toBe(0));
  });

  it('bounds shared work by the starting deadline and releases capacity', async () => {
    const { worker, dispatch, run, inFlight } = await fixture();
    const leader = run(undefined, 150);
    await vi.waitFor(() => expect(worker.pending()).toBe(1));
    const follower = run(undefined, 10_000);
    await expect(leader).rejects.toMatchObject({ code: 'upstream_timeout' });
    await expect(follower).rejects.toMatchObject({ code: 'upstream_timeout' });
    await vi.waitFor(() => expect(inFlight()).toBe(0));
    expect(dispatch.coalescer.size).toBe(0);
  });

  it('aborts shared work at shutdown', async () => {
    const { worker, dispatch, run, inFlight } = await fixture();
    const waiter = run();
    await vi.waitFor(() => expect(worker.pending()).toBe(1));
    const closing = dispatch.close();
    await expect(waiter).rejects.toMatchObject({ statusCode: 503 });
    await closing;
    expect(inFlight()).toBe(0);
  });
});
