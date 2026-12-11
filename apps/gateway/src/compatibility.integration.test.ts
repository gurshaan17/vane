import Fastify from 'fastify';
import { afterEach, expect, it } from 'vitest';
import { validateConfig } from '@gateway/shared';
import { resolveSecrets } from './config.js';
import { createApp } from './app.js';
import type { FinalizedRequest } from './lifecycle.js';

const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

const model = (id: string, capabilities: string[], contextWindow = 8192) => ({
  id,
  capabilities,
  contextWindow,
  qualitySource: 'placeholder' as const,
  quality: {},
  baseline: { ttftMs: 0, tokensPerSec: 100 },
});

it('separates incompatible models from compatible models whose workers are unavailable', async () => {
  const worker = Fastify();
  closers.push(() => worker.close());
  worker.get('/health', async () => ({ ok: true }));
  worker.get('/v1/models', async () => ({
    data: [{ id: 'text-model' }, { id: 'vision-model' }, { id: 'tiny-model' }],
  }));
  let chatCalls = 0;
  worker.post('/v1/chat/completions', async () => {
    chatCalls++;
    return {
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'ok' },
          finish_reason: 'stop',
        },
      ],
    };
  });
  const baseUrl = await worker.listen({ port: 0, host: '127.0.0.1' });
  const config = resolveSecrets(
    validateConfig({
      logging: { level: 'silent' },
      models: [
        model('text-model', ['chat']),
        model('vision-model', ['chat', 'vision']),
        model('unserved-model', ['chat', 'vision']),
        model('tiny-model', ['chat'], 64),
      ],
      workers: [
        {
          id: 'mock-1',
          backend: 'mock',
          baseUrl,
          models: {
            'text-model': 'text-model',
            'vision-model': 'vision-model',
            'tiny-model': 'tiny-model',
          },
          maxConcurrency: 4,
        },
      ],
    }),
    {},
  );
  const finalized: FinalizedRequest[] = [];
  const app = createApp(config, {
    onFinalize: (result) => finalized.push(result),
  });
  closers.push(() => app.close());
  await app.ready();

  const image = (name: string) => ({
    model: name,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'image_url',
            image_url: { url: 'https://example.test/image.png' },
          },
        ],
      },
    ],
  });
  const post = (payload: object, headers: Record<string, string> = {}) =>
    app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers,
      payload,
    });

  const incompatible = await post(image('text-model'));
  expect(incompatible.statusCode).toBe(422);
  expect(incompatible.json().error.code).toBe('no_compatible_model');
  expect(chatCalls).toBe(0);
  expect(finalized.at(-1)).toMatchObject({
    outcome: 'rejected',
    errorCode: 'no_compatible_model',
    decision: {
      task: 'chat',
      taskSource: 'default',
      modelRequested: 'text-model',
    },
  });

  const hinted = await post(image('text-model'), { 'x-gateway-task': 'code' });
  expect(hinted.statusCode).toBe(422);
  expect(chatCalls).toBe(0);
  expect(finalized.at(-1)!.decision).toMatchObject({
    task: 'code',
    taskSource: 'hint',
    modelRequested: 'text-model',
  });

  const accepted = await post(image('vision-model'));
  expect(accepted.statusCode).toBe(200);
  expect(accepted.headers['x-gateway-model']).toBe('vision-model');
  expect(accepted.headers['x-gateway-fallback']).toBe('false');
  expect(
    JSON.parse(
      decodeURIComponent(String(accepted.headers['x-gateway-explain'])),
    ),
  ).toEqual({
    requested: 'vision-model',
    task: 'chat',
    taskSource: 'default',
    priority: 'balanced',
  });
  expect(chatCalls).toBe(1);

  const unavailable = await post(image('unserved-model'));
  expect(unavailable.statusCode).toBe(503);
  expect(unavailable.json().error.code).toBe('no_healthy_worker');
  expect(chatCalls).toBe(1);

  const oversized = await post({
    model: 'tiny-model',
    messages: [{ role: 'user', content: 'x'.repeat(400) }],
  });
  expect(oversized.statusCode).toBe(422);
  expect(oversized.json().error.code).toBe('no_compatible_model');
  expect(chatCalls).toBe(1);

  const auto = await post(image('auto'), { 'x-gateway-task': 'code' });
  expect(auto.statusCode).toBe(200);
  expect(auto.headers['x-gateway-model']).toBe('vision-model');
  expect(
    finalized.at(-1)?.decision?.modelRanking?.map(({ model }) => model),
  ).toEqual(['vision-model']);
  expect(
    JSON.parse(decodeURIComponent(String(auto.headers['x-gateway-explain']))),
  ).toMatchObject({
    requested: 'auto',
    task: 'code',
    taskSource: 'hint',
    weights: { quality: 0.4, latency: 0.4, cost: 0.2 },
    candidates: [{ model: 'vision-model', score: 1 }],
    considered: 1,
  });
  const impossible = await post({
    ...image('auto'),
    tools: [{ type: 'function' }],
  });
  expect(impossible.statusCode).toBe(422);
  expect(impossible.json().error.code).toBe('no_compatible_model');
  app.workerRegistry.drain('mock-1');
  expect((await post(image('auto'))).json().error.code).toBe(
    'no_healthy_worker',
  );
  expect(chatCalls).toBe(2);
});

