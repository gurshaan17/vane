import { describe, expect, it, vi } from 'vitest';
import { AdminError, api, getAdmin, isStats } from './api.js';

const stats = {
  at: 1,
  uptimeMs: 10,
  configVersion: 1,
  inFlight: 0,
  window: { seconds: 60, requests: 0, ratePerSec: 0 },
  totals: { requests: 0, errors: 0, cacheHits: 0, coalesced: 0 },
  cache: { entries: 0, bytes: 0 },
  workers: [
    {
      id: 'w1',
      health: 'healthy',
      breaker: 'closed',
      inFlight: 0,
      maxConcurrency: 4,
    },
  ],
  eventLoopDelayMs: { p50: 0, p99: 0, max: 0 },
};

const respond = (status: number, body: unknown) =>
  vi.fn(
    async () =>
      new Response(typeof body === 'string' ? body : JSON.stringify(body), {
        status,
      }),
  );

const failure = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return error as AdminError;
  }
  throw new Error('expected a failure');
};

describe('admin client', () => {
  it('returns validated data and sends the key only when one is set', async () => {
    const fetch = respond(200, stats);
    await expect(api.stats({ fetch, key: 'sk-admin' })).resolves.toEqual(stats);
    const [path, init] = fetch.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(path).toBe('/admin/stats');
    expect((init.headers as Record<string, string>).authorization).toBe(
      'Bearer sk-admin',
    );
    await api.stats({ fetch });
    const [, bare] = fetch.mock.calls[1] as unknown as [string, RequestInit];
    expect(bare.headers).not.toHaveProperty('authorization');
  });

  it('turns failures into actionable errors', async () => {
    const cases: Array<[typeof fetch, string, number | undefined]> = [
      [
        respond(401, { error: { message: 'Missing API key' } }),
        'unauthorized',
        401,
      ],
      [respond(403, {}), 'forbidden', 403],
      [respond(502, ''), 'offline', 502],
      [
        respond(503, { error: { message: 'Gateway is shutting down' } }),
        'http',
        503,
      ],
      [respond(200, '<html>not json</html>'), 'invalid', 200],
      [respond(200, { ...stats, workers: 'nope' }), 'invalid', 200],
      [
        vi.fn(async () => {
          throw new TypeError('fetch failed');
        }),
        'offline',
        undefined,
      ],
    ];
    for (const [fetch, kind, status] of cases) {
      const error = await failure(api.stats({ fetch }));
      expect(error).toBeInstanceOf(AdminError);
      expect(error.kind).toBe(kind);
      expect(error.status).toBe(status);
      expect(error.message.length).toBeGreaterThan(10);
    }
    const http = await failure(
      api.stats({
        fetch: respond(503, { error: { message: 'Gateway is shutting down' } }),
      }),
    );
    expect(http.message).toBe('Gateway is shutting down');
  });

  it('reports timeouts and passes caller aborts through', async () => {
    const hang = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) =>
          init?.signal?.addEventListener('abort', () =>
            reject(init.signal!.reason),
          ),
        ),
    );
    const timedOut = await failure(
      getAdmin('/admin/stats', isStats, { fetch: hang, timeoutMs: 10 }),
    );
    expect(timedOut.kind).toBe('timeout');
    const controller = new AbortController();
    const aborted = getAdmin('/admin/stats', isStats, {
      fetch: hang,
      signal: controller.signal,
    });
    controller.abort(new Error('unmounted'));
    await expect(aborted).rejects.toThrow('unmounted');
  });

  it('validates models and decisions', async () => {
    await expect(
      api.models({
        fetch: respond(200, { models: [{ id: 'm', eligibleWorkers: [] }] }),
      }),
    ).resolves.toBeDefined();
    await expect(
      api.decisions(5, {
        fetch: respond(200, {
          capacity: 10,
          decisions: [{ requestId: 'r', status: 200 }],
        }),
      }),
    ).resolves.toMatchObject({ capacity: 10 });
    expect(
      (
        await failure(
          api.decisions(5, { fetch: respond(200, { decisions: [] }) }),
        )
      ).kind,
    ).toBe('invalid');
  });
});
