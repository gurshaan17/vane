/** A conversation in the playground, kept only in this browser. */
export interface Conversation {
  id: string;
  title: string;
  model: string;
  messages: ChatMessage[];
  updatedAt: number;
}

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  /** Assistant replies only. */
  meta?: ReplyMeta;
}

export interface ReplyMeta {
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  /** What the reply cost, in micro-dollars; 0 for a cached reply. */
  costMicros?: number;
  cached?: boolean;
  stopped?: boolean;
  error?: string;
}

const LIMIT = 50;
const storageKey = (userId: string) => `vane-chat:${userId}`;

/** Conversations for one user, newest first; empty if storage is unusable. */
export function loadConversations(userId: string): Conversation[] {
  try {
    const raw = localStorage.getItem(storageKey(userId));
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? (parsed as Conversation[]).filter(
          (c) => c && typeof c.id === 'string' && Array.isArray(c.messages),
        )
      : [];
  } catch {
    return [];
  }
}

/** Save the newest conversations, dropping the oldest past the limit. */
export function saveConversations(userId: string, list: Conversation[]) {
  const kept = [...list]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, LIMIT);
  try {
    localStorage.setItem(storageKey(userId), JSON.stringify(kept));
  } catch {
    // Full or disabled storage: history lasts for this page only.
  }
  return kept;
}

/** A short title from the first message. */
export function titleFrom(text: string) {
  const line = text.trim().split('\n')[0] ?? '';
  return line.length > 48 ? `${line.slice(0, 47)}…` : line || 'New chat';
}
