import { z } from 'zod';
import {
  capabilitySchema,
  prioritySchema,
  routingNameSchema,
  taskSchema,
} from './contracts.js';

const positive = z.number().finite().positive();
const integer = positive.int();
const nonnegative = z.number().finite().nonnegative();
const fraction = z.number().min(0).max(1);
const id = z.string().trim().min(1);
const httpUrl = z
  .string()
  .url()
  .refine(
    (value) =>
      ['http:', 'https:'].includes(new URL(value).protocol) &&
      !new URL(value).username &&
      !new URL(value).password,
    'Expected HTTP or HTTPS URL without embedded credentials',
  );
const envName = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'Expected environment variable name');
export const modelSpecSchema = z
  .object({
    id: id.refine((value) => value !== 'auto', 'auto is reserved'),
    aliases: z
      .array(id.refine((value) => value !== 'auto', 'auto is reserved'))
      .default([]),
    capabilities: z.array(capabilitySchema).nonempty(),
    contextWindow: integer,
    qualitySource: z.enum(['placeholder', 'evaluation']),
    quality: z.record(taskSchema, fraction),
    baseline: z
      .object({ ttftMs: nonnegative, tokensPerSec: positive })
      .strict(),
    costPer1kTokens: nonnegative.optional(),
    /**
     * The provider's list price in USD per million tokens. Accounts are billed
     * this plus billing.markup; models without it are not offered to accounts.
     */
    pricing: z
      .object({ inputPer1M: nonnegative, outputPer1M: nonnegative })
      .strict()
      .optional(),
  })
  .strict();
