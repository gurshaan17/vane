import type { GatewayRequest, RouteContext } from '@gateway/shared';
import type { ResolvedConfig } from './config.js';
import { GatewayError } from './errors.js';
import {
  UpstreamError,
  modelRateLimited,
  providerAccountFailure,
} from './adapter.js';
import { WorkerRegistry, type WorkerOutcome } from './registry.js';
import {
  WorkerRouter,
  baselineStrategy,
  type BaselineStrategy,
} from './router.js';
import { DispatchQueue, QueueTimeoutError } from './queue.js';
import { analyzeRequest, maxOutputTokens } from './analyzer.js';
import { ModelRegistry } from './models.js';
import { ModelSelector } from './selector.js';
import { accountPrice, pricedModels } from './billing/pricing.js';
import { maxPricing } from './billing/service.js';
import { RetryBudget, backoff, waitForRetry } from './retry.js';
import type { ChatDispatch } from './app.js';
import type { ChatBody } from './validation.js';
import type { FinalizedRequest } from './lifecycle.js';
import { Coalescer } from './coalescer.js';
import { sha256 } from './cache.js';
import { SpanKind, type Context } from '@opentelemetry/api';
import { GatewayMetrics } from './metrics.js';
import { Telemetry, fail } from './tracing.js';

type DispatchResult = Awaited<ReturnType<ChatDispatch>>;
type OnDispatch = Parameters<ChatDispatch>[3];
type Route = NonNullable<Parameters<NonNullable<OnDispatch>>[1]>;

function generationSample(result: FinalizedRequest, startedAt: number) {
  const tokens = result.usage?.completion_tokens;
  if (
    result.outcome !== 'completed' ||
    !result.generation ||
    typeof tokens !== 'number' ||
    !Number.isSafeInteger(tokens) ||
    tokens < 2
  )
    return;
  const { firstTokenAt, finishedAt } = result.generation;
  const elapsed = finishedAt - firstTokenAt;
  if (elapsed > 0 && firstTokenAt >= startedAt)
    return {
      ttftMs: firstTokenAt - startedAt,
      tokensPerSec: ((tokens - 1) / elapsed) * 1_000,
    };
}

