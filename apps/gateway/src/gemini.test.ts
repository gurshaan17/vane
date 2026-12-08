import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import OpenAI from 'openai';
import { validateConfig } from '@gateway/shared';
import { createWorkerAdapter } from './adapter.js';
import { createApp } from './app.js';
import { resolveSecrets } from './config.js';
import { WorkerRegistry } from './registry.js';

const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

const base = '/v1beta/openai';
const model = (id: string) => ({
  id,
  capabilities: ['chat', 'streaming'],
  contextWindow: 8192,
  qualitySource: 'placeholder',
  quality: {},
  baseline: { ttftMs: 0, tokensPerSec: 100 },
});
const raw = (baseUrl: string, worker: Record<string, unknown> = {}) => ({
  logging: { level: 'silent' },
  models: [model('gemini/flash')],
  workers: [
    {
      id: 'gemini-1',
      backend: 'gemini',
      baseUrl,
      apiKeyEnv: 'GEMINI_API_KEY',
      models: { 'gemini/flash': 'gemini-flash-x' },
      maxConcurrency: 4,
      ...worker,
    },
  ],
});
const settings = (baseUrl: string, worker?: Record<string, unknown>) =>
  resolveSecrets(validateConfig(raw(baseUrl, worker)), {
    GEMINI_API_KEY: 'google-secret',
  });

/** Google's OpenAI-compatible surface as observed: prefixed IDs, no /health, no /metrics. */
async function fakeGemini(
  /** Upstream model name → retryDelay seconds (null: 429 without RetryInfo). */
  limited = new Map<string, number | null>(),
) {
  const server = Fastify({ logger: false });
  closers.push(() => server.close());
  const requests: Array<{ method: string; url: string; auth?: string }> = [];
  const bodies: Array<Record<string, unknown>> = [];
  server.addHook('onRequest', async (req) => {
    requests.push({
      method: req.method,
      url: req.url,
      auth: req.headers.authorization,
    });
  });
  server.get(`${base}/models`, async () => ({
    object: 'list',
    data: [
      { id: 'models/gemini-flash-x', object: 'model', owned_by: 'google' },
      { id: 'models/gemini-pro-x', object: 'model', owned_by: 'google' },
      { id: 'models/gemini-other', object: 'model', owned_by: 'google' },
    ],
  }));
  server.post(`${base}/chat/completions`, async (req, reply) => {
    const body = req.body as Record<string, unknown>;
    bodies.push(body);
    if (limited.has(String(body.model))) {
      const delay = limited.get(String(body.model));
      // Google's shape: an array-wrapped error with RetryInfo in details.
      return reply.code(429).send([
        {
          error: {
            code: 429,
            message: 'Quota exceeded',
            status: 'RESOURCE_EXHAUSTED',
            details:
              delay === null
                ? []
                : [
                    {
                      '@type': 'type.googleapis.com/google.rpc.RetryInfo',
                      retryDelay: `${delay}s`,
                    },
                  ],
          },
        },
      ]);
    }
    if (body.stream === true) {
      reply.raw.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (data: unknown) =>
        reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
      chunk({
        id: 'g1',
        object: 'chat.completion.chunk',
        created: 1,
        model: body.model,
        choices: [{ index: 0, delta: { role: 'assistant', content: 'Hi' } }],
      });
      chunk({
        id: 'g1',
        object: 'chat.completion.chunk',
        created: 1,
        model: body.model,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      });
      if (
        (body.stream_options as { include_usage?: boolean } | undefined)
          ?.include_usage
      )
        chunk({
          id: 'g1',
          object: 'chat.completion.chunk',
          created: 1,
          model: body.model,
          choices: [],
          usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
        });
      reply.raw.end('data: [DONE]\n\n');
      return reply;
    }
    return {
      id: 'g1',
      object: 'chat.completion',
      created: 1,
      model: body.model,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'Hello from Gemini' },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 3, completion_tokens: 3, total_tokens: 6 },
    };
  });
  const origin = await server.listen({ port: 0, host: '127.0.0.1' });
  return { baseUrl: `${origin}${base}`, requests, bodies };
}

