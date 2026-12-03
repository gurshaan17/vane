import Fastify from 'fastify';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { validateConfig, type AdminDecisions } from '@gateway/shared';
import { resolveSecrets } from './config.js';
import { createApp } from './app.js';
import { createAdminApp } from './admin.js';
import { hashKey } from './auth.js';
import { GatewayMetrics } from './metrics.js';
import { Telemetry } from './tracing.js';
import { LoopMonitor } from './loop.js';
import type { FinalizedRequest } from './lifecycle.js';

const closers: Array<() => Promise<unknown>> = [];
const drains: Array<() => void> = [];
afterEach(async () => {
  for (const drain of drains.splice(0)) drain();
  for (const close of closers.splice(0).reverse()) await close();
});

const PROMPT = 'confidential-prompt-text';
const INBOUND_TRACE = '0af7651916cd43dd8448eb211c80319c';
const INBOUND = `00-${INBOUND_TRACE}-b7ad6b7169203331-01`;

/** One server standing in for every worker; it can fail the first call and hold responses. */
async function fakeWorker() {
  const gates: Array<() => void> = [];
  const state = {
    hold: false,
    failFirst: false,
    calls: 0,
    traceparents: [] as string[],
  };
  const worker = Fastify();
  worker.get('/health', async () => ({ ok: true }));
  worker.get('/v1/models', async () => ({ data: [{ id: 'm' }] }));
  worker.post('/v1/chat/completions', async (request, reply) => {
    const body = request.body as Record<string, unknown>;
    state.calls++;
    state.traceparents.push(String(request.headers.traceparent));
    if (state.failFirst && state.calls === 1) return reply.code(503).send({});
    const base = { id: 'c', created: 1, model: 'm' };
    const usage = { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 };
    if (!body.stream) {
      if (state.hold) await new Promise<void>((r) => gates.push(r));
      return {
        ...base,
        object: 'chat.completion',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'answer' },
            finish_reason: 'stop',
          },
        ],
        usage,
      };
    }
    const event = (choices: unknown[], extra = {}) =>
      `data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices, ...extra })}\n\n`;
    const held = state.hold;
    async function* events() {
      yield event([{ index: 0, delta: { role: 'assistant', content: 'a' } }]);
      if (held) await new Promise<void>((r) => gates.push(r));
      yield event([{ index: 0, delta: {}, finish_reason: 'stop' }]);
      yield event([], { usage });
      yield 'data: [DONE]\n\n';
    }
    return reply.type('text/event-stream').send(Readable.from(events()));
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

const SECRETS = { ops: 'sk-ops', team: 'sk-team', tiny: 'sk-tiny' };

