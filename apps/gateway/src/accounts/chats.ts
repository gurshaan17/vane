import {
  prioritySchema,
  taskSchema,
  type Chat,
  type SavedChatMessage,
  type ChatReplyMeta,
  type ChatSummary,
  type RoutingExplanation,
} from '@gateway/shared';
import { GatewayError } from '../errors.js';
import type { ChatRecord, ChatSummaryRecord } from './store.js';

/** Conversations kept per account; saving more drops the least recently used. */
export const MAX_CHATS = 100;
/** Bounds that keep one conversation well inside a MongoDB document. */
export const CHAT_LIMITS = {
  bodyBytes: 4 * 1024 * 1024,
  messages: 500,
  contentChars: 200_000,
  titleChars: 120,
  modelChars: 128,
  errorChars: 500,
  signalChars: 40,
  candidates: 3,
};

const CHAT_ID = /^[A-Za-z0-9_-]{1,64}$/;

const invalid = (message: string) =>
  new GatewayError(400, 'invalid_request', message);

export const chatNotFound = () =>
  new GatewayError(404, 'chat_not_found', 'No such conversation');

export function chatId(id: string) {
  if (!CHAT_ID.test(id))
    throw invalid('Conversation ids are 1–64 letters, digits, - or _');
  return id;
}

function text(value: unknown, field: string, max: number, allowEmpty = false) {
  if (typeof value !== 'string') throw invalid(`${field} must be a string`);
  if (!allowEmpty && !value.trim()) throw invalid(`${field} must not be empty`);
  if (value.length > max)
    throw invalid(`${field} must be at most ${max} characters`);
  return value;
}

const count = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;

const TASK_SOURCES = new Set(['hint', 'rule', 'classifier', 'default']);
const fraction = (value: unknown) =>
  typeof value === 'number' && value >= 0 && value <= 1 ? value : undefined;
const amount = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined;

/** A routing explanation as the gateway sent it; undefined when malformed. */
function routing(value: unknown): RoutingExplanation | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return undefined;
  const raw = value as Record<string, unknown>;
  const task = taskSchema.safeParse(raw.task);
  const priority = prioritySchema.safeParse(raw.priority);
  if (
    typeof raw.requested !== 'string' ||
    !task.success ||
    !priority.success ||
    typeof raw.taskSource !== 'string' ||
    !TASK_SOURCES.has(raw.taskSource)
  )
    return undefined;
  const result: RoutingExplanation = {
    requested: raw.requested.slice(0, CHAT_LIMITS.modelChars),
    task: task.data,
    taskSource: raw.taskSource as RoutingExplanation['taskSource'],
    priority: priority.data,
  };
  if (typeof raw.signal === 'string')
    result.signal = raw.signal.slice(0, CHAT_LIMITS.signalChars);
  const weights = raw.weights as Record<string, unknown> | null | undefined;
  if (weights && typeof weights === 'object') {
    const [quality, latency, cost] = [
      fraction(weights.quality),
      fraction(weights.latency),
      fraction(weights.cost),
    ];
    if (quality !== undefined && latency !== undefined && cost !== undefined)
      result.weights = { quality, latency, cost };
  }
  if (Array.isArray(raw.candidates))
    result.candidates = raw.candidates
      .slice(0, CHAT_LIMITS.candidates)
      .flatMap((item) => {
        const c = (item ?? {}) as Record<string, unknown>;
        const score = amount(c.score);
        const quality = fraction(c.quality);
        const latencyMs = amount(c.latencyMs);
        const costPer1k = amount(c.costPer1k);
        if (
          typeof c.model !== 'string' ||
          score === undefined ||
          quality === undefined ||
          latencyMs === undefined
        )
          return [];
        return [
          {
            model: c.model.slice(0, CHAT_LIMITS.modelChars),
            score,
            quality,
            latencyMs,
            ...(costPer1k !== undefined && { costPer1k }),
          },
        ];
      });
  const considered = count(raw.considered);
  if (considered !== undefined) result.considered = considered;
  for (const field of ['placeholderQuality', 'fallback'] as const)
    if (typeof raw[field] === 'boolean') result[field] = raw[field];
  return result;
}

/** Only the fields the web app shows; anything else is dropped, never stored. */
function meta(value: unknown): ChatReplyMeta | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return undefined;
  const raw = value as Record<string, unknown>;
  const result: ChatReplyMeta = {};
  if (typeof raw.model === 'string')
    result.model = raw.model.slice(0, CHAT_LIMITS.modelChars);
  for (const field of ['inputTokens', 'outputTokens', 'costMicros'] as const) {
    const number = count(raw[field]);
    if (number !== undefined) result[field] = number;
  }
  for (const field of ['cached', 'stopped'] as const)
    if (typeof raw[field] === 'boolean') result[field] = raw[field];
  if (typeof raw.error === 'string')
    result.error = raw.error.slice(0, CHAT_LIMITS.errorChars);
  const explanation = routing(raw.routing);
  if (explanation) result.routing = explanation;
  return Object.keys(result).length ? result : undefined;
}

function messages(value: unknown): SavedChatMessage[] {
  if (!Array.isArray(value)) throw invalid('messages must be an array');
  if (value.length > CHAT_LIMITS.messages)
    throw invalid(
      `A conversation holds at most ${CHAT_LIMITS.messages} messages`,
    );
  return value.map((item, i) => {
    if (!item || typeof item !== 'object' || Array.isArray(item))
      throw invalid(`messages[${i}] must be an object`);
    const { role, content } = item as Record<string, unknown>;
    if (role !== 'user' && role !== 'assistant')
      throw invalid(`messages[${i}].role must be user or assistant`);
    const message: SavedChatMessage = {
      role,
      // A reply that failed or was stopped early can be empty.
      content: text(
        content,
        `messages[${i}].content`,
        CHAT_LIMITS.contentChars,
        true,
      ),
    };
    const details =
      role === 'assistant'
        ? meta((item as Record<string, unknown>).meta)
        : undefined;
    return details ? { ...message, meta: details } : message;
  });
}

/** A conversation from a PUT body, validated and trimmed to what is stored. */
export function parseChat(body: Record<string, unknown>) {
  return {
    title: text(body.title, 'title', CHAT_LIMITS.titleChars).trim(),
    model: text(body.model, 'model', CHAT_LIMITS.modelChars).trim(),
    messages: messages(body.messages),
  };
}

export function publicChatSummary(chat: ChatSummaryRecord): ChatSummary {
  return {
    id: chat.id,
    title: chat.title,
    model: chat.model,
    createdAt: chat.createdAt.toISOString(),
    updatedAt: chat.updatedAt.toISOString(),
  };
}

export function publicChat(chat: ChatRecord): Chat {
  return { ...publicChatSummary(chat), messages: chat.messages };
}
