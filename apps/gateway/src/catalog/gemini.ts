import { z } from 'zod';
import {
  modelSpecSchema,
  validateConfig,
  type ModelSpec,
  type WorkerConfig,
} from '@gateway/shared';

/**
 * Builds the Gemini model catalog: every stable chat model Google lists that
 * the configured key can actually call, as gateway model specs named
 * `gemini/<google name>` plus one worker that serves them all.
 */

export const GEMINI_API_BASE =
  'https://generativelanguage.googleapis.com/v1beta';
export const MODEL_PREFIX = 'gemini/';
export const WORKER_ID = 'gemini';
export const API_KEY_ENV = 'GEMINI_API_KEY';

export interface NativeModel {
  name: string;
  displayName?: string;
  description?: string;
  inputTokenLimit?: number;
  outputTokenLimit?: number;
  supportedGenerationMethods?: string[];
}
const nativePage = z.object({
  models: z
    .array(
      z
        .object({
          name: z.string().startsWith('models/'),
          displayName: z.string().optional(),
          description: z.string().optional(),
          inputTokenLimit: z.number().int().positive().optional(),
          outputTokenLimit: z.number().int().positive().optional(),
          supportedGenerationMethods: z.array(z.string()).optional(),
        })
        .passthrough(),
    )
    .default([]),
  nextPageToken: z.string().optional(),
});

