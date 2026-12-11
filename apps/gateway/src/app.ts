import { Readable } from 'node:stream';
import { proxyStream } from './streaming.js';
import Fastify from 'fastify';
import type { Context } from '@opentelemetry/api';
import type {
  DecisionRecord,
  ModelSelection,
  GatewayRequest,
  RequestExtensions,
} from '@gateway/shared';
import type { ResolvedConfig } from './config.js';
import { errorBody, GatewayError, normalizeError } from './errors.js';
import {
  RequestLifecycle,
  requestId,
  type FinalizedRequest,
} from './lifecycle.js';
import { normalizeExtensions, validateChatBody } from './validation.js';
import { analyzeRequest, maxOutputTokens } from './analyzer.js';
import { requireRole, type Principal } from './auth.js';
import type { Admission, RateLimitStore } from './ratelimit.js';
import {
  StreamCapture,
  entryFromCompletion,
  replayEvents,
  reuseKey,
  type CacheStore,
} from './cache.js';
import { Runtime, type Generation } from './runtime.js';
import { fail, type Telemetry } from './tracing.js';
import type { LoopMonitor } from './loop.js';
import type { Coalescer } from './coalescer.js';
import { registerAccountRoutes } from './accounts/routes.js';
import { authenticateRequest } from './accounts/principal.js';
import { chargeMicros } from './billing/pricing.js';
import {
  EXPLAIN_HEADER,
  encodeExplanation,
  explainRequest,
  explainSelection,
} from './explain.js';
import { meteredUsage } from './billing/service.js';
import type { AccountStore } from './accounts/store.js';

declare module 'fastify' {
  interface FastifyInstance {
    workerRegistry: import('./registry.js').WorkerRegistry;
    /** Drain: stop accepting, let in-flight work finish within the grace period, then close. */
    shutdown: (graceMs?: number) => Promise<void>;
    admission: Admission;
    responseCache: CacheStore;
    coalescer: Coalescer<unknown, unknown>;
    runtime: Runtime;
  }
  interface FastifyRequest {
    lifecycle: RequestLifecycle | null;
    principal: Principal | null;
    generation: Generation | null;
    traceContext: Context | null;
  }
}

export type ChatDispatch = (
  request: GatewayRequest,
  extensions: RequestExtensions,
  /** Trace context of the request's root span; upstream spans become its children. */
  trace?: Context,
  onDispatch?: (
    release: (result: FinalizedRequest) => void,
    route?: Pick<DecisionRecord, 'strategy' | 'workerId' | 'modelSelected'> & {
      attempts?: number;
      modelFallback?: boolean;
    },
  ) => void,
  onRanking?: (selection: ModelSelection) => void,
  /** Present when the request may share an identical in-flight execution. */
  reuse?: { coalesceKey?: string },
) => Promise<{
  statusCode: number;
  body: unknown;
  contentType?: string;
  headers?: Record<string, string>;
  /** True when this caller joined another request's upstream execution. */
  coalesced?: boolean;
}>;

export interface AppOptions {
  dispatchChat?: ChatDispatch;
  onFinalize?: (result: FinalizedRequest) => void;
  /** Override the in-memory quota store (tests inject a fake clock). */
  rateLimitStore?: RateLimitStore;
  /** Override the response cache store (tests inject a fake clock). */
  cacheStore?: CacheStore;
  /** Re-read and validate configuration for POST /admin/config/reload and SIGHUP. */
  loadConfig?: () => Promise<ResolvedConfig>;
  /** Telemetry override (tests inject an in-memory span exporter). */
  telemetry?: Telemetry;
  loop?: LoopMonitor;
  /** Log destination override (tests capture log lines). */
  logStream?: { write(line: string): void };
  /** Database override (tests use a throwaway database). */
  database?: import('./db.js').Database;
  /** Account store override (tests use the in-memory store). */
  accountStore?: AccountStore;
}

