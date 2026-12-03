import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';

/** Bump when the key material or entry representation changes; old entries then miss. */
export const CACHE_SCHEMA_VERSION = 1;

/**
 * Canonical JSON: object keys sorted recursively, `undefined` object members dropped.
 * Throws for values JSON cannot represent losslessly, so callers bypass reuse instead.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string')
    return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Non-finite number');
    return JSON.stringify(value);
  }
  if (Array.isArray(value))
    return `[${value.map((item) => canonicalJson(item ?? null)).join(',')}]`;
  if (typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null)
      throw new TypeError('Unsupported object');
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`;
  }
  throw new TypeError(`Unsupported value of type ${typeof value}`);
}

export function sha256(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

/** Body fields with no effect on generated output. Everything else is key material. */
const TRANSPORT_FIELDS = new Set(['gateway', 'stream', 'stream_options']);

export type ReuseBypassReason =
  | 'requested'
  | 'routing_override'
  | 'tools'
  | 'multiple_choices'
  | 'nondeterministic'
  | 'unrepresentable';

export interface ReuseInput {
  endpoint: 'chat' | 'completion' | 'embedding';
  /** Namespace: the API key ID, so entries are never shared across keys. */
  keyId: string;
  priority: string;
  task?: string;
  body: Record<string, unknown>;
  bypass: boolean;
  routingOverride: boolean;
  requireDeterministic: boolean;
  /** Changes whenever the model catalogue changes, so old entries cannot be served. */
  revision: string;
}

const nonEmpty = (value: unknown) => Array.isArray(value) && value.length > 0;

function usesTools(body: Record<string, unknown>) {
  if (nonEmpty(body.tools) || nonEmpty(body.functions)) return true;
  // Conversations carrying tool calls or results are treated as tool use too.
  return (Array.isArray(body.messages) ? body.messages : []).some(
    (message: { role?: unknown; tool_calls?: unknown } | null) =>
      message?.role === 'tool' ||
      message?.role === 'function' ||
      nonEmpty(message?.tool_calls),
  );
}

/**
 * Decide reuse eligibility and derive the exact-match key. The same key drives the
 * cache and (with the resolved model) the coalescer.
 */
export function reuseKey(
  input: ReuseInput,
): { key: string } | { bypass: ReuseBypassReason } {
  const { body } = input;
  if (input.bypass) return { bypass: 'requested' };
  // Routing experiments must observe real upstream work for every request.
  if (input.routingOverride) return { bypass: 'routing_override' };
  if (usesTools(body)) return { bypass: 'tools' };
  if (body.n !== undefined && body.n !== null && body.n !== 1)
    return { bypass: 'multiple_choices' };
  if (
    input.requireDeterministic &&
    body.temperature !== 0 &&
    !Number.isSafeInteger(body.seed)
  )
    return { bypass: 'nondeterministic' };
  const payload = Object.fromEntries(
    Object.entries(body).filter(([name]) => !TRANSPORT_FIELDS.has(name)),
  );
  try {
    return {
      key: sha256(
        canonicalJson({
          v: CACHE_SCHEMA_VERSION,
          endpoint: input.endpoint,
          namespace: input.keyId,
          revision: input.revision,
          priority: input.priority,
          task: input.task ?? null,
          payload,
        }),
      ),
    };
  } catch {
    return { bypass: 'unrepresentable' };
  }
}

export interface CacheEntry {
  version: typeof CACHE_SCHEMA_VERSION;
  /** Canonical model that produced the response. */
  model: string;
  /** The complete `chat.completion` body, returned verbatim on a JSON hit. */
  body: Record<string, unknown>;
  usage?: Record<string, unknown>;
  finishReasons: string[];
  /** Serialized size, counted against the entry and total byte limits. */
  bytes: number;
}

