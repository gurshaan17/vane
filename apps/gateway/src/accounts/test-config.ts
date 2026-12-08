import Fastify from 'fastify';
import { validateConfig } from '@gateway/shared';
import { hashKey } from '../auth.js';
import { resolveSecrets } from '../config.js';

export const ADMIN_SECRET = 'sk-admin-test';

/**
 * A small accounts-enabled configuration for tests. Without `workerUrl` the
 * worker is unreachable, which is enough for routes that never dispatch.
 */
export function accountsConfig(
  overrides: Record<string, unknown> = {},
  workerUrl = 'http://127.0.0.1:1',
) {
  return resolveSecrets(
    validateConfig({
      logging: { level: 'silent' },
      health: { probeTimeoutMs: 200 },
      database: {},
      accounts: { session: { secureCookie: false } },
      auth: {
        keys: [
          {
            id: 'ops',
            name: 'Ops',
            hashEnv: 'KEY_OPS',
            roles: ['admin', 'client'],
            allowedModels: ['*'],
            limits: { rpm: 1000, tpm: 1_000_000, maxConcurrent: 100 },
          },
        ],
      },
      // m is priced ($1 in, $4 out per million tokens); n has no price.
      models: ['m', 'n'].map((id) => ({
        id,
        capabilities: ['chat', 'streaming'],
        contextWindow: 100_000,
        qualitySource: 'placeholder',
        quality: {},
        baseline: { ttftMs: 0, tokensPerSec: 1 },
        ...(id === 'm' && { pricing: { inputPer1M: 1, outputPer1M: 4 } }),
      })),
      workers: [
        {
          id: 'w',
          baseUrl: workerUrl,
          backend: 'mock',
          models: { m: 'm', n: 'n' },
          maxConcurrency: 8,
        },
      ],
      ...overrides,
    }),
    { MONGODB_URI: 'mongodb://unused', KEY_OPS: hashKey(ADMIN_SECRET) },
  );
}

export interface FakeWorker {
  url: string;
  calls: Array<Record<string, unknown>>;
  /** Usage reported for the next responses; null reports none. */
  usage: Record<string, number> | null;
  /** Streams stop after this many content chunks without [DONE]. */
  breakAfter?: number;
  close(): Promise<void>;
}

/** An OpenAI-style worker that answers every chat with fixed usage. */
export async function fakeWorker(): Promise<FakeWorker> {
  const app = Fastify();
  const worker: FakeWorker = {
    url: '',
    calls: [],
    usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
    close: () => app.close(),
  };
  app.get('/health', async () => ({ ok: true }));
  app.get('/v1/models', async () => ({ data: [{ id: 'm' }, { id: 'n' }] }));
  app.post<{ Body: Record<string, unknown> }>(
    '/v1/chat/completions',
    async (request, reply) => {
      worker.calls.push(request.body);
      const { model, stream } = request.body;
      if (!stream)
        return {
          id: 'c',
          object: 'chat.completion',
          model,
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'hello' },
              finish_reason: 'stop',
            },
          ],
          ...(worker.usage && { usage: worker.usage }),
        };
      reply.hijack();
      reply.raw.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (delta: Record<string, unknown>, extra = {}) =>
        `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta }], ...extra })}\n\n`;
      const words = ['hel', 'lo', ' there'];
      for (const [i, word] of words.entries()) {
        if (worker.breakAfter !== undefined && i >= worker.breakAfter) {
          reply.raw.destroy();
          return;
        }
        reply.raw.write(chunk({ content: word }));
        // Let a stream that will break reach the client before it does.
        if (worker.breakAfter !== undefined)
          await new Promise((resolve) => setTimeout(resolve, 20));
      }
      if (worker.usage)
        reply.raw.write(
          `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', model, choices: [], usage: worker.usage })}\n\n`,
        );
      reply.raw.end('data: [DONE]\n\n');
    },
  );
  worker.url = await app.listen({ port: 0, host: '127.0.0.1' });
  return worker;
}
