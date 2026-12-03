import { Readable } from 'node:stream';
import { proxyStream } from './streaming.js';
import Fastify from 'fastify';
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
import type { Coalescer } from './coalescer.js';

declare module 'fastify' {
  interface FastifyInstance {
    workerRegistry: import('./registry.js').WorkerRegistry;
    admission: Admission;
    responseCache: CacheStore;
    coalescer: Coalescer<unknown, unknown>;
    runtime: Runtime;
  }
  interface FastifyRequest {
    lifecycle: RequestLifecycle | null;
    principal: Principal | null;
    generation: Generation | null;
  }
}

export type ChatDispatch = (
  request: GatewayRequest,
  extensions: RequestExtensions,
  traceparent?: string,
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
}

export function createApp(config: ResolvedConfig, options: AppOptions = {}) {
  const app = Fastify({
    logger: { level: config.logging.level },
    bodyLimit: config.server.bodyLimitBytes,
    http: { maxHeaderSize: config.server.maxHeaderBytes },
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
    log: app.log,
  });
  const onFinalize = (result: FinalizedRequest) => {
    runtime.record(result);
    options.onFinalize?.(result);
  };
  // Do not silently discard excess headers before our count validation sees them.
  app.server.maxHeadersCount = 0;
  app.decorateRequest('lifecycle', null);
  app.decorateRequest('principal', null);
  app.decorateRequest('generation', null);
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
    request.lifecycle = new RequestLifecycle(
      request,
      reply,
      config.server.defaultTimeoutMs,
      onFinalize,
    );
    // The request keeps the configuration generation it arrived under.
    const generation = runtime.acquire();
    request.generation = generation;
    request.lifecycle.addFinalizer(() => runtime.release(generation));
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
    const path = request.url.split('?', 1)[0];
    const admin = path === '/admin' || path.startsWith('/admin/');
    if (admin || path.startsWith('/v1/')) {
      request.principal = generation.authenticator.authenticate(
        request.headers,
      );
      if (admin) requireRole(request.principal, 'admin');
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

  app.addHook('onReady', async () => {
    await runtime.start();
  });
  app.addHook('preClose', async () => {
    runtime.stop();
  });
  app.get('/readyz', async (_request, reply) => {
    const ready = runtime.current.dispatch.registry.ready;
    return reply.code(ready ? 200 : 503).send({ ready });
  });
  app.addHook('onClose', async () => {
    await runtime.close();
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
    const analysis = analyzeRequest({
      body,
      endpoint: 'chat',
      stream,
      hint: extensions.task,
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
    // Admission: global shedding, key concurrency, then the request bucket.
    const ticket = admission.admit(principal);
    lifecycle.addFinalizer((result) =>
      ticket.settle({
        usedTokens: usedTokens(result.usage),
        dispatched: lifecycle.decision?.workerId !== undefined,
      }),
    );
    // A hit returns before tokens are reserved: it spends one request and no tokens.
    const hit = cacheKey ? cache.get(cacheKey) : undefined;
    if (hit && workerDispatch.authorizeCached(gatewayRequest, hit.model)) {
      const replay = stream
        ? config.cache.replayStreaming
          ? replayEvents(hit, includeUsage(body))
          : undefined
        : [];
      if (replay) {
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
    }
    ticket.reserveTokens(
      analysis.estimatedPromptTokens +
        (maxOutputTokens(body) || config.rateLimit.defaultMaxTokens),
    );
    reply.headers(ticket.headers());
    const result = await dispatch(
      gatewayRequest,
      extensions,
      typeof request.headers.traceparent === 'string'
        ? request.headers.traceparent
        : undefined,
      (callback, route) => {
        if (route && lifecycle.decision)
          Object.assign(lifecycle.decision, { attempts: 1 }, route);
        lifecycle.addFinalizer(callback);
      },
      (selection) => Object.assign(lifecycle.decision!, selection),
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
      if (entry) cache.set(cacheKey!, entry);
      return reply;
    }
    const usage = (result.body as { usage?: unknown } | null)?.usage;
    if (usage && typeof usage === 'object' && !Array.isArray(usage))
      lifecycle.usage = usage as Record<string, unknown>;
    if (cacheKey && modelUsed && result.statusCode === 200) {
      // Coalesced callers share one body; the first to arrive stores it.
      const entry = cache.get(cacheKey)
        ? undefined
        : entryFromCompletion(result.body, modelUsed);
      if (entry) cache.set(cacheKey, entry);
    }
    if (result.headers) reply.headers(result.headers);
    if (result.contentType) reply.type(result.contentType);
    return reply.code(result.statusCode).send(result.body);
  });
  return app;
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