describe('gemini backend configuration', () => {
  it('requires a key and HTTPS outside loopback', () => {
    expect(() =>
      validateConfig(
        raw('https://generativelanguage.googleapis.com/v1beta/openai', {
          apiKeyEnv: undefined,
        }),
      ),
    ).toThrow(/workers\.0\.apiKeyEnv: Required for the gemini backend/);
    expect(() =>
      validateConfig(raw('http://generativelanguage.googleapis.com/v1beta')),
    ).toThrow(/workers\.0\.baseUrl: The gemini backend requires HTTPS/);
    expect(() =>
      validateConfig(
        raw('https://generativelanguage.googleapis.com/v1beta/openai'),
      ),
    ).not.toThrow();
  });

  it('accepts per-worker health overrides and rejects unknown ones', () => {
    const config = validateConfig(
      raw('http://127.0.0.1:1/x', {
        health: { probeIntervalMs: 60000, probeTimeoutMs: 5000 },
      }),
    );
    expect(config.workers[0].health).toEqual({
      probeIntervalMs: 60000,
      probeTimeoutMs: 5000,
    });
    expect(() =>
      validateConfig(raw('http://127.0.0.1:1/x', { health: { bogus: 1 } })),
    ).toThrow(/workers\.0\.health/);
  });
});

describe('gemini adapter', () => {
  it('probes with one /models call, strips the models/ prefix and sends the key', async () => {
    const gemini = await fakeGemini();
    const config = settings(gemini.baseUrl);
    const adapter = createWorkerAdapter(config.workers[0], config.resilience);
    closers.push(() => adapter.close());
    expect(adapter.metrics).toBeUndefined();
    const result = await adapter.probe!(new AbortController().signal);
    expect(result.ok).toBe(true);
    expect(result.models).toEqual([
      'gemini-flash-x',
      'gemini-pro-x',
      'gemini-other',
    ]);
    expect(gemini.requests).toEqual([
      {
        method: 'GET',
        url: `${base}/models`,
        auth: 'Bearer google-secret',
      },
    ]);
  });

  it('reports an unreachable API as unhealthy rather than throwing', async () => {
    const config = settings('http://127.0.0.1:9/v1beta/openai');
    const adapter = createWorkerAdapter(config.workers[0], config.resilience);
    closers.push(() => adapter.close());
    const health = await adapter.health(new AbortController().signal);
    expect(health.ok).toBe(false);
    await expect(
      adapter.probe!(new AbortController().signal),
    ).rejects.toBeDefined();
  });

  it('requests stream usage unless the client chose stream_options', async () => {
    const gemini = await fakeGemini();
    const config = settings(gemini.baseUrl);
    const adapter = createWorkerAdapter(config.workers[0], config.resilience);
    closers.push(() => adapter.close());
    const messages = [{ role: 'user', content: 'Hi' }];
    for (const body of [
      { model: 'gemini/flash', messages, stream: true },
      {
        model: 'gemini/flash',
        messages,
        stream: true,
        stream_options: { include_usage: false },
      },
    ]) {
      const response = await adapter.chatStream(
        { model: 'gemini/flash', body },
        new AbortController().signal,
      );
      for await (const _chunk of response.body) void _chunk;
    }
    expect(gemini.bodies.map((body) => body.stream_options)).toEqual([
      { include_usage: true },
      { include_usage: false },
    ]);
    expect(gemini.bodies.every((body) => body.model === 'gemini-flash-x')).toBe(
      true,
    );
  });

  it('leaves the mock backend on its /v1 routes with metrics', () => {
    const config = resolveSecrets(
      validateConfig({
        ...raw('http://127.0.0.1:1'),
        workers: [
          {
            id: 'mock-1',
            backend: 'mock',
            baseUrl: 'http://127.0.0.1:1',
            models: { 'gemini/flash': 'x' },
            maxConcurrency: 1,
          },
        ],
      }),
      {},
    );
    const adapter = createWorkerAdapter(config.workers[0], config.resilience);
    closers.push(() => adapter.close());
    expect(adapter.metrics).toBeTypeOf('function');
    expect(adapter.probe).toBeUndefined();
  });
});

