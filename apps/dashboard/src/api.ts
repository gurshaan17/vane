import type {
  AdminDecisions,
  AdminModel,
  AdminStats,
  AdminWorker,
} from '@gateway/shared';

/** Why an admin call failed, in terms an operator can act on. */
export type AdminErrorKind =
  | 'unauthorized'
  | 'forbidden'
  | 'offline'
  | 'timeout'
  | 'http'
  | 'invalid';

export class AdminError extends Error {
  constructor(
    readonly kind: AdminErrorKind,
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

const KEY_STORAGE = 'gateway-admin-key';

/**
 * The admin key typed into the dashboard lives only in sessionStorage for this
 * tab. It is never part of the build; with a server-side key configured on the
 * dev/preview proxy, no key is needed in the browser at all.
 */
export const adminKey = {
  get(): string | undefined {
    try {
      return sessionStorage.getItem(KEY_STORAGE) ?? undefined;
    } catch {
      return undefined;
    }
  },
  set(value: string | undefined) {
    try {
      if (value) sessionStorage.setItem(KEY_STORAGE, value);
      else sessionStorage.removeItem(KEY_STORAGE);
    } catch {
      // Storage disabled: the key simply is not remembered.
    }
  },
};

type Guard<T> = (value: unknown) => value is T;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

function isWorker(value: unknown): value is AdminWorker {
  return (
    isObject(value) &&
    typeof value.id === 'string' &&
    typeof value.health === 'string' &&
    typeof value.breaker === 'string' &&
    isNumber(value.inFlight) &&
    isNumber(value.maxConcurrency)
  );
}

export const isStats: Guard<AdminStats> = (value): value is AdminStats =>
  isObject(value) &&
  isNumber(value.at) &&
  isNumber(value.configVersion) &&
  isNumber(value.inFlight) &&
  isObject(value.window) &&
  isNumber(value.window.requests) &&
  isNumber(value.window.ratePerSec) &&
  isObject(value.totals) &&
  Array.isArray(value.workers) &&
  value.workers.every(isWorker) &&
  isObject(value.eventLoopDelayMs);

export const isModels: Guard<{ models: AdminModel[] }> = (
  value,
): value is { models: AdminModel[] } =>
  isObject(value) &&
  Array.isArray(value.models) &&
  value.models.every(
    (model) =>
      isObject(model) &&
      typeof model.id === 'string' &&
      Array.isArray(model.eligibleWorkers),
  );

export const isDecisions: Guard<AdminDecisions> = (
  value,
): value is AdminDecisions =>
  isObject(value) &&
  isNumber(value.capacity) &&
  Array.isArray(value.decisions) &&
  value.decisions.every(
    (decision) =>
      isObject(decision) &&
      typeof decision.requestId === 'string' &&
      isNumber(decision.status),
  );

export interface RequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Injected in tests. */
  fetch?: typeof fetch;
  key?: string;
}

/** GET a same-origin admin path and check the response shape. */
export async function getAdmin<T>(
  path: string,
  guard: Guard<T>,
  options: RequestOptions = {},
): Promise<T> {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 5000);
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeout])
    : timeout;
  const key = options.key ?? adminKey.get();
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(path, {
      signal,
      headers: {
        accept: 'application/json',
        ...(key && { authorization: `Bearer ${key}` }),
      },
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    if (timeout.aborted)
      throw new AdminError(
        'timeout',
        'The gateway admin API did not respond in time',
      );
    throw new AdminError(
      'offline',
      'Cannot reach the gateway admin API. Is the gateway running, and is the dashboard proxy pointing at its admin port?',
    );
  }
  let body: unknown;
  const text = await response.text();
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }
  if (!response.ok) {
    const detail =
      isObject(body) &&
      isObject(body.error) &&
      typeof body.error.message === 'string'
        ? body.error.message
        : `HTTP ${response.status}`;
    if (response.status === 401)
      throw new AdminError(
        'unauthorized',
        'The admin API needs an admin key. Enter one, or start the dashboard with GATEWAY_ADMIN_KEY set.',
        401,
      );
    if (response.status === 403)
      throw new AdminError(
        'forbidden',
        'This key is valid but lacks the admin role.',
        403,
      );
    if (response.status === 502 || response.status === 504)
      throw new AdminError(
        'offline',
        'The dashboard proxy could not reach the gateway admin listener.',
        response.status,
      );
    throw new AdminError('http', detail, response.status);
  }
  if (!guard(body))
    throw new AdminError(
      'invalid',
      `Unexpected response from ${path}. The gateway and dashboard versions may not match.`,
      response.status,
    );
  return body;
}

export const api = {
  stats: (options?: RequestOptions) =>
    getAdmin('/admin/stats', isStats, options),
  models: (options?: RequestOptions) =>
    getAdmin('/admin/models', isModels, options),
  decisions: (limit: number, options?: RequestOptions) =>
    getAdmin(`/admin/decisions?limit=${limit}`, isDecisions, options),
};
