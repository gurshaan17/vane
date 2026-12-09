import type {
  ChatReplyMeta,
  ChatSummary,
  SavedChatMessage,
} from '@gateway/shared';

export type ChatMessage = SavedChatMessage;
export type ReplyMeta = ChatReplyMeta;

/**
 * A conversation in the playground, saved to the account. `messages` is
 * undefined until the conversation is opened and fetched.
 */
export interface Conversation {
  id: string;
  title: string;
  model: string;
  messages?: ChatMessage[];
  /** Milliseconds since the epoch. */
  updatedAt: number;
}

export const fromSummary = (summary: ChatSummary): Conversation => ({
  id: summary.id,
  title: summary.title,
  model: summary.model,
  updatedAt: Date.parse(summary.updatedAt),
});

/** A short title from the first message. */
export function titleFrom(text: string) {
  const line = text.trim().split('\n')[0] ?? '';
  return line.length > 48 ? `${line.slice(0, 47)}…` : line || 'New chat';
}

/** Where earlier versions kept history, in this browser only. */
const legacyKey = (userId: string) => `vane-chat:${userId}`;
const CHAT_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** The server's per-conversation message limit. */
const MAX_MESSAGES = 500;

/** Conversations an earlier version saved in this browser; empty if none or unreadable. */
export function legacyConversations(
  userId: string,
): Array<Conversation & { messages: ChatMessage[] }> {
  try {
    const raw = localStorage.getItem(legacyKey(userId));
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item) => {
      const c = item as Partial<Conversation> | null;
      if (
        !c ||
        typeof c.id !== 'string' ||
        !CHAT_ID.test(c.id) ||
        !Array.isArray(c.messages) ||
        !c.messages.length
      )
        return [];
      const messages = c.messages.slice(-MAX_MESSAGES);
      return [
        {
          id: c.id,
          title:
            typeof c.title === 'string' && c.title.trim()
              ? c.title
              : titleFrom(messages[0]?.content ?? ''),
          model: typeof c.model === 'string' && c.model ? c.model : 'auto',
          updatedAt: typeof c.updatedAt === 'number' ? c.updatedAt : 0,
          messages,
        },
      ];
    });
  } catch {
    return [];
  }
}

/**
 * Upload browser-only history to the account once, oldest first so the
 * newest stays on top, then forget it. Conversations already on the account
 * are left alone. If any upload fails the browser copy is kept for next time.
 */
export async function migrateLegacy(
  userId: string,
  onAccount: ReadonlySet<string>,
  save: (
    conversation: Conversation & { messages: ChatMessage[] },
  ) => Promise<unknown>,
) {
  const pending = legacyConversations(userId)
    .filter((c) => !onAccount.has(c.id))
    .sort((a, b) => a.updatedAt - b.updatedAt);
  let uploaded = 0;
  for (const conversation of pending) {
    try {
      await save(conversation);
      uploaded++;
    } catch {
      return uploaded;
    }
  }
  try {
    localStorage.removeItem(legacyKey(userId));
  } catch {
    // Unusable storage; nothing to forget.
  }
  return uploaded;
}
