import Fastify from 'fastify';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  validateConfig,
  type AdminDecisions,
  type AdminStats,
} from '@gateway/shared';
import { loadConfig, resolveSecrets, type ResolvedConfig } from './config.js';
import { createApp } from './app.js';
import { createAdminApp } from './admin.js';
import { hashKey } from './auth.js';

const closers: Array<() => Promise<unknown>> = [];
const drains: Array<() => void> = [];
afterEach(async () => {
  for (const drain of drains.splice(0)) drain();
  for (const close of closers.splice(0).reverse()) await close();
});

async function fakeWorker() {
  const gates: Array<() => void> = [];
  const state = { hold: false, calls: 0 };
  const worker = Fastify();
  worker.get('/health', async () => ({ ok: true }));
  worker.get('/v1/models', async () => ({ data: [{ id: 'm' }] }));
  worker.post('/v1/chat/completions', async () => {
    state.calls++;
    if (state.hold) await new Promise<void>((resolve) => gates.push(resolve));
    return {
      id: `c${state.calls}`,
      created: 1,
      model: 'm',
      object: 'chat.completion',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'ok' },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    };
  });
  const baseUrl = await worker.listen({ port: 0, host: '127.0.0.1' });
  closers.push(() => worker.close());
  drains.push(() => gates.splice(0).forEach((gate) => gate()));
  return {
    baseUrl,
    state,
    pending: () => gates.length,
    release: () => gates.splice(0).forEach((gate) => gate()),
  };
}

const SECRETS = {
  ops: 'sk-ops',
  team: 'sk-team',
  fresh: 'sk-fresh',
  worker: 'sk-worker-secret',
};
const ENV = {
  KEY_OPS: hashKey(SECRETS.ops),
  KEY_TEAM: hashKey(SECRETS.team),
  KEY_FRESH: hashKey(SECRETS.fresh),
  WORKER_KEY: SECRETS.worker,
};
const limits = { rpm: 1000, tpm: 100_000, maxConcurrent: 10 };
const key = (id: string, roles: string[]) => ({
  id,
  name: id,
  hashEnv: `KEY_${id.toUpperCase()}`,
  roles,
  allowedModels: ['*'],
  limits,
});

function rawConfig(baseUrl: string, overrides: Record<string, unknown> = {}) {
  return {
    logging: { level: 'silent' },
    server: { shutdownGraceMs: 30_000 },
    auth: { keys: [key('ops', ['admin']), key('team', ['client'])] },
    models: [
      {
        id: 'm',
        capabilities: ['chat', 'streaming'],
        contextWindow: 8192,
        qualitySource: 'placeholder',
        quality: { chat: 0.5 },
        baseline: { ttftMs: 0, tokensPerSec: 100 },
      },
    ],
    workers: [
      {
        id: 'w1',
        backend: 'mock',
        baseUrl,
        apiKeyEnv: 'WORKER_KEY',
        models: { m: 'm' },
        maxConcurrency: 8,
      },
    ],
    ...overrides,
  };
}
const resolve = (raw: unknown): ResolvedConfig =>
  resolveSecrets(validateConfig(raw), ENV);