export function createApp(config: ResolvedConfig, options: AppOptions = {}) {
  const app = Fastify({
    logger: {
      level: config.logging.level,
      ...(options.logStream && { stream: options.logStream }),
    },
    // Exactly one structured line per request, written at finalization.
    disableRequestLogging: true,
    bodyLimit: config.server.bodyLimitBytes,
    http: { maxHeaderSize: config.server.maxHeaderBytes },
    trustProxy: config.server.trustProxy,
    requestIdHeader: false,
    genReqId: (request) => requestId(request.headers['x-request-id']),
    clientErrorHandler(error, socket) {
      const id = requestId(undefined);
      const overflow = error.code === 'HPE_HEADER_OVERFLOW';
      const failure = new GatewayError(
        overflow ? 431 : 400,
        'invalid_request',
        overflow
          ? 'Request headers exceed the configured limit'
          : 'Malformed HTTP request',
      );
      const body = JSON.stringify(errorBody(failure, id));
      if (socket.writable)
        socket.end(
          `HTTP/1.1 ${failure.statusCode} ${overflow ? 'Request Header Fields Too Large' : 'Bad Request'}\r\nConnection: close\r\nContent-Type: application/json\r\nx-request-id: ${id}\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
        );
    },
  });
  const runtime = new Runtime(config, {
    rateLimitStore: options.rateLimitStore,
    cacheStore: options.cacheStore,
    loadConfig: options.loadConfig,
    telemetry: options.telemetry,
    loop: options.loop,
    database: options.database,
    accountStore: options.accountStore,
    log: app.log,
  });
  const { telemetry, metrics } = runtime;
  const active = new Set<RequestLifecycle>();
  let idle: (() => void) | undefined;
  let draining = false;
  const onFinalize = (result: FinalizedRequest) => {
    runtime.record(result);
    options.onFinalize?.(result);
  };
  // Do not silently discard excess headers before our count validation sees them.
  app.server.maxHeadersCount = 0;
  app.decorateRequest('lifecycle', null);
  app.decorateRequest('principal', null);
  app.decorateRequest('generation', null);
  app.decorateRequest('traceContext', null);
  app.decorate('runtime', runtime);
  app.decorate('admission', runtime.admission);
  app.decorate('workerRegistry', {
    getter: () => runtime.current.dispatch.registry,
  });
  app.decorate('responseCache', { getter: () => runtime.cache });
  app.decorate('coalescer', {
    getter: () =>
      runtime.current.dispatch.coalescer as Coalescer<unknown, unknown>,
  });
  if (runtime.current.authenticator.open)
    app.log.warn(
      'auth.keys is empty: API authentication and per-key limits are disabled',
    );
  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
    const lifecycle = new RequestLifecycle(
      request,
      reply,
      config.server.defaultTimeoutMs,
      onFinalize,
    );
    request.lifecycle = lifecycle;
    active.add(lifecycle);
    lifecycle.addFinalizer(() => {
      active.delete(lifecycle);
      if (!active.size) idle?.();
    });
    // The request keeps the configuration generation it arrived under.
    const generation = runtime.acquire();
    request.generation = generation;
    lifecycle.configVersion = generation.version;
    lifecycle.addFinalizer(() => runtime.release(generation));
    const path = request.url.split('?', 1)[0];
    const api = path.startsWith('/v1/');
    if (api) {
      lifecycle.route = request.routeOptions.url ?? 'unmatched';
      const { span, context } = telemetry.startRequest(request.headers, {
        'http.request.method': request.method,
        'http.route': lifecycle.route,
        'gateway.request_id': request.id,
        'gateway.config_version': generation.version,
      });
      request.traceContext = context;
      lifecycle.addFinalizer((result) => {
        const decision = result.decision;
        span.setAttributes({
          'http.response.status_code': result.statusCode,
          'gateway.outcome': result.outcome,
          ...(decision?.keyId && { 'gateway.key_id': decision.keyId }),
          ...(decision?.modelSelected && {
            'gateway.model': decision.modelSelected,
          }),
          ...(decision?.workerId && { 'worker.id': decision.workerId }),
          'gateway.cache': decision?.cache ?? 'bypass',
          'gateway.coalesced': decision?.coalesced ?? false,
          'gateway.attempts': decision?.attempts ?? 0,
          ...(result.ttftMs !== undefined && { ttft_ms: result.ttftMs }),
        });
        if (result.statusCode >= 500)
          fail(span, { code: result.errorCode ?? 'error' });
        span.end();
      });
    }
    if (draining && path !== '/healthz') {
      reply.header('connection', 'close');
      throw new GatewayError(
        503,
        'shutting_down',
        'Gateway is shutting down',
        'server_error',
      );
    }
    const rawHeaders = request.raw.rawHeaders;
    const bytes = rawHeaders.reduce(
      (sum, value) => sum + Buffer.byteLength(value) + 2,
      2,
    );
    if (
      rawHeaders.length / 2 > config.server.maxHeaders ||
      bytes > config.server.maxHeaderBytes
    )
      throw new GatewayError(
        431,
        'invalid_request',
        'Request headers exceed the configured limit',
      );
    // Authenticate before the body is read, so rejected callers cost no parsing or upstream work.
    const admin = path === '/admin' || path.startsWith('/admin/');
    if (admin || api) {
      const principal = await telemetry.stageAsync(
        'auth',
        'auth',
        request.traceContext ?? undefined,
        () =>
          authenticateRequest(
            generation.authenticator,
            // The admin plane on this port takes configured keys only.
            admin ? undefined : runtime.accounts,
            request,
          ),
      );
      request.principal = principal;
      lifecycle.keyId = principal.keyId;
      if (admin) requireRole(principal, 'admin');
    }
    // Header deadlines also cover clients that stall while uploading their body.
    request.lifecycle.shortenDeadline(
      normalizeExtensions({}, request.headers).timeoutMs,
    );
  });
  app.setErrorHandler((error, request, reply) => {
    const failure = request.lifecycle?.signal.aborted
      ? normalizeError(request.lifecycle.signal.reason)
      : normalizeError(error);
    if (request.lifecycle) request.lifecycle.errorCode = failure.code;
    if (failure.statusCode >= 500)
      request.log.error({ code: failure.code }, 'request failed');
    if (!reply.raw.headersSent) {
      reply.headers(failure.headers);
      if (
        (failure.statusCode === 429 || failure.statusCode === 503) &&
        !reply.hasHeader('retry-after')
      )
        reply.header('retry-after', '1');
      if (failure.statusCode === 401)
        reply.header('www-authenticate', 'Bearer');
      reply
        .code(failure.statusCode)
        .header('x-request-id', request.id)
        .send(errorBody(failure, request.id));
    } else reply.raw.destroy();
  });
  app.setNotFoundHandler((_request, reply) => {
    reply.send(new GatewayError(404, 'not_found', 'Route not found'));
  });
  app.get('/healthz', async () => ({ ok: true }));
  if (runtime.accounts) registerAccountRoutes(app, runtime.accounts);

  app.addHook('onReady', async () => {
    await runtime.start();
  });
  // Ask clients to drop keep-alive connections once draining starts.
  app.addHook('onSend', async (_request, reply) => {
    if (draining) reply.header('connection', 'close');
  });
  app.addHook('preClose', async () => {
    // Readiness turns false first; workers keep serving in-flight requests.
    draining = true;
  });
  app.get('/readyz', async (_request, reply) => {
    const ready = !draining && runtime.current.dispatch.registry.ready;
    // Reported, not required: keys from the configuration keep working without it.
    const database = runtime.database && (await runtime.database.ping());
    return reply.code(ready ? 200 : 503).send({
      ready,
      ...(draining && { draining: true }),
      ...(database !== undefined && { database: database ? 'up' : 'down' }),
    });
  });
  app.addHook('onClose', async () => {
    // Fastify runs onClose after in-flight requests complete.
    runtime.stop();
    await runtime.close();
  });

  const waitIdle = (ms: number) =>
    new Promise<boolean>((resolve) => {
      if (!active.size) return resolve(true);
      const timer = setTimeout(() => {
        idle = undefined;
        resolve(false);
      }, ms);
      timer.unref();
      idle = () => {
        clearTimeout(timer);
        idle = undefined;
        resolve(true);
      };
    });
  let shuttingDown: Promise<void> | undefined;
  app.decorate('shutdown', (graceMs = config.server.shutdownGraceMs) => {
    shuttingDown ??= (async () => {
      draining = true;
      app.log.info(
        { inFlight: active.size, graceMs },
        'draining: listener closed to new connections',
      );
      // Stops accepting connections and closes idle keep-alive sockets.
      const closing = app.close();
      if (!(await waitIdle(graceMs))) {
        app.log.warn(
          { inFlight: active.size },
          'shutdown grace period elapsed; terminating remaining requests',
        );
        const error = new GatewayError(
          503,
          'shutting_down',
          'Gateway is shutting down',
          'server_error',
        );
        // Streams get an SSE error event; other requests get a 503.
        for (const lifecycle of active) lifecycle.terminate(error);
        await waitIdle(1000);
      }
      // Responses are finished; drop keep-alive sockets so the listener can close.
      const sweep = setInterval(() => app.server.closeIdleConnections(), 25);
      const force = setTimeout(() => app.server.closeAllConnections(), 1000);
      app.server.closeIdleConnections();
      try {
        await closing;
      } finally {
        clearInterval(sweep);
        clearTimeout(force);
      }
    })();
    return shuttingDown;
  });
  app.get('/v1/models', async (request) =>
    request.generation!.dispatch.listModels(
      request.lifecycle!.signal,
      request.principal!.keyId,
    ),
  );
  app.post('/v1/chat/completions', async (request, reply) => {
    // Policy comes from the request's own generation, even if a reload lands mid-request.
    const generation = request.generation!;
    const config = generation.config;
    const workerDispatch = generation.dispatch;
    const dispatch = options.dispatchChat ?? workerDispatch.chat;
    const { admission, cache } = runtime;
    const body = validateChatBody(request.body, config.server.maxMessages);
    const principal = request.principal!;
    const requested = normalizeExtensions(body, request.headers);
    // Routing overrides are benchmark controls; other keys get configured routing.
    const { routing, ...rest } = requested;
    const extensions: RequestExtensions =
      routing && principal.roles.has('bench') ? requested : rest;
    const lifecycle = request.lifecycle!;
    lifecycle.shortenDeadline(extensions.timeoutMs);
    lifecycle.signal.throwIfAborted();
    const stream = body.stream ?? false;
    const trace = request.traceContext ?? undefined;
    if (config.logging.logBodies) lifecycle.logFields = { requestBody: body };
    const analysis = telemetry.stage('analyze', 'analyze', trace, (span) => {
      const result = analyzeRequest({
        body,
        endpoint: 'chat',
        stream,
        hint: extensions.task,
      });
      span.setAttributes({
        'gateway.task': result.task,
        'gateway.task_source': result.source,
      });
      return result;
    });
    const gatewayRequest: GatewayRequest = {
      id: request.id,
      keyId: principal.keyId,
      endpoint: 'chat',
      body,
      model: body.model,
      stream,
      priority:
        extensions.priority ??
        principal.defaultPriority ??
        config.selector.defaultPriority,
      taskHint: extensions.task,
      signal: lifecycle.signal,
      deadlineAt: lifecycle.deadlineAt,
      analysis,
    };
    lifecycle.decision = {
      requestId: request.id,
      at: lifecycle.startedAt,
      keyId: gatewayRequest.keyId,
      task: analysis.task,
      taskSource: analysis.source,
      priority: gatewayRequest.priority,
      modelRequested: body.model,
      modelSelected: body.model,
      strategy: extensions.routing ?? config.routing.strategy,
      attempts: 0,
      cache: 'bypass',
      coalesced: false,
      status: 0,
      latencyMs: 0,
    };
    lifecycle.streaming = gatewayRequest.stream;
    const explanation = explainRequest(
      body.model,
      analysis,
      gatewayRequest.priority,
    );
    reply.header(EXPLAIN_HEADER, encodeExplanation(explanation));
    const reuse = reuseKey({
      endpoint: 'chat',
      keyId: principal.keyId,
      priority: gatewayRequest.priority,
      task: extensions.task,
      body,
      bypass: extensions.cache === 'bypass',
      routingOverride: extensions.routing !== undefined,
      requireDeterministic: config.cache.requireDeterministic,
      revision: generation.cacheRevision,
    });
    const key = 'key' in reuse ? reuse.key : undefined;
    const cacheKey = config.cache.enabled ? key : undefined;
    lifecycle.decision.cache = cacheKey ? 'miss' : 'bypass';
    reply.header('x-gateway-cache', lifecycle.decision.cache);
    // Admission: event-loop and global shedding, key concurrency, then the request bucket.
    const ticket = telemetry.stage('ratelimit', 'ratelimit', trace, () =>
      admission.admit(principal),
    );
    lifecycle.addFinalizer((result) =>
      ticket.settle({
        usedTokens: usedTokens(result.usage),
        dispatched: lifecycle.decision?.workerId !== undefined,
      }),
    );
    // A hit returns before tokens are reserved: it spends one request and no tokens.
    const cacheSpan = telemetry.startSpan('cache', trace);
    let replay: string[] | undefined;
    let hit;
    try {
      hit = cacheKey ? cache.get(cacheKey) : undefined;
      if (hit && workerDispatch.authorizeCached(gatewayRequest, hit.model))
        replay = stream
          ? config.cache.replayStreaming
            ? replayEvents(hit, includeUsage(body))
            : undefined
          : [];
    } catch (error) {
      fail(cacheSpan, error);
      throw error;
    } finally {
      const result = !cacheKey ? 'bypass' : replay ? 'hit' : 'miss';
      cacheSpan.setAttribute('gateway.cache', result);
      cacheSpan.end();
      metrics.cacheEvents.inc({ result });
    }
    if (hit && replay) {
      Object.assign(lifecycle.decision, {
        cache: 'hit',
        modelSelected: hit.model,
      });
      if (hit.usage) lifecycle.usage = hit.usage;
      ticket.observeTokens();
      reply.headers({
        ...ticket.headers(),
        'x-gateway-cache': 'hit',
        'x-gateway-model': hit.model,
        'x-gateway-attempts': '0',
        'x-gateway-fallback': 'false',
      });
      if (stream) {
        await proxyStream(Readable.from(replay), reply, lifecycle, config);
        return reply;
      }
      return reply.type('application/json').send(hit.body);
    }
    telemetry.stage('ratelimit', 'ratelimit.tokens', trace, () =>
      ticket.reserveTokens(
        analysis.estimatedPromptTokens +
          (maxOutputTokens(body) || config.rateLimit.defaultMaxTokens),
      ),
    );
    reply.headers(ticket.headers());
    // Accounts pay per token: hold the worst case now, settle actual usage at the end.
    const billing = runtime.billing;
    const pricing =
      principal.account &&
      billing &&
      workerDispatch.holdPricing(body.model, principal.keyId);
    if (billing && pricing) {
      const { markup, defaultOutputTokens } = config.billing;
      const hold = await billing.hold(
        principal,
        chargeMicros(
          pricing,
          markup,
          analysis.estimatedPromptTokens,
          maxOutputTokens(body) || defaultOutputTokens,
        ),
      );
      lifecycle.meterOutput = stream;
      lifecycle.addFinalizer((result) => {
        const decision = result.decision;
        const model = decision?.modelSelected;
        const price = model ? workerDispatch.pricingOf(model) : undefined;
        // Nothing reached a worker, or the caller shared another request's
        // execution (like a cache hit): no charge.
        const billable =
          price && decision?.workerId !== undefined && !decision.coalesced;
        const metered = billable
          ? (meteredUsage(result.usage) ??
            // No usage (a stream cut short): about four characters per token.
            (lifecycle.outputChars > 0
              ? {
                  inputTokens: analysis.estimatedPromptTokens,
                  outputTokens: Math.ceil(lifecycle.outputChars / 4),
                }
              : undefined))
          : undefined;
        void billing.settle(
          principal,
          hold,
          metered && price
            ? chargeMicros(
                price,
                markup,
                metered.inputTokens,
                metered.outputTokens,
              )
            : 0,
          { requestId: request.id, ...(model && { model }), ...metered },
        );
      });
    }
    const result = await dispatch(
      gatewayRequest,
      extensions,
      trace,
      (callback, route) => {
        if (route && lifecycle.decision)
          Object.assign(lifecycle.decision, { attempts: 1 }, route);
        lifecycle.addFinalizer(callback);
      },
      (selection) => {
        Object.assign(lifecycle.decision!, selection);
        reply.header(
          EXPLAIN_HEADER,
          encodeExplanation(explainSelection(explanation, selection)),
        );
      },
      key ? { coalesceKey: key } : undefined,
    );
    lifecycle.signal.throwIfAborted();
    if (result.coalesced) lifecycle.decision.coalesced = true;
    const modelUsed = result.headers?.['x-gateway-model'];
    if (gatewayRequest.stream && result.body instanceof Readable) {
      const capture =
        cacheKey && modelUsed
          ? new StreamCapture(config.cache.maxEntryBytes * 4)
          : undefined;
      const completed = await proxyStream(
        result.body,
        reply,
        lifecycle,
        config,
        result.headers,
        capture && ((data) => capture.push(data)),
      );
      // Only a stream that ended with [DONE] after every byte reached the client is stored.
      const entry = completed && capture?.toEntry(modelUsed!);
      if (entry && cache.set(cacheKey!, entry))
        metrics.cacheEvents.inc({ result: 'store' });
      if (
        !completed &&
        reply.raw.headersSent &&
        lifecycle.errorCode !== 'client_cancelled'
      )
        metrics.streamInterrupted.inc({
          worker: result.headers?.['x-gateway-worker'] ?? 'none',
        });
      return reply;
    }
    const usage = (result.body as { usage?: unknown } | null)?.usage;
    if (usage && typeof usage === 'object' && !Array.isArray(usage))
      lifecycle.usage = usage as Record<string, unknown>;
    else if (principal.account)
      lifecycle.outputChars = completionChars(result.body);
    if (cacheKey && modelUsed && result.statusCode === 200) {
      // Coalesced callers share one body; the first to arrive stores it.
      const entry = cache.get(cacheKey)
        ? undefined
        : entryFromCompletion(result.body, modelUsed);
      if (entry && cache.set(cacheKey, entry))
        metrics.cacheEvents.inc({ result: 'store' });
    }
    if (config.logging.logBodies)
      lifecycle.logFields = { requestBody: body, responseBody: result.body };
    if (result.headers) reply.headers(result.headers);
    if (result.contentType) reply.type(result.contentType);
    return reply.code(result.statusCode).send(result.body);
  });
  return app;
}

/** Generated characters in a JSON completion, for billing when usage is missing. */
function completionChars(body: unknown) {
  const choices = (body as { choices?: unknown } | null)?.choices;
  if (!Array.isArray(choices)) return 0;
  let chars = 0;
  for (const choice of choices) {
    const message = (choice as { message?: Record<string, unknown> } | null)
      ?.message;
    for (const field of ['content', 'reasoning_content', 'refusal'])
      if (typeof message?.[field] === 'string')
        chars += (message[field] as string).length;
    if (Array.isArray(message?.tool_calls))
      chars += JSON.stringify(message.tool_calls).length;
  }
  return chars;
}

function includeUsage(body: Record<string, unknown>) {
  const options = body.stream_options as { include_usage?: unknown } | null;
  return options?.include_usage === true;
}

function usedTokens(usage: Record<string, unknown> | undefined) {
  if (!usage) return undefined;
  const count = (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
      ? value
      : undefined;
  const total = count(usage.total_tokens);
  if (total !== undefined) return total;
  const prompt = count(usage.prompt_tokens);
  const completion = count(usage.completion_tokens);
  return prompt !== undefined && completion !== undefined
    ? prompt + completion
    : undefined;
}
