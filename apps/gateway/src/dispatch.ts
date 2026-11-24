import type { GatewayRequest, RouteContext } from '@gateway/shared';
import type { ResolvedConfig } from './config.js';
import { GatewayError } from './errors.js';
import { UpstreamError } from './adapter.js';
import { WorkerRegistry } from './registry.js';
import {
  WorkerRouter,
  baselineStrategy,
  type BaselineStrategy,
} from './router.js';
import { DispatchQueue, QueueTimeoutError } from './queue.js';
import { analyzeRequest, maxOutputTokens } from './analyzer.js';
import { ModelRegistry } from './models.js';
import { RetryBudget, backoff, waitForRetry } from './retry.js';
import type { ChatDispatch } from './app.js';
import type { ChatBody } from './validation.js';

/** Baseline routing reserves capacity before upstream dispatch. */
export function createWorkerDispatch(config: ResolvedConfig) {
  const defaultStrategy = baselineStrategy(config.routing.strategy);
  const registry = new WorkerRegistry(config);
  const router = new WorkerRouter(
    registry,
    Math.random,
    registry.breakerAdmission,
  );
  const queue = new DispatchQueue(
    config.routing.maxQueue,
    config.routing.queueTimeoutMs,
  );
  const unsubscribe = registry.subscribe((models, stopped) => {
    if (stopped) queue.stop();
    else for (const model of models) queue.notify(model);
  });
  const budget = new RetryBudget(config.resilience.retryBudget);
  const models = new ModelRegistry(config.models, config.auth.keys);

  function resolveModel(request: GatewayRequest) {
    if (request.model === 'auto')
      throw new GatewayError(
        400,
        'invalid_request',
        'Automatic model selection is not implemented; choose an explicit model',
      );
    const analysis =
      request.analysis ??
      analyzeRequest({
        body: request.body,
        endpoint: request.endpoint,
        stream: request.stream,
        hint: request.taskHint,
      });
    return models.resolveExplicit(
      request.model,
      request.keyId,
      analysis,
      maxOutputTokens(request.body),
    );
  }

  function overloaded(ctx: RouteContext) {
    const saturated = router
      .candidates(ctx)
      .some((entry) => entry.state.inFlight >= entry.config.maxConcurrency);
    return saturated
      ? new GatewayError(
          503,
          'gateway_overloaded',
          'All eligible workers are at capacity',
          'server_error',
        )
      : new GatewayError(
          503,
          'no_healthy_worker',
          'No eligible worker can accept this request',
          'server_error',
        );
  }

  /** One bounded queue wait per attempt; capacity is reserved again after waking. */
  async function acquire(ctx: RouteContext, strategy: BaselineStrategy) {
    try {
      return router.select(ctx, strategy);
    } catch (error) {
      if (
        !(error instanceof GatewayError) ||
        error.code !== 'gateway_overloaded' ||
        Date.now() >= ctx.request.deadlineAt
      )
        throw error;
      const ticket = queue.enqueue(
        ctx.model,
        ctx.request.signal,
        ctx.request.deadlineAt,
      );
      try {
        await ticket.wait();
      } catch (waitError) {
        if (ctx.request.signal.aborted) throw ctx.request.signal.reason;
        if (waitError instanceof QueueTimeoutError) {
          if (Date.now() >= ctx.request.deadlineAt)
            throw new UpstreamError('timeout', false);
          throw overloaded(ctx);
        }
        throw waitError;
      } finally {
        ticket.close();
      }
      return router.select(ctx, strategy);
    }
  }

  const chat: ChatDispatch = async (
    request: GatewayRequest,
    extensions,
    traceparent,
    onDispatch,
  ) => {
    const model = resolveModel(request).id;
    const strategy = baselineStrategy(extensions.routing ?? defaultStrategy);
    budget.recordRequest();
    const triedWorkerIds = new Set<string>();
    let lastError: unknown;
    for (let attempt = 1; attempt <= config.resilience.maxAttempts; attempt++) {
      request.signal.throwIfAborted();
      if (Date.now() >= request.deadlineAt)
        throw new UpstreamError('timeout', false);
      let selection;
      try {
        selection = await acquire(
          { request, model, triedWorkerIds, attempt },
          strategy,
        );
      } catch (error) {
        if (request.signal.aborted) throw request.signal.reason;
        throw lastError ?? error;
      }
      const { entry, release } = selection;
      if (attempt > 1 && !budget.take()) {
        release({ cancelled: true, latencyMs: 0 });
        throw lastError;
      }
      triedWorkerIds.add(entry.config.id);
      const { config: worker, adapter } = entry;
      const startedAt = Date.now();
      onDispatch?.(
        (result) =>
          release({
            cancelled: result.outcome === 'cancelled',
            failed:
              result.outcome === 'timeout' ||
              result.errorCode === 'upstream_error' ||
              result.errorCode === 'upstream_timeout' ||
              result.statusCode >= 500,
            latencyMs: Date.now() - startedAt,
            ttftMs: result.ttftMs,
          }),
        {
          strategy,
          workerId: worker.id,
          modelSelected: model,
          attempts: attempt,
        },
      );
      let response;
      try {
        response = await (
          request.stream
            ? adapter.chatStream.bind(adapter)
            : adapter.chat.bind(adapter)
        )(
          {
            model,
            body: request.body as ChatBody,
            requestId: request.id,
            traceparent,
          },
          request.signal,
        );
      } catch (error) {
        const cancelled =
          request.signal.aborted &&
          (request.signal.reason as { code?: string })?.code ===
            'client_cancelled';
        release({
          cancelled,
          failed:
            !cancelled &&
            (!(error instanceof UpstreamError) ||
              error.status === undefined ||
              error.status >= 500),
          latencyMs: Date.now() - startedAt,
        });
        if (request.signal.aborted) throw request.signal.reason;
        if (
          !(error instanceof UpstreamError) ||
          !error.retryable ||
          (error.retryAfterMs ?? 0) > 500 ||
          attempt >= config.resilience.maxAttempts ||
          !budget.allowed()
        )
          throw error;
        lastError = error;
        const nextCtx = {
          request,
          model,
          triedWorkerIds,
          attempt: attempt + 1,
        };
        // Backoff never reserves a worker slot; a saturated candidate waits for capacity in acquire.
        if (!router.candidates(nextCtx).length) throw error;
        const delay = backoff(attempt, Math.random, error.retryAfterMs);
        if (Date.now() + delay >= request.deadlineAt) throw error;
        await waitForRetry(delay, request.signal);
        continue;
      }
      if (!onDispatch) release({ latencyMs: Date.now() - startedAt });
      return {
        ...response,
        contentType: request.stream ? 'text/event-stream' : 'application/json',
        headers: {
          'x-gateway-model': model,
          'x-gateway-worker': worker.id,
          'x-gateway-routing': strategy,
          'x-gateway-attempts': String(attempt),
          'x-gateway-fallback': 'false',
        },
      };
    }
    throw lastError;
  };

  async function listModels(signal: AbortSignal) {
    signal.throwIfAborted();
    return {
      object: 'list',
      data: config.models
        .filter((model) => registry.eligible(model.id).length > 0)
        .map((model) => ({
          id: model.id,
          object: 'model',
          created: 0,
          owned_by: 'gateway',
        })),
    };
  }

  return {
    chat,
    listModels,
    registry,
    close: () => {
      unsubscribe();
      queue.stop();
      return registry.close();
    },
  };
}
