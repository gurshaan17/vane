import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { validateConfig } from '@gateway/shared';
import { resolveSecrets } from './config.js';
import { createApp } from './app.js';
import { hashKey } from './auth.js';
import type { FinalizedRequest } from './lifecycle.js';
import { MemoryRateLimitStore } from './ratelimit.js';

const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

const model = (id: string) => ({
  id,
  capabilities: ['chat', 'streaming'],
  contextWindow: 8192,
  qualitySource: 'placeholder' as const,
  quality: {},
  baseline: { ttftMs: 0, tokensPerSec: 100 },
});
const SECRETS = {
  team: 'sk-team',
  bench: 'sk-bench',
  ops: 'sk-ops',
  small: 'sk-small',
};

interface Options {
  usage?: Record<string, number> | null;
  hold?: Promise<void>;
  maxGlobalInFlight?: number;
}

async function setup(options: Options = {}) {
  const calls: Array<{ model: string; authorization?: string }> = [];
  const worker = Fastify();
  closers.push(() => worker.close());
  worker.get('/health', async () => ({ ok: true }));
  worker.get('/v1/models', async () => ({
    data: [{ id: 'open-model' }, { id: 'restricted-model' }],
  }));
  worker.post<{ Body: { model: string } }>(
    '/v1/chat/completions',
    async ({ body, headers }) => {
      calls.push({ model: body.model, authorization: headers.authorization });
      await options.hold;
      return {
        model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }],
        ...(options.usage !== null && {
          usage: options.usage ?? {
            prompt_tokens: 5,
            completion_tokens: 5,
            total_tokens: 10,
          },
        }),
      };
    },
  );
  const baseUrl = await worker.listen({ port: 0, host: '127.0.0.1' });
  const env = Object.fromEntries(
    Object.entries(SECRETS).map(([id, secret]) => [
      `KEY_${id.toUpperCase()}`,
      hashKey(secret),
    ]),
  );
  const limits = { rpm: 100, tpm: 10_000, maxConcurrent: 10 };
  const config = resolveSecrets(
    validateConfig({
      logging: { level: 'silent' },
      limits: { maxGlobalInFlight: options.maxGlobalInFlight ?? 100 },
      auth: {
        keys: [
          {
            id: 'team',
            name: 'Team',
            hashEnv: 'KEY_TEAM',
            roles: ['client'],
            allowedModels: ['open-model'],
            defaultPriority: 'high_quality',
            limits,
          },
          {
            id: 'bench',
            name: 'Bench',
            hashEnv: 'KEY_BENCH',
            roles: ['client', 'bench'],
            allowedModels: ['*'],
            limits,
          },
          {
            id: 'ops',
            name: 'Ops',
            hashEnv: 'KEY_OPS',
            roles: ['admin'],
            allowedModels: ['*'],
            limits,
          },
          {
            id: 'small',
            name: 'Small',
            hashEnv: 'KEY_SMALL',
            roles: ['client'],
            allowedModels: ['*'],
            limits: { rpm: 2, tpm: 1_000, maxConcurrent: 1 },
          },
        ],
      },
      models: [model('open-model'), model('restricted-model')],
      workers: [
        {
          id: 'w1',
          backend: 'mock',
          baseUrl,
          models: {
            'open-model': 'open-model',
            'restricted-model': 'restricted-model',
          },
          maxConcurrency: 8,
        },
      ],
    }),
    env,
  );
  const finalized: FinalizedRequest[] = [];
  let now = 0;
  const store = new MemoryRateLimitStore(() => now);
  const app = createApp(config, {
    onFinalize: (result) => finalized.push(result),
    rateLimitStore: store,
  });
  closers.push(() => app.close());
  await app.ready();
  const chat = (
    key: keyof typeof SECRETS | undefined,
    body: Record<string, unknown> = {},
    headers: Record<string, string> = {},
  ) =>
    app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: {
        ...(key && { authorization: `Bearer ${SECRETS[key]}` }),
        ...headers,
      },
      payload: {
        model: 'open-model',
        messages: [{ role: 'user', content: 'Hello there' }], // 11 chars -> 3 tokens
        max_tokens: 100,
        ...body,
      },
    });
  return {
    app,
    calls,
    chat,
    finalized,
    store,
    advance: (ms: number) => (now += ms),
  };
}