const HOSTED_BACKENDS = new Set(['gemini', 'deepseek', 'openai']);
export const workerConfigSchema = z
  .object({
    id,
    baseUrl: httpUrl,
    backend: z.enum(['vllm', 'ollama', 'mock', 'gemini', 'deepseek', 'openai']),
    models: z
      .record(id, id)
      .refine(
        (value) => Object.keys(value).length > 0,
        'At least one model is required',
      ),
    maxConcurrency: integer,
    weight: positive.optional(),
    apiKeyEnv: envName.optional(),
    /**
     * Per-worker overrides of the global health settings. Hosted APIs need a
     * slower probe cadence and more latency headroom than local workers.
     */
    health: z
      .object({
        probeIntervalMs: integer.optional(),
        probeTimeoutMs: integer.optional(),
        degradedLatencyMs: integer.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
const keySchema = z
  .object({
    // `user:` names account principals; configured keys may not use it.
    id: id.refine(
      (value) => !value.startsWith('user:'),
      'The user: prefix is reserved for accounts',
    ),
    name: id,
    hashEnv: envName,
    roles: z.array(z.enum(['client', 'bench', 'admin'])).nonempty(),
    allowedModels: z.array(id).nonempty(),
    // Absent: fall back to selector.defaultPriority.
    defaultPriority: prioritySchema.optional(),
    limits: z
      .object({ rpm: integer, tpm: integer, maxConcurrent: integer })
      .strict(),
  })
  .strict();
const weights = z
  .object({ quality: fraction, latency: fraction, cost: fraction })
  .strict()
  .refine(
    (value) => Math.abs(value.quality + value.latency + value.cost - 1) < 1e-9,
    'Selector weights must sum to 1',
  );
export const gatewayConfigSchema = z
  .object({
    server: z
      .object({
        port: integer.max(65535).default(8080),
        adminPort: integer.max(65535).default(8081),
        // The admin plane is local-only unless explicitly exposed.
        adminHost: z.string().min(1).default('127.0.0.1'),
        bodyLimitBytes: integer.default(1048576),
        maxMessages: integer.default(1024),
        maxHeaderBytes: integer.default(16384),
        maxHeaders: integer.default(100),
        defaultTimeoutMs: integer.default(120000),
        shutdownGraceMs: integer.default(30000),
        /**
         * Take the client address from X-Forwarded-For. Enable only behind a
         * reverse proxy that sets it; otherwise clients can spoof their address.
         */
        trustProxy: z.boolean().default(false),
      })
      .strict()
      .default({}),
    auth: z
      .object({ keys: z.array(keySchema).default([]) })
      .strict()
      .default({}),
    /** MongoDB for accounts, keys and credits. Absent: the gateway uses no database. */
    database: z
      .object({
        uriEnv: envName.default('MONGODB_URI'),
        name: z
          .string()
          .regex(/^[A-Za-z0-9_-]{1,63}$/, 'Expected a MongoDB database name')
          .default('vane'),
        /** Optional variable that overrides `name` when set and non-empty. */
        nameEnv: envName.optional(),
        connectTimeoutMs: integer.default(10000),
      })
      .strict()
      .optional(),
    /**
     * Self-service accounts: email and password sign-up, sessions, API keys
     * and credits. Needs the database section. Absent: no accounts.
     */
    accounts: z
      .object({
        session: z
          .object({
            ttlHours: integer.default(168),
            cookieName: z
              .string()
              .regex(/^[A-Za-z0-9_-]{1,64}$/, 'Expected a cookie name')
              .default('vane_session'),
            /** Send the cookie over HTTPS only. Turn off only for local HTTP development. */
            secureCookie: z.boolean().default(true),
          })
          .strict()
          .default({}),
        /** Per-account limits, shared by the account's API keys and its playground session. */
        limits: z
          .object({
            rpm: integer.default(60),
            tpm: integer.default(100000),
            maxConcurrent: integer.default(4),
          })
          .strict()
          .default({}),
        maxKeysPerUser: integer.max(100).default(10),
        /** Anyone may create an account. Off: sign-up answers that it is invite only. */
        signupOpen: z.boolean().default(true),
        /** Credit every new account starts with, in USD. */
        signupGrantUsd: nonnegative.max(1000).default(1),
        /** Sign-up and login attempt limits, counted per client address and per email. */
        attempts: z
          .object({
            signupsPerIpPerHour: integer.default(5),
            loginsPerIpPer15Min: integer.default(30),
            failedLoginsPerEmailPer15Min: integer.default(10),
          })
          .strict()
          .default({}),
      })
      .strict()
      .optional(),
    billing: z
      .object({
        /** Added to provider prices for accounts: 0.1 charges 110% of list price. */
        markup: z.number().finite().min(0).max(10).default(0.1),
        /**
         * Output tokens held from the balance when a request sets no
         * max_tokens. The final charge uses actual usage either way.
         */
        defaultOutputTokens: integer.default(8192),
      })
      .strict()
      .default({}),
    limits: z
      .object({
        maxGlobalInFlight: integer.default(500),
        maxEventLoopLagMs: positive.default(100),
      })
      .strict()
      .default({}),
    rateLimit: z
      .object({
        store: z.enum(['memory', 'redis']).default('memory'),
        failMode: z.enum(['open', 'closed']).default('open'),
        // Output budget reserved when a request sets neither max_tokens nor max_completion_tokens.
        defaultMaxTokens: integer.default(512),
      })
      .strict()
      .default({}),
    cache: z
      .object({
        enabled: z.boolean().default(true),
        store: z.enum(['memory', 'redis']).default('memory'),
        ttlSeconds: integer.default(600),
        maxEntries: integer.default(5000),
        maxEntryBytes: integer.default(262144),
        // Total LRU budget across all entries, measured as serialized entry bytes.
        maxTotalBytes: integer.default(67108864),
        requireDeterministic: z.boolean().default(true),
        replayStreaming: z.boolean().default(true),
      })
      .strict()
      .default({}),
    coalescer: z
      .object({
        // Share one upstream call between identical in-flight non-streaming requests.
        enabled: z.boolean().default(true),
      })
      .strict()
      .default({}),
    selector: z
      .object({
        defaultPriority: prioritySchema.default('balanced'),
        minQuality: fraction.default(0.5),
        /**
         * auto's first choice whenever it is permitted, compatible and has a
         * healthy worker; the rest of the ranking stays behind it as fallbacks.
         */
        preferredModel: id.optional(),
        weights: z
          .object({
            low_latency: weights.default({
              quality: 0.15,
              latency: 0.75,
              cost: 0.1,
            }),
            balanced: weights.default({
              quality: 0.4,
              latency: 0.4,
              cost: 0.2,
            }),
            high_quality: weights.default({
              quality: 0.75,
              latency: 0.15,
              cost: 0.1,
            }),
          })
          .strict()
          .default({}),
      })
      .strict()
      .default({}),
    models: z.array(modelSpecSchema).nonempty(),
    workers: z.array(workerConfigSchema).nonempty(),
    health: z
      .object({
        probeIntervalMs: integer.default(5000),
        probeTimeoutMs: integer.default(1000),
        degradedLatencyMs: integer.default(1000),
        ewmaAlpha: positive.max(1).default(0.2),
        unhealthyAfterFailures: integer.default(3),
        recoverAfterSuccesses: integer.default(2),
        degradedErrorRate: fraction.default(0.2),
      })
      .strict()
      .default({}),
    routing: z
      .object({
        strategy: routingNameSchema.default('least_in_flight'),
        maxQueue: nonnegative.int().default(200),
        queueTimeoutMs: integer.default(2000),
        adaptive: z
          .object({
            wLoad: fraction.default(0.5),
            wLat: fraction.default(0.3),
            wErr: fraction.default(0.2),
            errScale: positive.default(5),
            degradedPenalty: nonnegative.default(0.5),
            minSamples: integer.default(20),
            rampUpMs: integer.default(10000),
            sample: z.enum(['all', 'p2c']).default('all'),
          })
          .strict()
          .default({}),
      })
      .strict()
      .default({}),
    resilience: z
      .object({
        maxAttempts: integer.default(2),
        connectTimeoutMs: integer.default(2000),
        firstByteTimeoutMs: integer.default(30000),
        streamIdleTimeoutMs: integer.default(15000),
        /**
         * An upstream 429 pauses that model on that worker only, for the
         * provider's retry delay or the default, capped at the maximum.
         */
        upstreamRateLimit: z
          .object({
            defaultCooldownMs: integer.default(15000),
            maxCooldownMs: integer.default(900000),
          })
          .strict()
          .default({}),
        retryBudget: z
          .object({
            ratio: fraction.default(0.1),
            minRetries: nonnegative.int().default(1),
            windowMs: integer.default(10000),
          })
          .strict()
          .default({}),
        breaker: z
          .object({
            consecutiveFailures: integer.default(5),
            errorRate: fraction.default(0.5),
            minRequests: integer.default(20),
            windowMs: integer.default(30000),
            openMs: integer.default(10000),
            maxOpenMs: integer.default(60000),
            halfOpenMax: integer.default(2),
          })
          .strict()
          .default({}),
      })
      .strict()
      .default({}),
    streaming: z
      .object({
        clientStallMs: integer.default(30000),
        heartbeatMs: integer.default(15000),
      })
      .strict()
      .default({}),
    observability: z
      .object({
        decisionBuffer: integer.default(1000),
        otlpEndpoint: httpUrl.optional(),
      })
      .strict()
      .default({}),
    logging: z
      .object({
        level: z
          .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
          .default('info'),
        logBodies: z.boolean().default(false),
      })
      .strict()
      .default({}),
  })
  .strict()
  .superRefine((config, ctx) => {
    const issue = (path: (string | number)[], message: string) =>
      ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
    const names = new Set<string>();
    config.models.forEach((model, i) => {
      [model.id, ...model.aliases].forEach((name, j) => {
        const path =
          j === 0 ? ['models', i, 'id'] : ['models', i, 'aliases', j - 1];
        if (names.has(name)) issue(path, 'Duplicate model ID or alias');
        names.add(name);
      });
    });
    const canonical = new Set(config.models.map((model) => model.id));
    for (const section of ['workers', 'auth'] as const) {
      const entries = section === 'workers' ? config.workers : config.auth.keys;
      const seen = new Set<string>();
      entries.forEach((entry, i) => {
        if (seen.has(entry.id))
          issue(
            section === 'workers'
              ? ['workers', i, 'id']
              : ['auth', 'keys', i, 'id'],
            'Duplicate ID',
          );
        seen.add(entry.id);
      });
    }
    config.workers.forEach((worker, i) => {
      // Hosted providers: a key on every request, so it must exist and stay encrypted.
      if (!HOSTED_BACKENDS.has(worker.backend)) return;
      if (!worker.apiKeyEnv)
        issue(
          ['workers', i, 'apiKeyEnv'],
          `Required for the ${worker.backend} backend`,
        );
      // The API key travels on every request: plain HTTP only to loopback (tests, local proxies).
      const url = new URL(worker.baseUrl);
      if (
        url.protocol !== 'https:' &&
        !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      )
        issue(
          ['workers', i, 'baseUrl'],
          `The ${worker.backend} backend requires HTTPS`,
        );
    });
    if (
      config.selector.preferredModel !== undefined &&
      !canonical.has(config.selector.preferredModel)
    )
      issue(['selector', 'preferredModel'], 'Unknown canonical model ID');
    config.workers.forEach((worker, i) =>
      Object.keys(worker.models).forEach((model) => {
        if (!canonical.has(model))
          issue(['workers', i, 'models', model], 'Unknown canonical model ID');
      }),
    );
    config.auth.keys.forEach((key, i) =>
      key.allowedModels.forEach((model, j) => {
        if (model !== '*' && !names.has(model))
          issue(
            ['auth', 'keys', i, 'allowedModels', j],
            'Unknown model or alias',
          );
      }),
    );
    if (config.accounts && !config.database)
      issue(['accounts'], 'Accounts need the database section');
    if (config.server.port === config.server.adminPort)
      issue(['server', 'adminPort'], 'Must differ from public port');
    if (config.resilience.breaker.maxOpenMs < config.resilience.breaker.openMs)
      issue(['resilience', 'breaker', 'maxOpenMs'], 'Must be at least openMs');
    if (config.cache.maxTotalBytes < config.cache.maxEntryBytes)
      issue(['cache', 'maxTotalBytes'], 'Must be at least maxEntryBytes');
  });
export type ModelSpec = z.infer<typeof modelSpecSchema>;
export type WorkerConfig = z.infer<typeof workerConfigSchema>;
export type GatewayConfig = z.infer<typeof gatewayConfigSchema>;

export function validateConfig(input: unknown): GatewayConfig {
  const result = gatewayConfigSchema.safeParse(input);
  if (!result.success)
    throw new Error(
      'Invalid gateway configuration: ' +
        result.error.issues
          .map(
            (issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`,
          )
          .join('; '),
    );
  return result.data;
}