/** Only these finish reasons mark a complete, reusable answer. */
const COMPLETE = new Set(['stop', 'length']);

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** Build an entry from an upstream JSON completion, or undefined if it is not storable. */
export function entryFromCompletion(
  body: unknown,
  model: string,
): CacheEntry | undefined {
  if (!record(body) || !Array.isArray(body.choices) || !body.choices.length)
    return;
  const finishReasons: string[] = [];
  for (const choice of body.choices) {
    if (!record(choice) || !record(choice.message)) return;
    if (typeof choice.finish_reason !== 'string') return;
    if (!COMPLETE.has(choice.finish_reason)) return;
    finishReasons.push(choice.finish_reason);
  }
  if (body.usage !== undefined && !record(body.usage)) return;
  return {
    version: CACHE_SCHEMA_VERSION,
    model,
    body,
    ...(record(body.usage) && { usage: body.usage }),
    finishReasons,
    bytes: Buffer.byteLength(JSON.stringify(body)),
  };
}

/** A field that carries no information: absent, null or an empty list. */
const empty = (value: unknown) =>
  value === undefined ||
  value === null ||
  (Array.isArray(value) && value.length === 0);

/**
 * Streaming replay supports exactly one assistant text choice. Anything richer
 * (tool calls, logprobs, audio, refusals) bypasses replay rather than being
 * reconstructed lossily.
 */
function replayableText(body: Record<string, unknown>) {
  if (!Array.isArray(body.choices) || body.choices.length !== 1) return;
  const choice = body.choices[0] as Record<string, unknown>;
  if ((choice.index ?? 0) !== 0) return;
  for (const [name, value] of Object.entries(choice))
    if (!['index', 'message', 'finish_reason'].includes(name) && !empty(value))
      return;
  const message = choice.message as Record<string, unknown>;
  if (message.role !== 'assistant' || typeof message.content !== 'string')
    return;
  for (const [name, value] of Object.entries(message))
    if (name !== 'role' && name !== 'content' && !empty(value)) return;
  return {
    content: message.content,
    finishReason: choice.finish_reason as string,
  };
}

/**
 * Synthesize the SSE events for a cached completion, ending with `[DONE]`.
 * Returns undefined when the entry cannot be replayed losslessly for this client.
 */
export function replayEvents(entry: CacheEntry, includeUsage: boolean) {
  const text = replayableText(entry.body);
  if (!text || (includeUsage && !entry.usage)) return;
  const { body } = entry;
  const base = {
    id: body.id,
    object: 'chat.completion.chunk',
    created: body.created,
    model: body.model,
    ...(body.system_fingerprint !== undefined && {
      system_fingerprint: body.system_fingerprint,
    }),
  };
  const event = (choices: unknown[], extra: Record<string, unknown> = {}) =>
    `data: ${JSON.stringify({ ...base, choices, ...extra })}\n\n`;
  const events = [
    event([
      {
        index: 0,
        delta: { role: 'assistant', content: '' },
        logprobs: null,
        finish_reason: null,
      },
    ]),
  ];
  if (text.content)
    events.push(
      event([
        {
          index: 0,
          delta: { content: text.content },
          logprobs: null,
          finish_reason: null,
        },
      ]),
    );
  events.push(
    event([
      { index: 0, delta: {}, logprobs: null, finish_reason: text.finishReason },
    ]),
  );
  if (includeUsage) events.push(event([], { usage: entry.usage }));
  events.push('data: [DONE]\n\n');
  return events;
}

/**
 * Accumulates the data payloads of a forwarded stream so a clean finish can be
 * stored. Any unsupported chunk, or exceeding the byte budget, abandons capture.
 */
export class StreamCapture {
  private events: string[] = [];
  private bytes = 0;
  abandoned = false;

  constructor(private readonly maxBytes: number) {}

  push(data: string) {
    if (this.abandoned || data.trim() === '[DONE]') return;
    this.bytes += Buffer.byteLength(data);
    if (this.bytes > this.maxBytes) {
      this.abandoned = true;
      this.events = [];
    } else this.events.push(data);
  }

