import { Readable } from 'node:stream';
import { retryAfter } from './retry.js';
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { Pool } from 'undici';
import { z } from 'zod';
import { GatewayError } from './errors.js';
import type { ResolvedConfig } from './config.js';

export interface UpstreamRequest {
  /** Canonical ID; translated to the worker's configured model name. */
  model: string;
  body: Record<string, unknown>;
  requestId?: string;
  traceparent?: string;
}
export interface UpstreamResponse {
  statusCode: number;
  body: Record<string, unknown>;
}
export interface UpstreamStream {
  statusCode: number;
  body: import('node:stream').Readable;
}
export interface WorkerAdapter {
  chatStream(
    request: UpstreamRequest,
    signal: AbortSignal,
  ): Promise<UpstreamStream>;
  chat(
    request: UpstreamRequest,
    signal: AbortSignal,
  ): Promise<UpstreamResponse>;
  listModels(signal: AbortSignal): Promise<string[]>;
  health(signal: AbortSignal): Promise<{ ok: boolean; latencyMs: number }>;
  metrics?(signal: AbortSignal): Promise<{ queueDepth?: number }>;
  /**
   * Health and served models in one round trip, for backends without a
   * separate health route. When present the registry probes with this alone.
   */
  probe?(
    signal: AbortSignal,
  ): Promise<{ ok: boolean; latencyMs: number; models: string[] }>;
  close(): Promise<void>;
}

/** Where an OpenAI-compatible backend keeps its routes and what it reports. */
interface BackendProfile {
  chatPath: string;
  modelsPath: string;
  /** JSON `{ ok: true }` route; absent: a successful model listing is the health signal. */
  healthPath?: string;
  /** Prometheus text exposing `mock_waiting_requests`. */
  metricsPath?: string;
  /** Prefix the backend puts on listed model IDs but not on request model names. */
  listedModelPrefix?: string;
  /** Ask for the final usage chunk on streams so token quotas use actual counts. */
  requestStreamUsage: boolean;
  /** Rewrites the outgoing body for the backend's dialect, in place. */
  adaptBody?: (payload: Record<string, unknown>, upstreamModel: string) => void;
}

/**
 * Sampling knobs OpenAI's reasoning models (GPT-6 and the o-series) reject
 * unless left at their defaults. They only change how varied the wording is,
 * so they are dropped rather than failing the request; parameters that change
 * the contract of the reply (stop, logprobs) are left to fail visibly.
 */
const FIXED_SAMPLING = [
  'temperature',
  'top_p',
  'presence_penalty',
  'frequency_penalty',
] as const;
/** Models that reason by default and refuse temperature, top_p and penalties. */
const OPENAI_REASONING_MODEL =
  /^(?:gpt-6|gpt-5\.(?:[5-9]|\d{2,})|gpt-5(?:-mini|-nano)?$|o\d)/;

/** OpenAI's chat API, where newer models refuse the older field names. */
export function adaptOpenAIBody(
  payload: Record<string, unknown>,
  upstreamModel: string,
) {
  // Every OpenAI chat model accepts max_completion_tokens; GPT-5 and later refuse max_tokens.
  if (payload.max_tokens !== undefined) {
    payload.max_completion_tokens ??= payload.max_tokens;
    delete payload.max_tokens;
  }
  if (OPENAI_REASONING_MODEL.test(upstreamModel))
    for (const field of FIXED_SAMPLING) delete payload[field];
}
const profiles = {
  mock: {
    chatPath: '/v1/chat/completions',
    modelsPath: '/v1/models',
    healthPath: '/health',
    metricsPath: '/metrics',
    requestStreamUsage: false,
  },
  // Google's OpenAI-compatible surface: baseUrl ends in /v1beta/openai.
  gemini: {
    chatPath: '/chat/completions',
    modelsPath: '/models',
    listedModelPrefix: 'models/',
    requestStreamUsage: true,
  },
  // DeepSeek's OpenAI-format API: baseUrl is https://api.deepseek.com.
  deepseek: {
    chatPath: '/chat/completions',
    modelsPath: '/models',
    requestStreamUsage: true,
  },
  // OpenAI itself: baseUrl is https://api.openai.com/v1.
  openai: {
    chatPath: '/chat/completions',
    modelsPath: '/models',
    requestStreamUsage: true,
    adaptBody: adaptOpenAIBody,
  },
} satisfies Record<string, BackendProfile>;

