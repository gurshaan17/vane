import { afterEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { validateConfig } from '@gateway/shared';
import { createWorkerAdapter } from './adapter.js';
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
  models: [model('deepseek/deepseek-flash')],
  workers: [
    {
      id: 'deepseek',
      backend: 'deepseek',
      baseUrl,
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      models: { 'deepseek/deepseek-flash': 'deepseek-flash' },
      maxConcurrency: 4,
      ...worker,
    },
  ],
});
const settings = (baseUrl: string) =>
  resolveSecrets(validateConfig(raw(baseUrl)), {
    DEEPSEEK_API_KEY: 'deepseek-secret',
  });

/** DeepSeek's OpenAI-format API as observed: bare model IDs at /models, no /health. */
async function fakeDeepSeek() {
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
  server.get('/models', async () => ({
    object: 'list',
    data: [
      { id: 'deepseek-flash', object: 'model', owned_by: 'deepseek' },
      { id: 'deepseek-v4-pro', object: 'model', owned_by: 'deepseek' },
    ],
  }));
  server.post('/chat/completions', async (req, reply) => {
    const body = req.body as Record<string, unknown>;
    bodies.push(body);
    if (body.stream) {
      reply.raw.writeHead(200, { 'content-type': 'text/event-stream' });
      reply.raw.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: 'hm', content: 'Hi' } }] })}\n\n`,
      );
      reply.raw.end('data: [DONE]\n\n');
      return reply;
    }
    return {
      id: 'x',
      object: 'chat.completion',
      model: body.model,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: 'Hi',
            reasoning_content: 'hm',
          },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
    };
  });
  const origin = await server.listen({ port: 0, host: '127.0.0.1' });
  return { baseUrl: origin, requests, bodies };
}

describe('deepseek backend configuration', () => {
  it('requires a key and HTTPS outside loopback', () => {
    expect(() =>
      validateConfig(raw('https://api.deepseek.com', { apiKeyEnv: undefined })),
    ).toThrow(/workers\.0\.apiKeyEnv: Required for the deepseek backend/);
    expect(() => validateConfig(raw('http://api.deepseek.com'))).toThrow(
      /workers\.0\.baseUrl: The deepseek backend requires HTTPS/,
    );
    expect(() => validateConfig(raw('https://api.deepseek.com'))).not.toThrow();
  });
});

describe('deepseek adapter', () => {
  it('probes with one /models call and sends the key', async () => {
    const deepseek = await fakeDeepSeek();
    const config = settings(deepseek.baseUrl);
    const adapter = createWorkerAdapter(config.workers[0], config.resilience);
    closers.push(() => adapter.close());
    expect(adapter.metrics).toBeUndefined();
    const result = await adapter.probe!(new AbortController().signal);
    expect(result).toMatchObject({
      ok: true,
      models: ['deepseek-flash', 'deepseek-v4-pro'],
    });
    expect(deepseek.requests).toEqual([
      { method: 'GET', url: '/models', auth: 'Bearer deepseek-secret' },
    ]);
  });

  it('translates the model, asks for stream usage and reports the canonical ID', async () => {
    const deepseek = await fakeDeepSeek();
    const config = settings(deepseek.baseUrl);
    const adapter = createWorkerAdapter(config.workers[0], config.resilience);
    closers.push(() => adapter.close());
    const messages = [{ role: 'user', content: 'Hi' }];
    const reply = await adapter.chat(
      {
        model: 'deepseek/deepseek-flash',
        body: { model: 'deepseek/deepseek-flash', messages },
      },
      new AbortController().signal,
    );
    expect(reply.body.model).toBe('deepseek/deepseek-flash');
    const stream = await adapter.chatStream(
      {
        model: 'deepseek/deepseek-flash',
        body: { model: 'deepseek/deepseek-flash', messages, stream: true },
      },
      new AbortController().signal,
    );
    let text = '';
    for await (const chunk of stream.body) text += String(chunk);
    expect(text).toContain('reasoning_content');
    expect(deepseek.bodies.map((body) => body.model)).toEqual([
      'deepseek-flash',
      'deepseek-flash',
    ]);
    expect(deepseek.bodies[1].stream_options).toEqual({ include_usage: true });
  });
});