/** Baseline routing reserves capacity before upstream dispatch. */
export function createWorkerDispatch(
  config: ResolvedConfig,
  telemetry: Telemetry = new Telemetry(
    new GatewayMetrics({ defaultMetrics: false }),
  ),
) {
  const { metrics } = telemetry;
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
  const models = new ModelRegistry(
    config.models,
    config.auth.keys,
    // Accounts pay per token, so they see only models with a price.
    config.accounts ? pricedModels(config.models) : undefined,
  );
  const selector = new ModelSelector(models, config.selector);
  const coalescer = new Coalescer<DispatchResult, Route>(
    () => new UpstreamError('timeout', false),
  );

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
  async function acquire(
    ctx: RouteContext,
    strategy: BaselineStrategy,
    trace: Context | undefined,
  ) {
    const select = () =>
      telemetry.stage('route', 'route', trace, (span) => {
        const selection = router.select(ctx, strategy);
        span.setAttribute('worker.id', selection.entry.config.id);
        return selection;
      });
    try {
      return select();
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
      const waitStarted = performance.now();
      try {
        await ticket.wait();
      } catch (waitError) {
        if (ctx.request.signal.aborted) throw ctx.request.signal.reason;
        if (waitError instanceof QueueTimeoutError) {
          if (waitError.deadlineReached || Date.now() >= ctx.request.deadlineAt)
            throw new UpstreamError('timeout', false);
          throw overloaded(ctx);
        }
        throw waitError;
      } finally {
        ticket.close();
        metrics.queueWait.observe(
          { model: metrics.model(ctx.model) },
          (performance.now() - waitStarted) / 1000,
        );
      }
      return select();
    }
  }

  const chat: ChatDispatch = async (
    request: GatewayRequest,
    extensions,
    trace,
    onDispatch,
    onRanking,
    reuse,
  ) => {
    const analysis =
      request.analysis ??
      analyzeRequest({
        body: request.body,
        endpoint: request.endpoint,
        stream: request.stream,
        hint: request.taskHint,
      });
    const outputLimit = maxOutputTokens(request.body);
    const triedWorkerIds = new Set<string>();
    const ranking = telemetry.stage('select', 'select_model', trace, (span) => {
      const ranked = rankModels();
      span.setAttribute('model', ranked[0]);
      span.setAttribute('model.candidates', ranked.length);
      return ranked;
    });
    function rankModels(): string[] {
      if (request.model === 'auto') {
        const selection = selector.rank(
          request.keyId,
          request.priority,
          analysis,
          outputLimit,
          (model) => {
            const eligible = router.candidates({
              request,
              model,
              triedWorkerIds,
              attempt: 1,
            });
            if (eligible.length)
              return { live: registry.modelPerformance(model, eligible) };
          },
        );
        onRanking?.(selection);
        const ranked = selection.modelRanking.map(({ model }) => model);
        if (ranked.length)
          metrics.modelSelection.inc({
            task: analysis.task,
            priority: request.priority,
            model: metrics.model(ranked[0]),
          });
        return ranked;
      }
      return [
        models.resolveExplicit(
          request.model,
          request.keyId,
          analysis,
          outputLimit,
        ).id,
      ];
    }
    const strategy = baselineStrategy(extensions.routing ?? defaultStrategy);
    if (reuse?.coalesceKey && !request.stream && config.coalescer.enabled) {
      // The shared execution is keyed by the reuse key, the resolved model and routing policy.
      const key = sha256(`${reuse.coalesceKey}\n${ranking[0]}\n${strategy}`);
      const { value, coalesced } = await coalescer.run(
        key,
        request.signal,
        request.deadlineAt,
        // The shared execution releases its worker lease itself, independent of any client.
        ({ signal, publish }) =>
          execute(
            { ...request, signal },
            ranking,
            strategy,
            trace,
            undefined,
            publish,
          ),
        (route) => onDispatch?.(() => {}, route),
      );
      return { ...value, coalesced };
    }
    return execute(request, ranking, strategy, trace, onDispatch);
  };

  async function execute(
    request: GatewayRequest,
    ranking: string[],
    strategy: BaselineStrategy,
    trace: Context | undefined,
    onDispatch: OnDispatch,
    onRoute?: (route: Route) => void,
  ): Promise<DispatchResult> {
    const triedWorkerIds = new Set<string>();
    budget.recordRequest();
    let rank = 0;
    const context = (model: string, attempt: number): RouteContext => ({
      request,
      model,
      triedWorkerIds,
      attempt,
    });
    async function acquireRanked(attempt: number) {
      for (;;) {
        const model = ranking[rank];
        try {
          return {
            ...(await acquire(context(model, attempt), strategy, trace)),
            model,
          };
        } catch (error) {
          if (
            !(error instanceof GatewayError) ||
            error.code !== 'no_healthy_worker' ||
            rank + 1 >= ranking.length
          )
            throw error;
          rank++;
          metrics.failovers.inc({ kind: 'model' });
        }
      }
    }
    let lastError: unknown;
    for (let attempt = 1; attempt <= config.resilience.maxAttempts; attempt++) {
      request.signal.throwIfAborted();
      if (Date.now() >= request.deadlineAt)
        throw new UpstreamError('timeout', false);
      let selection;
      try {
        selection = await acquireRanked(attempt);
      } catch (error) {
        if (request.signal.aborted) throw request.signal.reason;
        if (lastError) throw lastError;
        // Nothing failed this time: the model is paused after earlier upstream 429s.
        const paused =
          error instanceof GatewayError && error.code === 'no_healthy_worker'
            ? registry.cooldownRemaining(ranking[rank])
            : undefined;
        throw paused === undefined ? error : modelRateLimited(paused);
      }
      const { entry, model } = selection;
      const span = telemetry.startSpan(
        'upstream',
        trace,
        {
          'worker.id': entry.config.id,
          model,
          'retry.attempt': attempt,
          'gateway.stream': request.stream,
        },
        SpanKind.CLIENT,
      );
      let ended = false;
      // Every exit path releases the lease exactly once; the attempt span and histogram follow it.
      const release = (outcome: WorkerOutcome) => {
        selection.release(outcome);
        if (ended) return;
        ended = true;
        if (!outcome.cancelled)
          metrics.upstream.observe(
            { worker: entry.config.id },
            outcome.latencyMs / 1000,
          );
        if (outcome.ttftMs !== undefined)
          span.setAttribute('ttft_ms', outcome.ttftMs);
        if (outcome.cancelled) span.setAttribute('gateway.cancelled', true);
        if (outcome.failed) fail(span, { code: 'upstream_failure' });
        span.end();
      };
      if (attempt > 1) metrics.failovers.inc({ kind: 'worker' });
      if (attempt > 1 && !budget.take()) {
        release({ cancelled: true, latencyMs: 0 });
        throw lastError;
      }
      triedWorkerIds.add(entry.config.id);
      const { config: worker, adapter } = entry;
      const startedAt = Date.now();
      const route: Route = {
        strategy,
        workerId: worker.id,
        modelSelected: model,
        attempts: attempt,
        modelFallback: rank > 0,
      };
      onRoute?.(route);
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
            generation: generationSample(result, startedAt),
          }),
        route,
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
            traceparent: telemetry.traceparent(span),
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
              error.status >= 500 ||
              providerAccountFailure(error.status)),
          latencyMs: Date.now() - startedAt,
        });
        if (request.signal.aborted) throw request.signal.reason;
        // A 429 pauses only this model on this worker; failover need not wait it out.
        const rateLimited =
          error instanceof UpstreamError && error.status === 429;
        let failure = error;
        if (rateLimited) {
          const { defaultCooldownMs, maxCooldownMs } =
            config.resilience.upstreamRateLimit;
          const pauseMs = Math.min(
            error.retryAfterMs ?? defaultCooldownMs,
            maxCooldownMs,
          );
          registry.coolDown(worker.id, model, pauseMs);
          // The pause already excludes this model here; the worker's other models stay usable.
          triedWorkerIds.delete(worker.id);
          // The client always learns when to retry, even without a provider hint.
          failure = modelRateLimited(pauseMs);
        }
        if (
          !(error instanceof UpstreamError) ||
          !error.retryable ||
          (!rateLimited && (error.retryAfterMs ?? 0) > 500) ||
          attempt >= config.resilience.maxAttempts ||
          !budget.allowed()
        )
          throw failure;
        lastError = failure;
        // Backoff never reserves a worker slot; a saturated candidate waits for capacity in acquire.
        if (
          !ranking
            .slice(rank)
            .some(
              (candidate) =>
                router.candidates(context(candidate, attempt + 1)).length,
            )
        )
          throw failure;
        const delay = backoff(
          attempt,
          Math.random,
          rateLimited ? 0 : error.retryAfterMs,
        );
        if (Date.now() + delay >= request.deadlineAt) throw failure;
        metrics.retries.inc({ reason: error.kind });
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
          'x-gateway-fallback': String(rank > 0),
        },
      };
    }
    throw lastError;
  }

  /**
   * A cached answer is served only if current policy would still produce it:
   * explicit requests re-run their permission and compatibility checks (and
   * surface the same errors a miss would); auto requires the cached model to be
   * permitted and compatible for this key now.
   */
  function authorizeCached(request: GatewayRequest, model: string) {
    const analysis =
      request.analysis ??
      analyzeRequest({
        body: request.body,
        endpoint: request.endpoint,
        stream: request.stream,
        hint: request.taskHint,
      });
    const outputLimit = maxOutputTokens(request.body);
    if (request.model !== 'auto')
      return (
        models.resolveExplicit(
          request.model,
          request.keyId,
          analysis,
          outputLimit,
        ).id === model
      );
    try {
      return (
        models.resolveExplicit(model, request.keyId, analysis, outputLimit)
          .id === model
      );
    } catch {
      return false;
    }
  }

  const byId = new Map(config.models.map((model) => [model.id, model]));
  async function listModels(signal: AbortSignal, keyId: string) {
    signal.throwIfAborted();
    const permitted = models.permitted(keyId);
    return {
      object: 'list',
      data: [
        ...config.models
          .filter(
            (model) =>
              (!permitted || permitted.has(model.id)) &&
              registry.eligible(model.id).length > 0,
          )
          .map((model) => model.id),
        'auto',
      ].map((id) => {
        const pricing = byId.get(id)?.pricing;
        const price = pricing && accountPrice(pricing, config.billing.markup);
        return {
          id,
          object: 'model',
          created: 0,
          owned_by: 'gateway',
          // USD per million tokens, markup included: what an account pays.
          ...(price && {
            pricing: {
              input_per_1m_usd: price.inputPer1M,
              output_per_1m_usd: price.outputPer1M,
            },
          }),
        };
      }),
    };
  }

  /**
   * The price to hold credit at before dispatch: the requested model's, or
   * for auto the highest among the models this key may use.
   */
  function holdPricing(name: string, keyId: string) {
    if (name !== 'auto') return models.find(name)?.pricing;
    const permitted = models.permitted(keyId);
    return maxPricing(
      config.models.filter((model) => !permitted || permitted.has(model.id)),
    );
  }

  return {
    chat,
    listModels,
    holdPricing,
    /** A model's list price by canonical id. */
    pricingOf: (id: string) => byId.get(id)?.pricing,
    registry,
    coalescer,
    queue,
    authorizeCached,
    close: () => {
      unsubscribe();
      coalescer.close(
        new GatewayError(
          503,
          'no_healthy_worker',
          'Gateway is shutting down',
          'server_error',
        ),
      );
      queue.stop();
      return registry.close();
    },
  };
}