export function createWorkerAdapter(
  worker: ResolvedConfig['workers'][number],
  timeouts: Pick<
    ResolvedConfig['resilience'],
    'connectTimeoutMs' | 'firstByteTimeoutMs'
  >,
): WorkerAdapter {
  if (worker.backend === 'mock') return new MockWorkerAdapter(worker, timeouts);
  if (worker.backend === 'gemini')
    return new OpenAICompatibleAdapter(worker, timeouts, profiles.gemini);
  if (worker.backend === 'deepseek')
    return new OpenAICompatibleAdapter(worker, timeouts, profiles.deepseek);
  if (worker.backend === 'openai')
    return new OpenAICompatibleAdapter(worker, timeouts, profiles.openai);
  throw new Error(`The ${worker.backend} backend is not implemented`);
}

export class UpstreamError extends GatewayError {
  constructor(
    public readonly kind: 'connect' | 'timeout' | 'http' | 'stream',
    public readonly retryable: boolean,
    public readonly status?: number,
    public readonly retryAfterMs?: number,
  ) {
    // A provider 429 is the caller's signal to back off, not a gateway fault.
    const limited = kind === 'http' && status === 429;
    super(
      limited ? 429 : kind === 'timeout' ? 504 : 502,
      limited
        ? 'upstream_rate_limited'
        : kind === 'timeout'
          ? 'upstream_timeout'
          : 'upstream_error',
      limited
        ? 'The upstream provider rate-limited this model; retry later'
        : kind === 'timeout'
          ? 'Upstream request timed out'
          : 'Upstream request failed',
      limited ? 'rate_limit_error' : 'server_error',
      limited && retryAfterMs !== undefined
        ? { 'retry-after': retryAfterSeconds(retryAfterMs) }
        : {},
    );
  }
}

/**
 * The provider refused the gateway's own credentials: a revoked key (401),
 * an exhausted prepaid balance (402, DeepSeek) or a forbidden project (403).
 * The caller did nothing wrong, so these fail over and count against the
 * worker like an outage rather than reaching the client as its own error.
 */
export const providerAccountFailure = (status: number | undefined) =>
  status === 401 || status === 402 || status === 403;

export const retryAfterSeconds = (ms: number) =>
  String(Math.max(1, Math.ceil(ms / 1000)));

/** The gateway's own answer while every worker serving a model is paused after 429s. */
export function modelRateLimited(retryAfterMs: number) {
  return new GatewayError(
    429,
    'upstream_rate_limited',
    'The upstream provider rate-limited this model; retry later',
    'rate_limit_error',
    { 'retry-after': retryAfterSeconds(retryAfterMs) },
  );
}

/**
 * Google states the wait in the error body (RetryInfo.retryDelay, e.g. "37s")
 * rather than a Retry-After header. Only that number is extracted from a
 * bounded read; the body itself is never surfaced.
 */
async function retryDelayFromBody(body: Readable): Promise<number | undefined> {
  let text = '';
  try {
    for await (const chunk of body) {
      text += String(chunk);
      if (text.length > 16384) break;
    }
  } catch {
    return undefined;
  } finally {
    body.destroy();
  }
  const match = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(text);
  return match ? Number(match[1]) * 1000 : undefined;
}

function traceparent(inbound?: string) {
  if (inbound && /^00-[\da-f]{32}-[\da-f]{16}-[\da-f]{2}$/.test(inbound)) {
    const [, trace, parent] = inbound.split('-');
    if (trace !== '0'.repeat(32) && parent !== '0'.repeat(16)) return inbound;
  }
  return `00-${randomBytes(16).toString('hex')}-${randomBytes(8).toString('hex')}-01`;
}

const jsonObject = z.record(z.unknown());
const modelList = z.object({
  data: z.array(z.object({ id: z.string().min(1) })),
});

/** OpenAI-compatible transport; one keep-alive pool per worker. */
export class OpenAICompatibleAdapter implements WorkerAdapter {
  private readonly pool: Pool;
  private readonly probePool: Pool;
  private readonly basePath: string;
  private closing?: Promise<void>;
  private readonly firstByteTimeoutMs: number;
  readonly metrics?: WorkerAdapter['metrics'];
  readonly probe?: WorkerAdapter['probe'];