describe('gemini through the gateway', () => {
  it('lists and serves prefixed models with the official SDK', async () => {
    const gemini = await fakeGemini();
    const config = settings(gemini.baseUrl);
    const app = createApp(config);
    closers.push(() => app.close());
    const url = await app.listen({ port: 0, host: '127.0.0.1' });
    const client = new OpenAI({
      apiKey: 'unused',
      baseURL: `${url}/v1`,
      maxRetries: 0,
    });
    await vi.waitFor(
      async () => {
        const list = await client.models.list();
        expect(list.data.map((entry) => entry.id)).toEqual([
          'gemini/flash',
          'auto',
        ]);
      },
      // The first probe must finish; allow for a loaded test machine.
      { timeout: 5000 },
    );
    const completion = await client.chat.completions.create({
      model: 'gemini/flash',
      messages: [{ role: 'user', content: 'Hello' }],
    });
    expect(completion.model).toBe('gemini/flash');
    expect(completion.choices[0].message.content).toBe('Hello from Gemini');
    const stream = await client.chat.completions.create({
      model: 'gemini/flash',
      messages: [{ role: 'user', content: 'Hello' }],
      stream: true,
    });
    let text = '';
    for await (const chunk of stream)
      text += chunk.choices[0]?.delta.content ?? '';
    expect(text).toBe('Hi');
  });

  it('applies per-worker probe timing', async () => {
    vi.useFakeTimers();
    closers.push(async () => vi.useRealTimers());
    const config = settings('http://127.0.0.1:9/v1beta/openai', {
      health: { probeIntervalMs: 60000 },
    });
    const calls: number[] = [];
    const registry = new WorkerRegistry(config, () => ({
      chat: vi.fn(),
      chatStream: vi.fn(),
      listModels: vi.fn(),
      health: vi.fn(),
      probe: async () => {
        calls.push(Date.now());
        return { ok: true, latencyMs: 1, models: ['gemini-flash-x'] };
      },
      close: async () => {},
    }));
    closers.push(() => registry.close());
    await registry.probe('gemini-1');
    expect(registry.eligible('gemini/flash')).toHaveLength(1);
    // With 0.9–1.1 jitter, nothing fires by 50 s and the next probe lands by 70 s.
    await vi.advanceTimersByTimeAsync(50000);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(20000);
    expect(calls).toHaveLength(2);
  });
});

describe('probe cadence for hosted workers', () => {
  it('re-probes an unhealthy worker at the global interval, then slows down', async () => {
    vi.useFakeTimers();
    closers.push(async () => vi.useRealTimers());
    const config = settings('http://127.0.0.1:9/v1beta/openai', {
      health: { probeIntervalMs: 60000 },
    });
    let up = false;
    const calls: number[] = [];
    const registry = new WorkerRegistry(config, () => ({
      chat: vi.fn(),
      chatStream: vi.fn(),
      listModels: vi.fn(),
      health: vi.fn(),
      probe: async () => {
        calls.push(Date.now());
        if (!up) throw new Error('slow first probe');
        return { ok: true, latencyMs: 1, models: ['gemini-flash-x'] };
      },
      close: async () => {},
    }));
    closers.push(() => registry.close());
    const startedAt = Date.now();
    await registry.probe('gemini-1');
    expect(registry.entries.get('gemini-1')!.state.health).toBe('unhealthy');
    up = true;
    // Global default is 5 s (±10%): recovery needs two successes, ~11 s, not ~2 min.
    await vi.advanceTimersByTimeAsync(11000);
    expect(calls).toHaveLength(3);
    expect(registry.eligible('gemini/flash')).toHaveLength(1);
    // Back in rotation, the worker's own 60 s cadence applies again.
    await vi.advanceTimersByTimeAsync(50000);
    expect(calls).toHaveLength(3);
    expect(Date.now() - startedAt).toBe(61000);
  });
});