it.each(['auto', 'fast'])(
  'preserves the retry budget and model intent for %s',
  async (requested) => {
    const calls: string[] = [];
    const worker = Fastify();
    closers.push(() => worker.close());
    worker.get('/health', async () => ({ ok: true }));
    worker.get('/v1/models', async () => ({
      data: [{ id: 'fast' }, { id: 'slow' }],
    }));
    worker.post<{ Body: { model: string } }>(
      '/v1/chat/completions',
      async ({ body }, reply) => {
        calls.push(body.model);
        if (body.model === 'fast')
          return reply.code(503).send({ error: 'temporarily unavailable' });
        return { model: body.model, choices: [] };
      },
    );
    const baseUrl = await worker.listen({ port: 0, host: '127.0.0.1' });
    const config = resolveSecrets(
      validateConfig({
        logging: { level: 'silent' },
        resilience: { breaker: { consecutiveFailures: 1 } },
        models: [
          model('fast', ['chat']),
          {
            ...model('slow', ['chat']),
            baseline: { ttftMs: 1_000, tokensPerSec: 100 },
          },
        ],
        workers: ['fast', 'slow'].map((id) => ({
          id,
          backend: 'mock',
          baseUrl,
          models: { [id]: id },
          maxConcurrency: 1,
        })),
      }),
      {},
    );
    const finalized: FinalizedRequest[] = [];
    const app = createApp(config, {
      onFinalize: (result) => finalized.push(result),
    });
    closers.push(() => app.close());
    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: requested,
        messages: [{ role: 'user', content: 'Hello' }],
      },
    });
    const decision = finalized.at(-1)?.decision;
    expect(app.workerRegistry.entries.get('fast')?.state.breaker).toBe('open');
    if (requested === 'auto') {
      expect(response.statusCode).toBe(200);
      expect(response.headers).toMatchObject({
        'x-gateway-model': 'slow',
        'x-gateway-fallback': 'true',
        'x-gateway-attempts': '2',
      });
      expect(response.json().model).toBe('slow');
      expect(calls).toEqual(['fast', 'slow']);
      expect(decision).toMatchObject({
        modelSelected: 'slow',
        modelFallback: true,
        attempts: 2,
        modelWeights: config.selector.weights.balanced,
      });
      expect(decision?.modelRanking?.map(({ model }) => model)).toEqual([
        'fast',
        'slow',
      ]);
    } else {
      expect(response.statusCode).toBe(502);
      expect(calls).toEqual(['fast']);
      expect(decision).toMatchObject({
        modelSelected: 'fast',
        modelFallback: false,
        attempts: 1,
      });
      expect(decision?.modelRanking).toBeUndefined();
    }
  },
);