function configFor(baseUrl: string, overrides: Record<string, unknown> = {}) {
  const limits = { rpm: 1000, tpm: 100_000, maxConcurrent: 10 };
  return resolveSecrets(
    validateConfig({
      logging: { level: 'info' },
      routing: { strategy: 'round_robin' },
      resilience: { maxAttempts: 2 },
      auth: {
        keys: [
          {
            id: 'ops',
            name: 'ops',
            hashEnv: 'KEY_OPS',
            roles: ['admin'],
            allowedModels: ['*'],
            limits,
          },
          {
            id: 'team',
            name: 'team',
            hashEnv: 'KEY_TEAM',
            roles: ['client'],
            allowedModels: ['*'],
            limits,
          },
          {
            id: 'tiny',
            name: 'tiny',
            hashEnv: 'KEY_TINY',
            roles: ['client'],
            allowedModels: ['*'],
            limits: { rpm: 1, tpm: 100_000, maxConcurrent: 10 },
          },
        ],
      },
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
      workers: ['w1', 'w2'].map((id) => ({
        id,
        backend: 'mock',
        baseUrl,
        models: { m: 'm' },
        maxConcurrency: 8,
      })),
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

async function setup(
  overrides: Record<string, unknown> = {},
  { listen = false } = {},
) {
  const worker = await fakeWorker();
  const exporter = new InMemorySpanExporter();
  const telemetry = new Telemetry(new GatewayMetrics(), {
    spanExporter: exporter,
  });
  const loop = new LoopMonitor(100);
  const logs: Array<Record<string, unknown>> = [];
  const finalized: FinalizedRequest[] = [];
  const app = createApp(configFor(worker.baseUrl, overrides), {
    telemetry,
    loop,
    onFinalize: (result) => finalized.push(result),
    logStream: { write: (line) => logs.push(JSON.parse(line)) },
  });
  closers.push(() => app.close());
  const admin = createAdminApp(app.runtime);
  closers.push(() => admin.close());
  await admin.ready();
  const base = listen
    ? await app.listen({ port: 0, host: '127.0.0.1' })
    : (await app.ready(), '');
  const chat = (
    body: Record<string, unknown> = {},
    headers: Record<string, string> = {},
    secret: string | null = SECRETS.team,
  ) =>
    app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: {
        ...(secret && { authorization: `Bearer ${secret}` }),
        ...headers,
      },
      payload: {
        model: 'm',
        messages: [{ role: 'user', content: PROMPT }],
        ...body,
      },
    });
  const metricsText = async () =>
    (
      await admin.inject({
        method: 'GET',
        url: '/metrics',
        headers: { authorization: `Bearer ${SECRETS.ops}` },
      })
    ).body;
  return {
    app,
    admin,
    worker,
    exporter,
    loop,
    logs,
    finalized,
    chat,
    metricsText,
    base,
  };
}

const requestLines = (logs: Array<Record<string, unknown>>) =>
  logs.filter((line) => line.msg === 'request finalized');

describe('metrics', () => {
  it('exposes the inventory with bounded labels behind admin auth', async () => {
    const { admin, chat, metricsText } = await setup();
    await chat({ temperature: 0 });
    await chat({ temperature: 0 }); // cache hit
    await chat({ stream: true, stream_options: { include_usage: true } });
    await chat({}, {}, null); // 401
    await chat({ model: PROMPT }); // unknown model: 404
    await chat({}, {}, SECRETS.tiny);
    await chat({}, {}, SECRETS.tiny); // 429

    expect(
      (await admin.inject({ method: 'GET', url: '/metrics' })).statusCode,
    ).toBe(401);
    const text = await metricsText();
    expect(text).toMatch(
      /gateway_requests_total\{route="\/v1\/chat\/completions",status="200",model="m",priority="balanced",cache="hit",strategy="round_robin"\} 1/,
    );
    expect(text).toMatch(
      /gateway_requests_total\{route="\/v1\/chat\/completions",status="401",model="none",priority="none",cache="bypass",strategy="none"\} 1/,
    );
    // Request text never becomes a label.
    expect(text).not.toContain(PROMPT);
    expect(text).toMatch(/status="404",model="other"/);
    for (const result of ['hit', 'miss', 'bypass', 'store'])
      expect(text).toMatch(
        new RegExp(`gateway_cache_events_total\\{result="${result}"\\} [1-9]`),
      );
    expect(text).toMatch(/gateway_rate_limited_total\{limit="requests"\} 1/);
    for (const stage of ['auth', 'ratelimit', 'analyze', 'select', 'route'])
      expect(text).toMatch(
        new RegExp(
          `gateway_routing_overhead_seconds_count\\{stage="${stage}"\\} [1-9]`,
        ),
      );
    expect(text).toMatch(
      /gateway_upstream_duration_seconds_count\{worker="w[12]"\}/,
    );
    expect(text).toMatch(
      /gateway_ttft_seconds_count\{model="m",worker="w[12]"\} 1/,
    );
    // Physical tokens: the cache hit is not counted again.
    expect(text).toMatch(
      /gateway_tokens_total\{direction="completion",model="m"\} 12/,
    );
    expect(text).toMatch(/gateway_inflight_requests\{worker="w1"\} 0/);
    expect(text).toMatch(/gateway_worker_health\{worker="w1"\} [12]/);
    expect(text).toMatch(/gateway_circuit_state\{worker="w2"\} 0/);
    expect(text).toContain('nodejs_eventloop_lag_seconds');
    expect(text).toContain('process_cpu_user_seconds_total');
    expect(text).toContain('gateway_event_loop_delay_seconds');
  });

  it('counts retries, worker failovers and queue waits', async () => {
    const { worker, chat, metricsText } = await setup();
    worker.state.failFirst = true;
    expect((await chat()).statusCode).toBe(200);
    const text = await metricsText();
    expect(text).toMatch(/gateway_retries_total\{reason="http"\} 1/);
    expect(text).toMatch(/gateway_failovers_total\{kind="worker"\} 1/);
  });

  it('counts automatic model selections', async () => {
    const { chat, metricsText } = await setup();
    await chat({ model: 'auto' });
    expect(await metricsText()).toMatch(
      /gateway_model_selection_total\{task="chat",priority="balanced",model="m"\} 1/,
    );
  });
});

describe('decision records and logs', () => {
  it('records one decision per API request, including early errors and cache hits', async () => {
    const { admin, app, chat, finalized } = await setup();
    await chat({}, {}, null); // 401 before parsing
    await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${SECRETS.team}` },
      payload: { model: 'm' }, // 400 schema
    });
    await chat({ temperature: 0 });
    await chat({ temperature: 0 });
    await app.inject({ method: 'GET', url: '/healthz' });
    expect(finalized.map((r) => r.decision?.status)).toEqual([
      401,
      400,
      200,
      200,
      undefined,
    ]);
    const [unauth, invalid, miss, hit] = finalized.map((r) => r.decision!);
    expect(unauth).toMatchObject({
      route: '/v1/chat/completions',
      outcome: 'rejected',
      configVersion: 1,
      errorCode: 'invalid_api_key',
    });
    expect(unauth).not.toHaveProperty('keyId');
    expect(unauth).not.toHaveProperty('task');
    expect(invalid).toMatchObject({
      keyId: 'team',
      errorCode: 'invalid_request',
    });
    expect(miss).toMatchObject({ cache: 'miss', outcome: 'completed' });
    expect(hit).toMatchObject({
      cache: 'hit',
      task: 'chat',
      modelSelected: 'm',
    });
    const history: AdminDecisions = (
      await admin.inject({
        method: 'GET',
        url: '/admin/decisions',
        headers: { authorization: `Bearer ${SECRETS.ops}` },
      })
    ).json();
    expect(history.decisions).toHaveLength(4);
  });

  it('writes exactly one structured line per request without bodies', async () => {
    const { chat, logs } = await setup();
    await chat({ stream: true });
    await chat();
    await chat({}, {}, null);
    const lines = requestLines(logs);
    expect(lines).toHaveLength(3);
    expect(lines.every((line) => line.decision)).toBe(true);
    // No per-request "incoming request"/"request completed" noise.
    expect(logs.filter((line) => line.msg === 'incoming request')).toHaveLength(
      0,
    );
    const all = JSON.stringify(logs);
    expect(all).not.toContain(PROMPT);
    expect(all).not.toContain('answer');
    expect(all).not.toContain(SECRETS.team);
  });

  it('logs bodies only when logBodies is enabled', async () => {
    const { chat, logs } = await setup({
      logging: { level: 'info', logBodies: true },
    });
    await chat();
    const [line] = requestLines(logs);
    expect(JSON.stringify(line.requestBody)).toContain(PROMPT);
    expect(JSON.stringify(line.responseBody)).toContain('answer');
  });
});

describe('tracing', () => {
  it('explains one request end to end and propagates traceparent upstream', async () => {
    const { worker, exporter, chat } = await setup();
    worker.state.failFirst = true;
    const response = await chat({}, { traceparent: INBOUND });
    expect(response.statusCode).toBe(200);
    const spans = exporter.getFinishedSpans();
    const byName = (name: string) => spans.filter((span) => span.name === name);
    const [root] = byName('gateway.request');
    expect(root.spanContext().traceId).toBe(INBOUND_TRACE);
    expect(root.parentSpanContext?.spanId).toBe('b7ad6b7169203331');
    expect(root.attributes).toMatchObject({
      'http.response.status_code': 200,
      'gateway.outcome': 'completed',
      'gateway.model': 'm',
      'gateway.attempts': 2,
    });
    for (const name of [
      'auth',
      'ratelimit',
      'cache',
      'analyze',
      'select_model',
      'route',
      'upstream',
    ]) {
      expect(byName(name).length, name).toBeGreaterThan(0);
      for (const span of byName(name)) {
        expect(span.spanContext().traceId).toBe(INBOUND_TRACE);
        expect(span.parentSpanContext?.spanId).toBe(root.spanContext().spanId);
      }
    }
    const attempts = byName('upstream');
    expect(attempts.map((span) => span.attributes['retry.attempt'])).toEqual([
      1, 2,
    ]);
    expect(attempts[0].status.code).toBe(2); // ERROR
    expect(attempts[0].attributes['worker.id']).not.toBe(
      attempts[1].attributes['worker.id'],
    );
    // Each upstream call carried its own attempt span as the parent.
    expect(worker.state.traceparents).toEqual(
      attempts.map(
        (span) => `00-${INBOUND_TRACE}-${span.spanContext().spanId}-01`,
      ),
    );
  });

  it('records ttft on streaming attempts and covers early errors', async () => {
    const { exporter, chat } = await setup();
    await chat({ stream: true });
    await chat({}, {}, null);
    const spans = exporter.getFinishedSpans();
    const upstream = spans.find((span) => span.name === 'upstream')!;
    expect(upstream.attributes.ttft_ms).toEqual(expect.any(Number));
    const roots = spans.filter((span) => span.name === 'gateway.request');
    expect(
      roots.map((span) => span.attributes['http.response.status_code']),
    ).toEqual([200, 401]);
  });

  it('flushes buffered spans to the OTLP collector at shutdown', async () => {
    const received: Array<{ type?: string; bytes: number }> = [];
    const collector = Fastify();
    collector.removeAllContentTypeParsers();
    collector.addContentTypeParser(
      '*',
      { parseAs: 'buffer' },
      (_r, body, done) => done(null, body),
    );
    collector.post('/v1/traces', async (request) => {
      received.push({
        type: request.headers['content-type'],
        bytes: (request.body as Buffer).length,
      });
      return {};
    });
    const collectorUrl = await collector.listen({ port: 0, host: '127.0.0.1' });
    closers.push(() => collector.close());
    const worker = await fakeWorker();
    const app = createApp(
      configFor(worker.baseUrl, {
        logging: { level: 'silent' },
        observability: { otlpEndpoint: collectorUrl },
      }),
    );
    await app.ready();
    expect(app.runtime.telemetry.enabled).toBe(true);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/v1/chat/completions',
          headers: { authorization: `Bearer ${SECRETS.team}` },
          payload: { model: 'm', messages: [{ role: 'user', content: 'x' }] },
        })
      ).statusCode,
    ).toBe(200);
    // The batch processor has not exported yet; closing must flush it.
    expect(received).toHaveLength(0);
    await app.close();
    expect(received.length).toBeGreaterThan(0);
    expect(received[0].bytes).toBeGreaterThan(0);
  });
});

describe('event-loop shedding', () => {
  it('sheds new requests while the loop is overloaded and recovers with hysteresis', async () => {
    const { loop, chat, metricsText, app } = await setup();
    loop.update({ p50: 200, p99: 250, max: 300 });
    const shed = await chat();
    expect(shed.statusCode).toBe(503);
    expect(shed.json().error.code).toBe('gateway_overloaded');
    expect(shed.headers['retry-after']).toBe('1');
    // Health endpoints are never shed.
    expect(
      (await app.inject({ method: 'GET', url: '/healthz' })).statusCode,
    ).toBe(200);
    loop.update({ p50: 60, p99: 60, max: 80 }); // below the threshold, above half
    expect((await chat()).statusCode).toBe(503);
    loop.update({ p50: 10, p99: 40, max: 45 });
    expect((await chat()).statusCode).toBe(200);
    expect(await metricsText()).toMatch(
      /gateway_rate_limited_total\{limit="event_loop"\} 2/,
    );
    expect(app.admission.inFlight).toBe(0);
  });
});

describe('shutdown', () => {
  it('drains gracefully: in-flight work finishes and new connections are refused', async () => {
    const { app, worker, base, finalized } = await setup({}, { listen: true });
    worker.state.hold = true;
    const inFlight = fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${SECRETS.team}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'm',
        messages: [{ role: 'user', content: 'x' }],
      }),
    });
    await vi.waitFor(() => expect(worker.pending()).toBe(1));
    const shutdown = app.shutdown(5000);
    await vi.waitFor(() => expect(app.server.listening).toBe(false));
    await expect(fetch(`${base}/healthz`)).rejects.toThrow();
    worker.release();
    expect((await inFlight).status).toBe(200);
    await shutdown;
    expect(finalized.at(-1)).toMatchObject({
      outcome: 'completed',
      statusCode: 200,
    });
    expect(app.admission.inFlight).toBe(0);
    expect(app.runtime.live).toHaveLength(0);
  });

  it('terminates remaining requests after the grace period', async () => {
    const { app, worker, base, finalized } = await setup({}, { listen: true });
    worker.state.hold = true;
    const post = (body: Record<string, unknown>) =>
      fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${SECRETS.team}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'm',
          messages: [{ role: 'user', content: 'x' }],
          ...body,
        }),
      });
    const stream = await post({ stream: true });
    expect(stream.status).toBe(200);
    const json = post({});
    await vi.waitFor(() => expect(worker.pending()).toBe(2));
    const started = Date.now();
    await app.shutdown(100);
    expect(Date.now() - started).toBeLessThan(3000);
    const text = await stream.text();
    expect(text).toContain('event: error');
    expect(text).toContain('shutting_down');
    expect(text).not.toContain('[DONE]');
    const rejected = await json;
    expect(rejected.status).toBe(503);
    const error = (await rejected.json()) as { error: { code: string } };
    expect(error.error.code).toBe('shutting_down');
    expect(finalized.map((r) => r.errorCode).sort()).toEqual([
      'shutting_down',
      'shutting_down',
    ]);
    expect(app.admission.inFlight).toBe(0);
    expect(app.runtime.live).toHaveLength(0);
  });
});

describe('LoopMonitor', () => {
  it('applies hysteresis and can be disabled', () => {
    const loop = new LoopMonitor(100);
    const at = (p99: number) => {
      loop.update({ p50: p99, p99, max: p99 });
      return loop.overloaded;
    };
    expect([at(90), at(101), at(99), at(51), at(49), at(101)]).toEqual([
      false,
      true,
      true,
      true,
      false,
      true,
    ]);
    expect(loop.trips).toBe(2);
    loop.thresholdMs = 0;
    expect(at(10_000)).toBe(false);
  });
});
