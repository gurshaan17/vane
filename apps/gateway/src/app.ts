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
import { createWorkerDispatch } from './dispatch.js';
import { analyzeRequest } from './analyzer.js';

declare module 'fastify' {
  interface FastifyInstance {
    workerRegistry: import('./registry.js').WorkerRegistry;
  }
  interface FastifyRequest {
    lifecycle: RequestLifecycle | null;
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
) => Promise<{
  statusCode: number;
  body: unknown;
  contentType?: string;
  headers?: Record<string, string>;
}>;

export interface AppOptions {
  dispatchChat?: ChatDispatch;
  onFinalize?: (result: FinalizedRequest) => void;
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
  // Do not silently discard excess headers before our count validation sees them.
  app.server.maxHeadersCount = 0;
  app.decorateRequest('lifecycle', null);
  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
    request.lifecycle = new RequestLifecycle(
      request,
      reply,
      config.server.defaultTimeoutMs,
      options.onFinalize,
    );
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
    if (!reply.raw.headersSent)
      reply
        .code(failure.statusCode)
        .header('x-request-id', request.id)
        .send(errorBody(failure, request.id));
    else reply.raw.destroy();
  });
  app.setNotFoundHandler((_request, reply) => {
    reply.send(new GatewayError(404, 'not_found', 'Route not found'));
  });
  app.get('/healthz', async () => ({ ok: true }));

  const workerDispatch = createWorkerDispatch(config);
  app.decorate('workerRegistry', workerDispatch.registry);
  app.addHook('onReady', async () => {
    await workerDispatch.registry.start();
  });
  app.addHook('preClose', async () => {
    workerDispatch.registry.stop();
  });
  app.get('/readyz', async (_request, reply) => {
    const ready = workerDispatch.registry.ready;
    return reply.code(ready ? 200 : 503).send({ ready });
  });
  app.addHook('onClose', async () => {
    await workerDispatch.close();
  });
  app.get('/v1/models', async (request) =>
    workerDispatch.listModels(request.lifecycle!.signal),
  );
  const dispatch = options.dispatchChat ?? workerDispatch.chat;
  app.post('/v1/chat/completions', async (request, reply) => {
    const body = validateChatBody(request.body, config.server.maxMessages);
    const extensions = normalizeExtensions(body, request.headers);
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
      keyId: 'anonymous', // Authentication supplies key identity in Phase 14.
      endpoint: 'chat',
      body,
      model: body.model,
      stream,
      priority: extensions.priority ?? config.selector.defaultPriority,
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
    );
    lifecycle.signal.throwIfAborted();
    if (gatewayRequest.stream && result.body instanceof Readable) {
      await proxyStream(result.body, reply, lifecycle, config, result.headers);
      return reply;
    }
    if (result.headers) reply.headers(result.headers);
    if (result.contentType) reply.type(result.contentType);
    return reply.code(result.statusCode).send(result.body);
  });
  return app;
}