describe('authentication', () => {
  it('rejects unauthenticated calls before any worker I/O', async () => {
    const { app, calls, chat } = await setup();
    for (const response of [
      await chat(undefined),
      await chat(undefined, {}, { authorization: 'Bearer sk-wrong' }),
      await chat(undefined, {}, { authorization: 'Token sk-team' }),
    ]) {
      expect(response.statusCode).toBe(401);
      expect(response.json().error.code).toBe('invalid_api_key');
      expect(response.headers['www-authenticate']).toBe('Bearer');
    }
    // Rejected before the body is parsed: even invalid JSON gets a 401.
    const unparsed = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      payload: '{not json',
    });
    expect(unparsed.statusCode).toBe(401);
    expect(
      (await app.inject({ method: 'GET', url: '/v1/models' })).statusCode,
    ).toBe(401);
    expect(calls).toHaveLength(0);
    expect(
      (await app.inject({ method: 'GET', url: '/healthz' })).statusCode,
    ).toBe(200);
  });

  it('identifies the key, applies its permissions and never forwards its credential', async () => {
    const { app, calls, chat, finalized } = await setup();
    const ok = await chat('team');
    expect(ok.statusCode).toBe(200);
    expect(calls[0].authorization).toBeUndefined();
    expect(finalized.at(-1)?.decision).toMatchObject({
      keyId: 'team',
      priority: 'high_quality',
    });
    const denied = await chat('team', { model: 'restricted-model' });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error.code).toBe('model_not_permitted');
    expect(calls).toHaveLength(1);
    const ids = async (key: keyof typeof SECRETS) =>
      (
        await app.inject({
          method: 'GET',
          url: '/v1/models',
          headers: { authorization: `Bearer ${SECRETS[key]}` },
        })
      )
        .json()
        .data.map(({ id }: { id: string }) => id);
    expect(await ids('team')).toEqual(['open-model', 'auto']);
    expect(await ids('bench')).toEqual([
      'open-model',
      'restricted-model',
      'auto',
    ]);
    // A key without a configured default priority uses the selector default.
    await chat('bench');
    expect(finalized.at(-1)?.decision?.priority).toBe('balanced');
  });

  it('honors routing overrides only for bench keys', async () => {
    const { chat, finalized } = await setup();
    const header = { 'x-gateway-routing': 'round_robin' };
    const client = await chat('team', {}, header);
    expect(client.headers['x-gateway-routing']).toBe('least_in_flight');
    expect(finalized.at(-1)?.decision?.strategy).toBe('least_in_flight');
    const viaBody = await chat('team', { gateway: { routing: 'round_robin' } });
    expect(viaBody.headers['x-gateway-routing']).toBe('least_in_flight');
    const bench = await chat('bench', {}, header);
    expect(bench.headers['x-gateway-routing']).toBe('round_robin');
    expect(finalized.at(-1)?.decision?.strategy).toBe('round_robin');
  });

  it('restricts admin routes to admin keys', async () => {
    const { app } = await setup();
    const admin = (key?: keyof typeof SECRETS) =>
      app.inject({
        method: 'GET',
        url: '/admin/workers',
        headers: key ? { authorization: `Bearer ${SECRETS[key]}` } : {},
      });
    expect((await admin()).statusCode).toBe(401);
    const bench = await admin('bench');
    expect(bench.statusCode).toBe(403);
    expect(bench.json().error.code).toBe('permission_denied');
    // Authorized; admin routes themselves arrive in Phase 16.
    expect((await admin('ops')).statusCode).toBe(404);
  });
});

describe('admission', () => {
  it('limits requests per key with retry-after and no worker I/O', async () => {
    const { app, calls, chat, advance } = await setup();
    const first = await chat('small');
    expect(first.statusCode).toBe(200);
    expect(first.headers['x-ratelimit-remaining-requests']).toBe('1');
    await chat('small');
    const limited = await chat('small');
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe('rate_limit_exceeded');
    expect(limited.headers['retry-after']).toBe('30');
    expect(limited.headers['x-ratelimit-remaining-requests']).toBe('0');
    expect(calls).toHaveLength(2);
    // Other keys are unaffected; the limited key recovers after refill.
    expect((await chat('team')).statusCode).toBe(200);
    advance(30_000);
    expect((await chat('small')).statusCode).toBe(200);
    expect(app.admission.inFlight).toBe(0);
  });

  it('reserves estimated tokens and reconciles to reported usage', async () => {
    const { chat, store } = await setup();
    const tokens = () =>
      store.take('small:tpm', { capacity: 1_000 }, 0).remaining;
    const first = await chat('small');
    // 1000 - (3 prompt + 100 output) reserved during the request.
    expect(first.headers['x-ratelimit-remaining-tokens']).toBe('897');
    expect(tokens()).toBe(990); // refunded to the reported 10 tokens
    const tooLarge = await chat('small', { max_tokens: 2_000 });
    expect(tooLarge.statusCode).toBe(413);
    expect(tooLarge.json().error.code).toBe('request_too_large');
    expect(tokens()).toBe(990);
    // The rejected request's slot was rolled back, so one request remains.
    const second = await chat('small', { max_tokens: undefined });
    // The configured default output budget (512) applies without max_tokens.
    expect(second.headers['x-ratelimit-remaining-tokens']).toBe('475');
    expect(tokens()).toBe(980);
  });

  it('keeps the estimate when a dispatched request reports no usage', async () => {
    const { chat, store } = await setup({ usage: null });
    await chat('small');
    expect(store.take('small:tpm', { capacity: 1_000 }, 0).remaining).toBe(897);
  });

  it('refunds tokens when the request is rejected before dispatch', async () => {
    const { chat, store } = await setup();
    const response = await chat('small', { model: 'missing' });
    expect(response.statusCode).toBe(404);
    expect(store.take('small:tpm', { capacity: 1_000 }, 0).remaining).toBe(
      1_000,
    );
    expect(store.take('small:rpm', { capacity: 2 }, 0).remaining).toBe(1);
  });

  it('enforces key concurrency and the global in-flight cap', async () => {
    let releaseWorker!: () => void;
    const hold = new Promise<void>((resolve) => (releaseWorker = resolve));
    const { app, calls, chat } = await setup({ hold, maxGlobalInFlight: 2 });
    const pending = [chat('small')];
    await expect.poll(() => calls.length).toBe(1);
    const busy = await chat('small');
    expect(busy.statusCode).toBe(429);
    expect(busy.headers['retry-after']).toBe('1');
    pending.push(chat('team'));
    await expect.poll(() => calls.length).toBe(2);
    const shed = await chat('bench');
    expect(shed.statusCode).toBe(503);
    expect(shed.json().error.code).toBe('gateway_overloaded');
    expect(shed.headers['retry-after']).toBe('1');
    expect(app.admission.inFlight).toBe(2);
    releaseWorker();
    for (const response of await Promise.all(pending))
      expect(response.statusCode).toBe(200);
    expect(calls).toHaveLength(2);
    expect(app.admission.inFlight).toBe(0);
    expect((await chat('bench')).statusCode).toBe(200);
  });
});