  constructor(
    private readonly worker: ResolvedConfig['workers'][number],
    timeouts: Pick<
      ResolvedConfig['resilience'],
      'connectTimeoutMs' | 'firstByteTimeoutMs'
    >,
    private readonly profile: BackendProfile,
  ) {
    if (profile.metricsPath) this.metrics = (signal) => this.queueDepth(signal);
    if (!profile.healthPath) this.probe = (signal) => this.probeModels(signal);
    this.firstByteTimeoutMs = timeouts.firstByteTimeoutMs;
    const url = new URL(worker.baseUrl);
    this.basePath = url.pathname.replace(/\/+$/, '');
    this.probePool = new Pool(url.origin, {
      connections: 2,
      pipelining: 1,
      connectTimeout: timeouts.connectTimeoutMs,
      bodyTimeout: 0,
    });
    this.pool = new Pool(url.origin, {
      connections: worker.maxConcurrency,
      pipelining: 1,
      connectTimeout: timeouts.connectTimeoutMs,
      headersTimeout: timeouts.firstByteTimeoutMs,
      // JSON uses the total deadline; the streaming proxy owns SSE body timers.
      bodyTimeout: 0,
    });
  }

  private async request(
    path: string,
    signal: AbortSignal,
    request?: UpstreamRequest,
    streaming = false,
    text = false,
  ) {
    signal.throwIfAborted();
    let receivedHeaders = false;
    const timeout = new AbortController();
    const timer = setTimeout(
      () => timeout.abort(new UpstreamError('timeout', true)),
      this.firstByteTimeoutMs,
    );
    timer.unref();
    const attemptSignal = AbortSignal.any([signal, timeout.signal]);
    try {
      // Construct an allowlist; neither client Authorization nor transport headers enter here.
      const headers: Record<string, string> = {
        accept: streaming ? 'text/event-stream' : 'application/json',
        traceparent: traceparent(request?.traceparent),
        ...(request?.requestId ? { 'x-request-id': request.requestId } : {}),
        ...(this.worker.apiKey
          ? { authorization: `Bearer ${this.worker.apiKey}` }
          : {}),
      };
      let body: string | undefined;
      if (request) {
        const payload = { ...request.body };
        delete payload.gateway;
        payload.model = this.worker.models[request.model];
        this.profile.adaptBody?.(payload, payload.model as string);
        if (
          streaming &&
          this.profile.requestStreamUsage &&
          payload.stream_options === undefined
        )
          payload.stream_options = { include_usage: true };
        body = JSON.stringify(payload);
        headers['content-type'] = 'application/json';
      }
      const response = await (request ? this.pool : this.probePool).request({
        path: `${this.basePath}${path}`,
        method: request ? 'POST' : 'GET',
        headers,
        body,
        signal: attemptSignal,
        // No redirect following: worker credentials must stay on the configured origin.
      });
      receivedHeaders = true;
      // Discarded HTTP error bodies can emit an asynchronous abort error on destroy.
      response.body.on('error', () => {});
      if (response.statusCode < 200 || response.statusCode >= 300) {
        let delay = retryAfter(response.headers['retry-after']);
        if (response.statusCode === 429 && delay === undefined)
          delay = await retryDelayFromBody(response.body);
        // Destroy instead of buffering an error body that could contain credentials or never end.
        else response.body.destroy();
        throw new UpstreamError(
          'http',
          [429, 502, 503, 504].includes(response.statusCode) ||
            providerAccountFailure(response.statusCode),
          response.statusCode,
          delay,
        );
      }
      if (streaming) {
        if (
          !String(response.headers['content-type']).startsWith(
            'text/event-stream',
          )
        ) {
          response.body.destroy();
          throw new UpstreamError('stream', false);
        }
        const iterator = response.body[Symbol.asyncIterator]();
        const first = await iterator.next();
        clearTimeout(timer);
        if (first.done) throw new UpstreamError('stream', false);
        const source = response.body;
        const body = new Readable({
          read() {
            void iterator.next().then(
              (next) => this.push(next.done ? null : next.value),
              (error) => this.destroy(error),
            );
          },
          destroy(error, callback) {
            source.destroy();
            callback(error);
          },
        });
        body.push(first.value);
        return { statusCode: response.statusCode, body };
      }
      try {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of response.body) {
          clearTimeout(timer);
          size += chunk.length;
          if (size > 16 * 1024 * 1024) throw new UpstreamError('stream', false);
          chunks.push(chunk);
        }
        const value = Buffer.concat(chunks).toString('utf8');
        const body: unknown = text ? value : JSON.parse(value);
        return { statusCode: response.statusCode, body };
      } finally {
        if (!response.body.readableEnded) response.body.destroy();
      }
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (timeout.signal.aborted) throw timeout.signal.reason;
      if (error instanceof UpstreamError) throw error;
      const code = (error as { code?: string })?.code;
      if (
        [
          'UND_ERR_CONNECT_TIMEOUT',
          'UND_ERR_HEADERS_TIMEOUT',
          'UND_ERR_BODY_TIMEOUT',
        ].includes(code ?? '')
      )
        throw new UpstreamError('timeout', true);
      throw new UpstreamError(
        receivedHeaders ? 'stream' : 'connect',
        [
          'ECONNREFUSED',
          'ECONNRESET',
          'ENOTFOUND',
          'EAI_AGAIN',
          'UND_ERR_SOCKET',
        ].includes(code ?? ''),
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async chatStream(
    request: UpstreamRequest,
    signal: AbortSignal,
  ): Promise<UpstreamStream> {
    if (!Object.hasOwn(this.worker.models, request.model))
      throw new GatewayError(
        503,
        'no_healthy_worker',
        'The configured worker does not serve this model',
        'server_error',
      );
    return (await this.request(
      this.profile.chatPath,
      signal,
      request,
      true,
    )) as UpstreamStream;
  }

  async chat(
    request: UpstreamRequest,
    signal: AbortSignal,
  ): Promise<UpstreamResponse> {
    if (!Object.hasOwn(this.worker.models, request.model))
      throw new GatewayError(
        503,
        'no_healthy_worker',
        'The configured worker does not serve this model',
        'server_error',
      );
    if (request.body.stream === true)
      throw new GatewayError(
        400,
        'invalid_request',
        'Streaming is not implemented yet',
      );
    const response = await this.request(this.profile.chatPath, signal, request);
    const parsed = jsonObject.safeParse(response.body);
    if (!parsed.success) throw new UpstreamError('stream', false);
    const body = parsed.data;
    // Report the public canonical ID rather than leaking a worker-specific model name.
    if (typeof body.model === 'string') body.model = request.model;
    return { statusCode: response.statusCode, body };
  }

  async listModels(signal: AbortSignal): Promise<string[]> {
    const response = await this.request(this.profile.modelsPath, signal);
    const parsed = modelList.safeParse(response.body);
    if (!parsed.success) throw new UpstreamError('stream', false);
    const prefix = this.profile.listedModelPrefix;
    return [
      ...new Set(
        parsed.data.data.map(({ id }) =>
          prefix && id.startsWith(prefix) ? id.slice(prefix.length) : id,
        ),
      ),
    ];
  }

  async health(signal: AbortSignal) {
    const startedAt = performance.now();
    try {
      if (!this.profile.healthPath) {
        await this.listModels(signal);
        return { ok: true, latencyMs: performance.now() - startedAt };
      }
      // Mock /health speaks JSON; malformed responses count as failed probes.
      const response = await this.request(this.profile.healthPath, signal);
      const body = jsonObject.safeParse(response.body);
      return {
        ok: body.success && body.data.ok === true,
        latencyMs: performance.now() - startedAt,
      };
    } catch {
      if (signal.aborted) throw signal.reason;
      return { ok: false, latencyMs: performance.now() - startedAt };
    }
  }

  /** One listing call answers both questions; a failure rejects like a failed listing. */
  private async probeModels(signal: AbortSignal) {
    const startedAt = performance.now();
    const models = await this.listModels(signal);
    return { ok: true, latencyMs: performance.now() - startedAt, models };
  }

  private async queueDepth(signal: AbortSignal) {
    const response = await this.request(
      this.profile.metricsPath!,
      signal,
      undefined,
      false,
      true,
    );
    const match = /^mock_waiting_requests\s+(\d+)\s*$/m.exec(
      String(response.body),
    );
    const queueDepth = match ? Number(match[1]) : undefined;
    return {
      queueDepth: Number.isSafeInteger(queueDepth) ? queueDepth : undefined,
    };
  }

  close(): Promise<void> {
    return (this.closing ??= Promise.all([
      this.pool.close(),
      this.probePool.close(),
    ]).then(() => undefined));
  }
}

/** The local mock worker: `/v1` routes, a JSON health route and queue metrics. */
export class MockWorkerAdapter extends OpenAICompatibleAdapter {
  constructor(
    worker: ResolvedConfig['workers'][number],
    timeouts: Pick<
      ResolvedConfig['resilience'],
      'connectTimeoutMs' | 'firstByteTimeoutMs'
    >,
  ) {
    super(worker, timeouts, profiles.mock);
  }
}