/** Hand-maintained settings the generated catalog merges in. */
export const overridesSchema = z
  .object({
    /** Google model names to leave out; `*` matches any run of characters. */
    exclude: z.array(z.string().min(1)).default([]),
    /** Preview models to keep anyway, by exact Google name; they can change or vanish at short notice. */
    include: z.array(z.string().min(1)).default([]),
    /** Per-model fields, keyed by Google model name, replacing generated values. */
    models: z
      .record(z.string(), modelSpecSchema.omit({ id: true }).partial().strict())
      .default({}),
    worker: z
      .object({
        maxConcurrency: z.number().int().positive().optional(),
        health: z
          .object({
            probeIntervalMs: z.number().int().positive().optional(),
            probeTimeoutMs: z.number().int().positive().optional(),
            degradedLatencyMs: z.number().int().positive().optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .default({}),
  })
  .strict();
export type Overrides = z.infer<typeof overridesSchema>;

export type Skip = { name: string; reason: string };

/** Preview, experimental and moving `-latest` aliases can change or vanish without notice. */
const UNSTABLE = /preview|experimental|(?:^|[-_ ])exp(?:[-_ ]|\d|$)|latest/i;
/** Families that do not answer text chat: speech, images, music, video, embeddings, agents. */
const NOT_CHAT =
  /tts|image|imagen|nano-banana|lyria|veo|embedding|aqa|transcribe|robotics|computer-use|antigravity|deep-research|native-audio|-live|customtools/i;

const glob = (pattern: string) =>
  new RegExp(
    `^${pattern
      .split('*')
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*')}$`,
  );

const shortName = (model: NativeModel) => model.name.slice('models/'.length);

/** Pages through Google's native model list, which carries token limits and methods. */
export async function listNativeModels(
  apiKey: string,
  apiBase = GEMINI_API_BASE,
  fetcher: typeof fetch = fetch,
): Promise<NativeModel[]> {
  const models: NativeModel[] = [];
  let pageToken: string | undefined;
  do {
    const url = new URL(`${apiBase}/models`);
    url.searchParams.set('pageSize', '1000');
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    // The key goes in a header, never the URL, so it cannot end up in logs.
    const response = await fetcher(url, {
      headers: { 'x-goog-api-key': apiKey },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok)
      throw new Error(
        `Listing Gemini models failed with HTTP ${response.status}` +
          (response.status === 400 || response.status === 403
            ? ' (check GEMINI_API_KEY)'
            : ''),
      );
    const page = nativePage.parse(await response.json());
    models.push(...page.models);
    pageToken = page.nextPageToken || undefined;
  } while (pageToken);
  return models;
}

/** Splits the listing into chat candidates and models skipped with a reason. */
export function selectCandidates(
  models: NativeModel[],
  exclude: string[],
  include: readonly string[] = [],
) {
  const patterns = exclude.map((pattern) => [pattern, glob(pattern)] as const);
  const candidates: NativeModel[] = [];
  const skipped: Skip[] = [];
  for (const model of models) {
    const name = shortName(model);
    const label = `${name} ${model.displayName ?? ''} ${model.description ?? ''}`;
    const excluded = patterns.find(([, pattern]) => pattern.test(name));
    const reason = !model.supportedGenerationMethods?.includes(
      'generateContent',
    )
      ? 'does not generate content'
      : NOT_CHAT.test(name)
        ? 'not a chat model'
        : UNSTABLE.test(label) && !include.includes(name)
          ? 'preview, experimental or moving alias'
          : excluded
            ? `excluded by ${excluded[0]}`
            : !model.inputTokenLimit
              ? 'no input token limit listed'
              : undefined;
    if (reason) skipped.push({ name, reason });
    else candidates.push(model);
  }
  return { candidates, skipped };
}

export type Availability =
  | { status: 'available' }
  /** Definitive: the key cannot use this model (retired, no access, not chat). */
  | { status: 'unavailable'; detail: string }
  /** Transient (quota, outage, network): keep what the catalog already had. */
  | { status: 'unknown'; detail: string };

/** One tiny chat call through the same OpenAI-compatible route the gateway uses. */
export async function checkAvailability(
  name: string,
  apiKey: string,
  apiBase = GEMINI_API_BASE,
  fetcher: typeof fetch = fetch,
): Promise<Availability> {
  let response: Response;
  try {
    response = await fetcher(`${apiBase}/openai/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: name,
        messages: [{ role: 'user', content: 'Reply with OK.' }],
        max_tokens: 16,
      }),
      signal: AbortSignal.timeout(60_000),
    });
  } catch (error) {
    return {
      status: 'unknown',
      detail: error instanceof Error ? error.message : 'request failed',
    };
  }
  const text = await response.text().catch(() => '');
  if (response.ok) return { status: 'available' };
  const message =
    /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(text)?.[1] ??
    `HTTP ${response.status}`;
  const detail = `HTTP ${response.status}: ${message.slice(0, 160)}`;
  return [400, 403, 404].includes(response.status)
    ? { status: 'unavailable', detail }
    : { status: 'unknown', detail };
}

export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await task(items[index]);
      }
    }),
  );
  return results;
}

const GEMINI_CAPABILITIES: ModelSpec['capabilities'] = [
  'chat',
  'streaming',
  'vision',
  'tools',
  'json_mode',
];
// Gemma is served through the same API but tool calling and JSON mode are not verified.
const GEMMA_CAPABILITIES: ModelSpec['capabilities'] = ['chat', 'streaming'];

export function modelSpec(model: NativeModel, overrides: Overrides): ModelSpec {
  const name = shortName(model);
  return {
    id: `${MODEL_PREFIX}${name}`,
    aliases: [],
    capabilities: name.startsWith('gemma')
      ? GEMMA_CAPABILITIES
      : GEMINI_CAPABILITIES,
    contextWindow: model.inputTokenLimit!,
    // Neutral defaults until real evaluations or prices land in the overrides file.
    qualitySource: 'placeholder',
    quality: { chat: 0.5 },
    baseline: { ttftMs: 1000, tokensPerSec: 100 },
    ...overrides.models[name],
  };
}

export interface Catalog {
  models: ModelSpec[];
  workers: WorkerConfig[];
}

export function buildCatalog(
  specs: ModelSpec[],
  overrides: Overrides,
): Catalog {
  const models = [...specs].sort((a, b) => a.id.localeCompare(b.id));
  const worker = {
    id: WORKER_ID,
    backend: 'gemini' as const,
    baseUrl: `${GEMINI_API_BASE}/openai`,
    apiKeyEnv: API_KEY_ENV,
    maxConcurrency: overrides.worker.maxConcurrency ?? 8,
    // Probed once a minute while serving; /models usually takes 0.2–0.9 s
    // but a cold call has taken 4 s, so the timeout leaves room for that.
    health: {
      probeIntervalMs: 60_000,
      probeTimeoutMs: 10_000,
      degradedLatencyMs: 5_000,
      ...overrides.worker.health,
    },
    models: Object.fromEntries(
      models.map((model) => [model.id, model.id.slice(MODEL_PREFIX.length)]),
    ),
  };
  const catalog = { models, workers: [worker] };
  // Fail here, not at gateway reload, if overrides produced an invalid spec.
  validateConfig(catalog);
  return catalog;
}

export interface SyncResult {
  catalog: Catalog;
  added: string[];
  removed: Array<{ id: string; reason: string }>;
  kept: Array<{ id: string; reason: string }>;
  skipped: Skip[];
  unchecked: Array<{ name: string; reason: string }>;
}

/**
 * Lists, filters and verifies models, then builds the catalog. Models that
 * fail definitively are dropped (so retired ones disappear); models whose
 * check failed transiently keep their previous entry if they had one.
 */
export async function syncGemini(options: {
  apiKey: string;
  previous?: Catalog;
  overrides: Overrides;
  apiBase?: string;
  fetcher?: typeof fetch;
  concurrency?: number;
  onProgress?: (name: string, availability: Availability) => void;
}): Promise<SyncResult> {
  const { apiKey, overrides, apiBase, fetcher } = options;
  const listed = await listNativeModels(apiKey, apiBase, fetcher);
  const { candidates, skipped } = selectCandidates(
    listed,
    overrides.exclude,
    overrides.include,
  );
  const checks = await mapLimit(
    candidates,
    options.concurrency ?? 4,
    async (model) => {
      const availability = await checkAvailability(
        shortName(model),
        apiKey,
        apiBase,
        fetcher,
      );
      options.onProgress?.(shortName(model), availability);
      return availability;
    },
  );
  const previous = new Map(
    (options.previous?.models ?? []).map((model) => [model.id, model]),
  );
  const specs: ModelSpec[] = [];
  const kept: SyncResult['kept'] = [];
  const unchecked: SyncResult['unchecked'] = [];
  const reasons = new Map<string, string>();
  candidates.forEach((model, i) => {
    const check = checks[i];
    const spec = modelSpec(model, overrides);
    if (check.status === 'available') specs.push(spec);
    else if (check.status === 'unknown' && previous.has(spec.id)) {
      // Keep the old entry untouched: a quota blip must not remove a model.
      specs.push(previous.get(spec.id)!);
      kept.push({ id: spec.id, reason: check.detail });
    } else {
      reasons.set(spec.id, check.detail);
      if (check.status === 'unknown')
        unchecked.push({ name: shortName(model), reason: check.detail });
    }
  });
  if (!specs.length)
    throw new Error(
      'No Gemini model passed verification; the catalog was not changed',
    );
  const catalog = buildCatalog(specs, overrides);
  const ids = new Set(catalog.models.map((model) => model.id));
  const listedIds = new Map(
    listed.map((model) => [`${MODEL_PREFIX}${shortName(model)}`, model]),
  );
  const skipReasons = new Map(
    skipped.map(({ name, reason }) => [`${MODEL_PREFIX}${name}`, reason]),
  );
  return {
    catalog,
    added: [...ids].filter((id) => !previous.has(id)),
    removed: [...previous.keys()]
      .filter((id) => !ids.has(id))
      .map((id) => ({
        id,
        reason:
          reasons.get(id) ??
          skipReasons.get(id) ??
          (listedIds.has(id) ? 'filtered out' : 'no longer listed by Google'),
      })),
    kept,
    skipped,
    unchecked,
  };
}