  /** Rebuild the completion. Call only after the stream finished with `[DONE]`. */
  toEntry(model: string): CacheEntry | undefined {
    if (this.abandoned) return;
    let first: Record<string, unknown> | undefined;
    let content = '';
    let finishReason: string | undefined;
    let usage: Record<string, unknown> | undefined;
    for (const data of this.events) {
      let chunk: unknown;
      try {
        chunk = JSON.parse(data);
      } catch {
        return;
      }
      if (!record(chunk) || !Array.isArray(chunk.choices)) return;
      first ??= chunk;
      if (chunk.usage !== undefined && chunk.usage !== null) {
        if (!record(chunk.usage)) return;
        usage = chunk.usage;
      }
      if (chunk.choices.length > 1) return;
      const choice = chunk.choices[0];
      if (choice === undefined) continue;
      if (!record(choice) || (choice.index ?? 0) !== 0 || finishReason) return;
      for (const [name, value] of Object.entries(choice))
        if (
          !['index', 'delta', 'finish_reason'].includes(name) &&
          !empty(value)
        )
          return;
      const delta = choice.delta;
      if (delta !== undefined && delta !== null) {
        if (!record(delta)) return;
        for (const [name, value] of Object.entries(delta)) {
          if (name === 'role') {
            if (value !== 'assistant') return;
          } else if (name === 'content') {
            if (value !== null && typeof value !== 'string') return;
            content += value ?? '';
          } else if (!empty(value)) return;
        }
      }
      if (choice.finish_reason !== null && choice.finish_reason !== undefined) {
        if (typeof choice.finish_reason !== 'string') return;
        finishReason = choice.finish_reason;
      }
    }
    if (!first || !finishReason) return;
    return entryFromCompletion(
      {
        id: first.id,
        object: 'chat.completion',
        created: first.created,
        model: first.model,
        ...(first.system_fingerprint !== undefined && {
          system_fingerprint: first.system_fingerprint,
        }),
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content },
            logprobs: null,
            finish_reason: finishReason,
          },
        ],
        ...(usage && { usage }),
      },
      model,
    );
  }
}

/** Synchronous store interface; a Redis store would need an asynchronous variant. */
export interface CacheStore {
  get(key: string): CacheEntry | undefined;
  /** Returns false when the entry exceeds the per-entry byte limit. */
  set(key: string, entry: CacheEntry): boolean;
  delete(key: string): void;
  clear(): void;
  readonly size: number;
  readonly bytes: number;
}

export interface MemoryCacheOptions {
  maxEntries: number;
  maxEntryBytes: number;
  maxTotalBytes: number;
  ttlMs: number;
}

/** LRU bounded by entry count and total bytes, with a fixed TTL on a monotonic clock. */
export class MemoryCacheStore implements CacheStore {
  private entries = new Map<string, { entry: CacheEntry; expiresAt: number }>();
  private total = 0;

  constructor(
    private readonly options: MemoryCacheOptions,
    private readonly now: () => number = () => performance.now(),
  ) {}

  get size() {
    return this.entries.size;
  }

  get bytes() {
    return this.total;
  }

  get(key: string) {
    const slot = this.entries.get(key);
    if (!slot) return;
    if (this.now() >= slot.expiresAt) {
      this.delete(key);
      return;
    }
    // Re-insert to mark as most recently used.
    this.entries.delete(key);
    this.entries.set(key, slot);
    return slot.entry;
  }

  set(key: string, entry: CacheEntry) {
    const { bytes } = entry;
    if (bytes > this.options.maxEntryBytes) return false;
    this.delete(key);
    this.entries.set(key, {
      entry,
      expiresAt: this.now() + this.options.ttlMs,
    });
    this.total += bytes;
    for (const [oldest] of this.entries) {
      if (
        this.entries.size <= this.options.maxEntries &&
        this.total <= this.options.maxTotalBytes
      )
        break;
      this.delete(oldest);
    }
    return true;
  }

  delete(key: string) {
    const slot = this.entries.get(key);
    if (!slot) return;
    this.entries.delete(key);
    this.total -= slot.entry.bytes;
  }

  clear() {
    this.entries.clear();
    this.total = 0;
  }
}
