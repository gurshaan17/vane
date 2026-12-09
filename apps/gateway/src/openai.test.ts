import { afterEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { validateConfig } from '@gateway/shared';
import { adaptOpenAIBody, createWorkerAdapter } from './adapter.js';
import { resolveSecrets } from './config.js';

const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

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
  models: [model('openai/gpt-6-luna'), model('openai/gpt-4o-mini')],
  workers: [
    {
      id: 'openai',
      backend: 'openai',
      baseUrl,
      apiKeyEnv: 'OPENAI_API_KEY',
      models: {
        'openai/gpt-6-luna': 'gpt-6-luna',
        'openai/gpt-4o-mini': 'gpt-4o-mini',
      },
      maxConcurrency: 4,
      ...worker,
    },
  ],
});
const settings = (baseUrl: string) =>
  resolveSecrets(validateConfig(raw(baseUrl)), {
    OPENAI_API_KEY: 'openai-secret',
  });

/** OpenAI's chat API as observed: /v1 base, bare model IDs, no /health. */
async function fakeOpenAI() {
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
  server.get('/v1/models', async () => ({
    object: 'list',
    data: [
      { id: 'gpt-6-luna', object: 'model', owned_by: 'openai' },
      { id: 'gpt-4o-mini', object: 'model', owned_by: 'system' },
    ],
  }));
  server.post('/v1/chat/completions', async (req) => {
    const body = req.body as Record<string, unknown>;
    bodies.push(body);
    return {
      id: 'x',
      object: 'chat.completion',
      model: body.model,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'Hi' },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
    };
  });
  const origin = await server.listen({ port: 0, host: '127.0.0.1' });
  return { baseUrl: `${origin}/v1`, requests, bodies };
}

describe('openai backend configuration', () => {
  it('requires a key and HTTPS outside loopback', () => {
    expect(() =>
      validateConfig(
        raw('https://api.openai.com/v1', { apiKeyEnv: undefined }),
      ),
    ).toThrow(/workers\.0\.apiKeyEnv: Required for the openai backend/);
    expect(() => validateConfig(raw('http://api.openai.com/v1'))).toThrow(
      /workers\.0\.baseUrl: The openai backend requires HTTPS/,
    );
    expect(() =>
      validateConfig(raw('https://api.openai.com/v1')),
    ).not.toThrow();
  });
});

describe('openai request dialect', () => {
  it('renames max_tokens, keeping an explicit max_completion_tokens', () => {
    const renamed: Record<string, unknown> = { max_tokens: 50 };
    adaptOpenAIBody(renamed, 'gpt-4o-mini');
    expect(renamed).toEqual({ max_completion_tokens: 50 });
    const both: Record<string, unknown> = {
      max_tokens: 50,
      max_completion_tokens: 80,
    };
    adaptOpenAIBody(both, 'gpt-4o-mini');
    expect(both).toEqual({ max_completion_tokens: 80 });
  });

  it('drops sampling knobs only for reasoning models and keeps stop', () => {
    const sampling = {
      temperature: 0.2,
      top_p: 0.9,
      presence_penalty: 0.5,
      frequency_penalty: 0.5,
      stop: ['END'],
      seed: 1,
    };
    // As OpenAI answered on 2026-12-09: these refuse temperature, top_p and penalties.
    for (const name of [
      'gpt-6-luna',
      'gpt-6.2-sol',
      'gpt-6-astra',
      'gpt-5.6-luna',
      'gpt-5.6-terra',
      'gpt-5.5',
      'gpt-5',
      'gpt-5-mini',
      'gpt-5-nano',
      'o3',
    ]) {
      const body: Record<string, unknown> = { ...sampling };
      adaptOpenAIBody(body, name);
      expect(body).toEqual({ stop: ['END'], seed: 1 });
    }
    for (const name of [
      'gpt-4o-mini',
      'gpt-4o',
      'gpt-4.1',
      'gpt-5.4',
      'gpt-5.4-mini',
      'gpt-5.2',
      'gpt-5.1',
      'gpt-4.1-mini',
    ]) {
      const body: Record<string, unknown> = { ...sampling };
      adaptOpenAIBody(body, name);
      expect(body).toEqual(sampling);
    }
  });
});

describe('openai adapter', () => {
  it('probes with one /models call and sends the key', async () => {
    const openai = await fakeOpenAI();
    const config = settings(openai.baseUrl);
    const adapter = createWorkerAdapter(config.workers[0], config.resilience);
    closers.push(() => adapter.close());
    expect(adapter.metrics).toBeUndefined();
    const result = await adapter.probe!(new AbortController().signal);
    expect(result).toMatchObject({
      ok: true,
      models: ['gpt-6-luna', 'gpt-4o-mini'],
    });
    expect(openai.requests).toEqual([
      { method: 'GET', url: '/v1/models', auth: 'Bearer openai-secret' },
    ]);
  });

  it('sends the translated body and reports the canonical ID', async () => {
    const openai = await fakeOpenAI();
    const config = settings(openai.baseUrl);
    const adapter = createWorkerAdapter(config.workers[0], config.resilience);
    closers.push(() => adapter.close());
    const reply = await adapter.chat(
      {
        model: 'openai/gpt-6-luna',
        body: {
          model: 'openai/gpt-6-luna',
          messages: [{ role: 'user', content: 'Hi' }],
          max_tokens: 64,
          temperature: 0.3,
        },
      },
      new AbortController().signal,
    );
    expect(reply.body.model).toBe('openai/gpt-6-luna');
    expect(openai.bodies).toEqual([
      {
        model: 'gpt-6-luna',
        messages: [{ role: 'user', content: 'Hi' }],
        max_completion_tokens: 64,
      },
    ]);
  });
});
