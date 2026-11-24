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
});