describe('upstream rate limits', () => {
  const twoModels = (baseUrl: string, extra: Record<string, unknown> = {}) =>
    resolveSecrets(
      validateConfig({
        ...raw(baseUrl),
        ...extra,
        models: [
          { ...model('gemini/pro'), quality: { chat: 0.9 } },
          { ...model('gemini/flash'), quality: { chat: 0.6 } },
        ],
        workers: [
          {
            id: 'gemini-1',
            backend: 'gemini',
            baseUrl,
            apiKeyEnv: 'GEMINI_API_KEY',
            models: {
              'gemini/pro': 'gemini-pro-x',
              'gemini/flash': 'gemini-flash-x',
            },
            maxConcurrency: 4,
          },
        ],
      }),
      { GEMINI_API_KEY: 'google-secret' },
    );
  async function gateway(
    limited: Map<string, number | null>,
    extra?: Record<string, unknown>,
  ) {
    const gemini = await fakeGemini(limited);
    const app = createApp(twoModels(gemini.baseUrl, extra));
    closers.push(() => app.close());
    const url = await app.listen({ port: 0, host: '127.0.0.1' });
    const send = (modelId: string) =>
      fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: modelId,
          messages: [{ role: 'user', content: 'Hi' }],
        }),
      });
    await vi.waitFor(
      async () => expect((await send('gemini/flash')).status).toBe(200),
      { timeout: 5000 },
    );
    gemini.bodies.length = 0;
    return { gemini, send };
  }
  const upstreamCalls = (
    bodies: Array<Record<string, unknown>>,
    name: string,
  ) => bodies.filter((body) => body.model === name).length;

  it('answers 429 with the provider delay and pauses only that model', async () => {
    const { gemini, send } = await gateway(new Map([['gemini-pro-x', 37]]));
    const first = await send('gemini/pro');
    expect(first.status).toBe(429);
    expect(first.headers.get('retry-after')).toBe('37');
    expect(await first.json()).toMatchObject({
      error: { code: 'upstream_rate_limited', type: 'rate_limit_error' },
    });
    // While paused the gateway answers itself instead of spending quota.
    const second = await send('gemini/pro');
    expect(second.status).toBe(429);
    expect(Number(second.headers.get('retry-after'))).toBeGreaterThan(30);
    expect(upstreamCalls(gemini.bodies, 'gemini-pro-x')).toBe(1);
    // The worker's other models are unaffected.
    expect((await send('gemini/flash')).status).toBe(200);
  });

  it('falls back to the configured pause without RetryInfo and resumes after it', async () => {
    const { gemini, send } = await gateway(new Map([['gemini-pro-x', null]]), {
      resilience: { upstreamRateLimit: { defaultCooldownMs: 300 } },
    });
    const first = await send('gemini/pro');
    expect(first.status).toBe(429);
    expect(first.headers.get('retry-after')).toBe('1');
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect((await send('gemini/pro')).status).toBe(429);
    expect(upstreamCalls(gemini.bodies, 'gemini-pro-x')).toBe(2);
  });

  it('lets auto fail over to the next model within the same request', async () => {
    const { gemini, send } = await gateway(new Map([['gemini-pro-x', 30]]));
    const response = await send('auto');
    expect(response.status).toBe(200);
    expect(response.headers.get('x-gateway-model')).toBe('gemini/flash');
    expect(response.headers.get('x-gateway-fallback')).toBe('true');
    expect(gemini.bodies.map((body) => body.model)).toEqual([
      'gemini-pro-x',
      'gemini-flash-x',
    ]);
    // Later auto requests skip the paused model without calling it.
    expect((await send('auto')).headers.get('x-gateway-model')).toBe(
      'gemini/flash',
    );
    expect(upstreamCalls(gemini.bodies, 'gemini-pro-x')).toBe(1);
  });

  it('keeps the circuit breaker closed and reports pauses to the admin plane', async () => {
    const config = twoModels('http://127.0.0.1:9/v1beta/openai');
    const registry = new WorkerRegistry(config, () => ({
      chat: vi.fn(),
      chatStream: vi.fn(),
      listModels: vi.fn(),
      health: vi.fn(),
      probe: async () => ({
        ok: true,
        latencyMs: 1,
        models: ['gemini-pro-x', 'gemini-flash-x'],
      }),
      close: async () => {},
    }));
    closers.push(() => registry.close());
    await registry.probe('gemini-1');
    const entry = registry.entries.get('gemini-1')!;
    registry.coolDown('gemini-1', 'gemini/pro', 60000);
    expect(registry.coolingDown(entry, 'gemini/pro')).toBe(true);
    expect(registry.coolingDown(entry, 'gemini/flash')).toBe(false);
    expect(Object.keys(registry.rateLimitedModels(entry)!)).toEqual([
      'gemini/pro',
    ]);
    expect(registry.cooldownRemaining('gemini/pro')).toBeGreaterThan(59000);
    expect(registry.cooldownRemaining('gemini/flash')).toBeUndefined();
    expect(entry.state.breaker).toBe('closed');
  });
});
