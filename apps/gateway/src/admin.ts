import Fastify, { type FastifyInstance } from 'fastify';
import type {
  AdminDecisions,
  AdminModel,
  AdminStats,
  AdminWorker,
} from '@gateway/shared';
import { requireRole } from './auth.js';
import { redactConfig } from './config.js';
import { errorBody, GatewayError, normalizeError } from './errors.js';
import { requestId } from './lifecycle.js';
import type { Generation, Runtime } from './runtime.js';
import type { AccountService } from './accounts/service.js';
import { bodyObject } from './accounts/http.js';

export function workerSnapshots(generation: Generation): AdminWorker[] {
  const { registry } = generation.dispatch;
  return [...registry.entries.values()].map((entry) => {
    const { config, state } = entry;
    const rateLimitedModels = registry.rateLimitedModels(entry);
    return {
      id: config.id,
      backend: config.backend,
      baseUrl: config.baseUrl,
      models: Object.keys(config.models),
      loadedModels: [...state.loadedModels],
      health: state.health,
      breaker: state.breaker,
      inFlight: state.inFlight,
      maxConcurrency: config.maxConcurrency,
      ...(state.queueDepth !== undefined && { queueDepth: state.queueDepth }),
      ewmaLatencyMs: state.ewmaLatencyMs,
      ewmaTtftMs: state.ewmaTtftMs,
      recentErrorRate: state.recentErrorRate,
      sampleCount: state.sampleCount,
      ...(rateLimitedModels && { rateLimitedModels }),
      lastProbeAt: state.lastProbeAt || null,
    };
  });
}

export function modelSnapshots(generation: Generation): AdminModel[] {
  const registry = generation.dispatch.registry;
  return generation.config.models.map((model) => {
    const eligible = registry.eligible(model.id);
    return {
      id: model.id,
      aliases: model.aliases,
      capabilities: model.capabilities,
      contextWindow: model.contextWindow,
      qualitySource: model.qualitySource,
      quality: model.quality,
      ...(model.costPer1kTokens !== undefined && {
        costPer1kTokens: model.costPer1kTokens,
      }),
      ...(model.pricing && { pricing: model.pricing }),
      baseline: model.baseline,
      live: registry.modelPerformance(model.id, eligible) ?? null,
      eligibleWorkers: eligible.map((entry) => entry.config.id),
    };
  });
}

export function statsSnapshot(runtime: Runtime): AdminStats {
  const generation = runtime.current;
  return {
    at: Date.now(),
    uptimeMs: runtime.stats.uptimeMs,
    configVersion: generation.version,
    inFlight: runtime.admission.inFlight,
    window: runtime.stats.window(),
    totals: { ...runtime.stats.totals },
    cache: { entries: runtime.cache.size, bytes: runtime.cache.bytes },
    workers: workerSnapshots(generation),
    eventLoopDelayMs: { ...runtime.loop.delay },
  };
}

/**
 * The admin plane and /metrics on their own listener. Every route requires an admin key; in
 * open mode (no keys configured) it is unauthenticated, like the public API,
 * and binds to localhost by default.
 */
export function createAdminApp(runtime: Runtime) {
  const config = runtime.current.config;
  const app = Fastify({
    logger: { level: config.logging.level },
    bodyLimit: 1024,
    requestIdHeader: false,
    genReqId: (request) => requestId(request.headers['x-request-id']),
  });
  if (runtime.current.authenticator.open)
    app.log.warn(
      'auth.keys is empty: the admin listener is unauthenticated; keep it on a private interface',
    );
  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
    reply.header('cache-control', 'no-store');
    const authenticator = runtime.current.authenticator;
    if (!authenticator.open)
      requireRole(authenticator.authenticate(request.headers), 'admin');
  });
  app.setErrorHandler((error, request, reply) => {
    const failure = normalizeError(error);
    if (failure.statusCode >= 500 && failure.statusCode !== 503)
      request.log.error({ err: error }, 'admin request failed');
    if (failure.statusCode === 401) reply.header('www-authenticate', 'Bearer');
    reply.code(failure.statusCode).send(errorBody(failure, request.id));
  });
  app.setNotFoundHandler((_request, reply) => {
    reply.send(new GatewayError(404, 'not_found', 'Route not found'));
  });

  // Prometheus scrape target; needs an admin key unless the gateway runs open.
  app.get('/metrics', async (_request, reply) => {
    const { contentType, body } = await runtime.metrics.render();
    return reply.type(contentType).send(body);
  });
  app.get('/admin/stats', async () => statsSnapshot(runtime));
  app.get('/admin/workers', async () => ({
    configVersion: runtime.current.version,
    workers: workerSnapshots(runtime.current),
  }));
  app.get('/admin/models', async () => ({
    configVersion: runtime.current.version,
    models: modelSnapshots(runtime.current),
  }));
  app.get<{ Querystring: { limit?: string } }>(
    '/admin/decisions',
    async (request): Promise<AdminDecisions> => {
      const raw = request.query.limit;
      const limit = raw === undefined ? 100 : Number(raw);
      if (!Number.isSafeInteger(limit) || limit < 1)
        throw new GatewayError(
          400,
          'invalid_request',
          'limit must be a positive integer',
        );
      return {
        decisions: runtime.decisions.recent(limit),
        capacity: runtime.decisions.capacity,
      };
    },
  );
  app.get('/admin/config', async () => ({
    version: runtime.current.version,
    loadedAt: runtime.current.loadedAt,
    config: redactConfig(runtime.current.config),
  }));
  app.post('/admin/config/reload', async () => runtime.reload());
  if (runtime.accounts) registerUserAdmin(app, runtime.accounts);
  return app;
}

type UserParams = { Params: { id: string } };

/** Account administration: look up users, adjust credit, disable, reset passwords. */
function registerUserAdmin(app: FastifyInstance, accounts: AccountService) {
  app.get<{ Querystring: { limit?: string; before?: string; email?: string } }>(
    '/admin/users',
    async (request) => accounts.adminListUsers(request.query),
  );
  app.get<UserParams>('/admin/users/:id', async (request) =>
    accounts.adminUser(request.params.id),
  );
  app.post<UserParams>('/admin/users/:id/credits', async (request) =>
    accounts.adminAdjustCredits(request.params.id, bodyObject(request)),
  );
  app.post<UserParams>('/admin/users/:id/disable', async (request) => ({
    user: await accounts.adminSetStatus(request.params.id, 'disabled'),
  }));
  app.post<UserParams>('/admin/users/:id/enable', async (request) => ({
    user: await accounts.adminSetStatus(request.params.id, 'active'),
  }));
  app.post<UserParams>('/admin/users/:id/password', async (request, reply) => {
    await accounts.adminSetPassword(
      request.params.id,
      bodyObject(request).password,
    );
    return reply.code(204).send();
  });
}