async function setup(
  overrides: Record<string, unknown> = {},
  options: { reloadable?: boolean } = {},
) {
  const worker = await fakeWorker();
  // The "configuration source": tests edit it, then reload.
  const source = { raw: rawConfig(worker.baseUrl, overrides) as unknown };
  const app = createApp(resolve(source.raw), {
    ...(options.reloadable !== false && {
      loadConfig: async () => resolve(source.raw),
    }),
  });
  closers.push(() => app.close());
  const admin = createAdminApp(app.runtime);
  closers.push(() => admin.close());
  await app.ready();
  await admin.ready();
  const adminGet = (url: string, secret: string | null = SECRETS.ops) =>
    admin.inject({
      method: 'GET',
      url,
      headers: secret ? { authorization: `Bearer ${secret}` } : {},
    });
  const reload = (secret = SECRETS.ops) =>
    admin.inject({
      method: 'POST',
      url: '/admin/config/reload',
      headers: { authorization: `Bearer ${secret}` },
    });
  const chat = (secret = SECRETS.team, body: Record<string, unknown> = {}) =>
    app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${secret}` },
      payload: {
        model: 'm',
        messages: [{ role: 'user', content: 'Hi' }],
        ...body,
      },
    });
  return { app, admin, worker, source, adminGet, reload, chat };
}

const ENDPOINTS = [
  '/admin/stats',
  '/admin/workers',
  '/admin/models',
  '/admin/decisions',
  '/admin/config',
];

describe('admin listener', () => {
  it('requires an admin key on every route', async () => {
    const { admin, adminGet } = await setup();
    for (const url of ENDPOINTS) {
      const missing = await adminGet(url, null);
      expect(missing.statusCode).toBe(401);
      expect(missing.headers['www-authenticate']).toBe('Bearer');
      expect((await adminGet(url, 'sk-wrong')).statusCode).toBe(401);
      const client = await adminGet(url, SECRETS.team);
      expect(client.statusCode).toBe(403);
      expect(client.json().error.code).toBe('permission_denied');
      expect((await adminGet(url)).statusCode).toBe(200);
    }
    const reload = await admin.inject({
      method: 'POST',
      url: '/admin/config/reload',
      headers: { authorization: `Bearer ${SECRETS.team}` },
    });
    expect(reload.statusCode).toBe(403);
    expect((await adminGet('/admin/nothing')).statusCode).toBe(404);
  });

  it('is open in open mode, like the public API', async () => {
    const { adminGet } = await setup({ auth: { keys: [] } });
    expect((await adminGet('/admin/stats', null)).statusCode).toBe(200);
  });

  it('keeps admin routes off the public listener', async () => {
    const { app } = await setup();
    const response = await app.inject({
      method: 'GET',
      url: '/admin/stats',
      headers: { authorization: `Bearer ${SECRETS.ops}` },
    });
    expect(response.statusCode).toBe(404);
  });

  it('redacts every secret from the effective configuration', async () => {
    const { adminGet } = await setup();
    const response = await adminGet('/admin/config');
    const text = response.body;
    for (const secret of [...Object.values(SECRETS), ...Object.values(ENV)])
      expect(text).not.toContain(secret);
    const body = response.json();
    expect(body.version).toBe(1);
    expect(body.config.auth.keys[0].hash).toBe('[REDACTED]');
    expect(body.config.workers[0].apiKey).toBe('[REDACTED]');
    expect(body.config.workers[0].apiKeyEnv).toBe('WORKER_KEY');
  });

  it('reports workers, models, decisions and live stats', async () => {
    const { adminGet, chat } = await setup();
    await chat();
    await chat(SECRETS.team, { temperature: 0 });
    await chat(SECRETS.team, { temperature: 0 }); // cache hit
    await chat(SECRETS.team, { model: 'missing' }); // 404

    const workers = (await adminGet('/admin/workers')).json();
    expect(workers.workers).toEqual([
      expect.objectContaining({
        id: 'w1',
        health: expect.stringMatching(/^(healthy|degraded)$/),
        breaker: 'closed',
        inFlight: 0,
        maxConcurrency: 8,
        models: ['m'],
        loadedModels: ['m'],
      }),
    ]);
    expect(workers.workers[0]).not.toHaveProperty('apiKey');

    const models = (await adminGet('/admin/models')).json();
    expect(models.models).toEqual([
      expect.objectContaining({
        id: 'm',
        baseline: { ttftMs: 0, tokensPerSec: 100 },
        live: null,
        eligibleWorkers: ['w1'],
        qualitySource: 'placeholder',
      }),
    ]);

    const decisions: AdminDecisions = (
      await adminGet('/admin/decisions?limit=2')
    ).json();
    expect(decisions.capacity).toBe(1000);
    expect(decisions.decisions).toHaveLength(2);
    // Newest first.
    expect(decisions.decisions.map((decision) => decision.status)).toEqual([
      404, 200,
    ]);
    expect(decisions.decisions[1].cache).toBe('hit');
    for (const limit of ['0', '-1', 'abc', '1.5'])
      expect(
        (await adminGet(`/admin/decisions?limit=${limit}`)).statusCode,
      ).toBe(400);

    const stats: AdminStats = (await adminGet('/admin/stats')).json();
    expect(stats).toMatchObject({
      configVersion: 1,
      inFlight: 0,
      totals: { requests: 4, errors: 0, cacheHits: 1, coalesced: 0 },
      cache: { entries: 1 },
      window: {
        seconds: 60,
        requests: 4,
        errorRate: 0,
        cacheHitRate: 0.5,
        models: { m: { requests: 3, errors: 0 } },
      },
    });
    expect(stats.window.latencyMs).toEqual({
      p50: expect.any(Number),
      p95: expect.any(Number),
      p99: expect.any(Number),
    });
    expect(stats.workers).toHaveLength(1);
    expect(stats.eventLoopDelayMs).toEqual({
      p50: expect.any(Number),
      p99: expect.any(Number),
      max: expect.any(Number),
    });
  });
});

describe('configuration reload', () => {
  it('swaps a valid configuration and applies key changes to new requests', async () => {
    const { app, source, reload, chat, adminGet } = await setup();
    expect((await chat(SECRETS.fresh)).statusCode).toBe(401);
    source.raw = {
      ...(source.raw as object),
      auth: { keys: [key('ops', ['admin']), key('fresh', ['client'])] },
      limits: { maxGlobalInFlight: 7 },
    };
    const response = await reload();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      version: 2,
      previousVersion: 1,
      changed: expect.arrayContaining(['auth', 'limits']),
    });
    expect(response.json().changed).not.toContain('models');
    // The revoked key is rejected; the new key works.
    expect((await chat(SECRETS.team)).statusCode).toBe(401);
    expect((await chat(SECRETS.fresh)).statusCode).toBe(200);
    expect(app.runtime.admission.maxGlobalInFlight).toBe(7);
    expect((await adminGet('/admin/config')).json().version).toBe(2);
    // The idle previous generation is closed right away.
    await vi.waitFor(() => expect(app.runtime.live).toHaveLength(1));
  });

  it('rejects invalid configuration and keeps serving the old one', async () => {
    const { app, source, reload, chat } = await setup();
    const valid = source.raw;
    const cases: Array<[unknown, RegExp]> = [
      [{ ...(valid as object), models: [] }, /models/],
      [{ ...(valid as object), workers: 'nope' }, /workers/],
      [
        {
          ...(valid as object),
          auth: { keys: [{ ...key('ghost', ['client']), hashEnv: 'NOPE' }] },
        },
        /Missing required secret/,
      ],
      [
        { ...(valid as object), server: { port: 9999 } },
        /require a restart.*server/,
      ],
      [
        { ...(valid as object), cache: { store: 'redis' } },
        /require a restart.*cache\.store/,
      ],
    ];
    for (const [raw, message] of cases) {
      source.raw = raw;
      const response = await reload();
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('invalid_config');
      expect(response.json().error.message).toMatch(message);
      expect(app.runtime.current.version).toBe(1);
      expect((await chat()).statusCode).toBe(200);
    }
    expect(app.runtime.live).toHaveLength(1);
  });

  it('reports YAML errors from the configuration file', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'vane-reload-'));
    closers.push(() => rm(directory, { recursive: true, force: true }));
    const worker = await fakeWorker();
    const path = join(directory, 'gateway.yaml');
    await writeFile(path, JSON.stringify(rawConfig(worker.baseUrl)));
    const app = createApp(await loadConfig(path, ENV), {
      loadConfig: () => loadConfig(path, ENV),
    });
    closers.push(() => app.close());
    await app.ready();
    await writeFile(path, 'models: [unterminated');
    await expect(app.runtime.reload()).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringMatching(/Invalid YAML/),
    });
    await writeFile(
      path,
      JSON.stringify(
        rawConfig(worker.baseUrl, { limits: { maxGlobalInFlight: 3 } }),
      ),
    );
    await expect(app.runtime.reload()).resolves.toMatchObject({ version: 2 });
  });

  it('re-reads included catalogs on reload, adding and removing models', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'vane-reload-'));
    closers.push(() => rm(directory, { recursive: true, force: true }));
    const worker = await fakeWorker();
    const path = join(directory, 'gateway.yaml');
    const catalog = join(directory, 'catalog.yaml');
    await writeFile(
      path,
      JSON.stringify(rawConfig(worker.baseUrl, { include: ['catalog.yaml'] })),
    );
    await writeFile(catalog, '');
    const app = createApp(await loadConfig(path, ENV), {
      loadConfig: () => loadConfig(path, ENV),
    });
    closers.push(() => app.close());
    await app.ready();
    const ids = () =>
      app.runtime.current.config.models.map((model) => model.id);
    expect(ids()).toEqual(['m']);
    const base = rawConfig(worker.baseUrl);
    await writeFile(
      catalog,
      JSON.stringify({
        models: [{ ...base.models[0], id: 'm2' }],
        workers: [{ ...base.workers[0], id: 'w2', models: { m2: 'm' } }],
      }),
    );
    await expect(app.runtime.reload()).resolves.toMatchObject({ version: 2 });
    expect(ids()).toEqual(['m', 'm2']);
    await writeFile(catalog, '');
    await expect(app.runtime.reload()).resolves.toMatchObject({ version: 3 });
    expect(ids()).toEqual(['m']);
  });

  it('refuses concurrent reloads and reloads without a source', async () => {
    const { app, reload } = await setup();
    const first = reload();
    const second = reload();
    const statuses = (await Promise.all([first, second])).map(
      (response) => response.statusCode,
    );
    expect(statuses.sort()).toEqual([200, 409]);
    expect(app.runtime.current.version).toBe(2);

    const fixed = await setup({}, { reloadable: false });
    const response = await fixed.reload();
    expect(response.statusCode).toBe(501);
  });

  it('does not interrupt active requests; the old generation retires after them', async () => {
    const { app, worker, source, reload, chat } = await setup();
    worker.state.hold = true;
    const active = chat();
    await vi.waitFor(() => expect(worker.pending()).toBe(1));
    const oldRegistry = app.workerRegistry;
    source.raw = {
      ...(source.raw as object),
      models: [
        {
          ...(source.raw as { models: object[] }).models[0],
          aliases: ['m-alias'],
        },
      ],
    };
    expect((await reload()).statusCode).toBe(200);
    expect(app.runtime.live.map((generation) => generation.version)).toEqual([
      2, 1,
    ]);
    expect(app.workerRegistry).not.toBe(oldRegistry);
    expect(oldRegistry.entries.get('w1')!.state.inFlight).toBe(1);
    // New requests use the new generation, including the new alias.
    worker.state.hold = false;
    const fresh = await chat(SECRETS.team, { model: 'm-alias' });
    expect(fresh.statusCode).toBe(200);
    worker.release();
    const response = await active;
    expect(response.statusCode).toBe(200);
    expect(response.json().choices[0].message.content).toBe('ok');
    await vi.waitFor(() => expect(app.runtime.live).toHaveLength(1));
    expect(oldRegistry.entries.get('w1')!.state.inFlight).toBe(0);
    expect(app.runtime.current.leases).toBe(0);
  });

  it('bounds retirement by the shutdown grace period', async () => {
    const { app, worker, source, reload, chat } = await setup({
      server: { shutdownGraceMs: 100 },
    });
    worker.state.hold = true;
    const active = chat();
    await vi.waitFor(() => expect(worker.pending()).toBe(1));
    const oldRegistry = app.workerRegistry;
    source.raw = {
      ...(source.raw as object),
      limits: { maxGlobalInFlight: 9 },
    };
    expect((await reload()).statusCode).toBe(200);
    // After the grace period the old generation stops admitting work.
    await vi.waitFor(() =>
      expect(oldRegistry.entries.get('w1')!.state.health).toBe('draining'),
    );
    worker.release();
    expect((await active).statusCode).toBe(200);
    await vi.waitFor(() => expect(app.runtime.live).toHaveLength(1));
  });

  it('invalidates cached responses when models or keys change', async () => {
    const { app, source, reload, chat } = await setup();
    await chat(SECRETS.team, { temperature: 0 });
    expect(app.responseCache.size).toBe(1);
    source.raw = {
      ...(source.raw as object),
      limits: { maxGlobalInFlight: 9 },
    };
    await reload();
    expect(app.responseCache.size).toBe(1);
    source.raw = {
      ...(source.raw as object),
      auth: { keys: [key('ops', ['admin']), key('team', ['client', 'bench'])] },
    };
    await reload();
    expect(app.responseCache.size).toBe(0);
    // Resizing the cache rebuilds the store.
    await chat(SECRETS.team, { temperature: 0 });
    const before = app.responseCache;
    source.raw = { ...(source.raw as object), cache: { maxEntries: 10 } };
    await reload();
    expect(app.responseCache).not.toBe(before);
  });

  it('keeps quota buckets across reloads', async () => {
    const { source, reload, chat } = await setup();
    const first = await chat();
    const remaining = Number(first.headers['x-ratelimit-remaining-requests']);
    source.raw = {
      ...(source.raw as object),
      limits: { maxGlobalInFlight: 9 },
    };
    await reload();
    const second = await chat();
    expect(Number(second.headers['x-ratelimit-remaining-requests'])).toBe(
      remaining - 1,
    );
  });
});
