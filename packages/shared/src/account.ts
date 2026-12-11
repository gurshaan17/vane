/** Shapes of the public account API (/account/*), shared by gateway and UI. */

import type { RoutingExplanation } from './contracts.js';

export interface AccountUser {
  id: string;
  email: string;
  createdAt: string;
  /** Spendable credit in micro-dollars (1,000,000 = $1). */
  balanceMicros: number;
}

export interface AccountKey {
  id: string;
  name: string;
  /** The key's first characters, to tell keys apart. */
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export type UsageReason = 'signup_grant' | 'request' | 'admin_adjustment';

export interface UsageEntry {
  id: string;
  at: string;
  reason: UsageReason;
  /** Micro-dollars; charges are negative. */
  deltaMicros: number;
  balanceAfterMicros: number | null;
  requestId?: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  note?: string;
}

export interface UsagePage {
  entries: UsageEntry[];
  /** Pass as `before` for the next page; null on the last page. */
  next: string | null;
}

/** One entry of GET /v1/models. Prices are what an account pays, markup included. */
export interface ListedModel {
  id: string;
  object: 'model';
  created: number;
  owned_by: string;
  pricing?: { input_per_1m_usd: number; output_per_1m_usd: number };
}

/** What a playground reply cost and how it ended, as the web app records it. */
export interface ChatReplyMeta {
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  /** Micro-dollars; 0 for a cached reply. */
  costMicros?: number;
  cached?: boolean;
  stopped?: boolean;
  error?: string;
  /** Why the gateway chose the model. */
  routing?: RoutingExplanation;
}

export interface SavedChatMessage {
  role: 'user' | 'assistant';
  content: string;
  /** Assistant replies only. */
  meta?: ChatReplyMeta;
}

/** A saved playground conversation, without its messages (GET /account/chats). */
export interface ChatSummary {
  id: string;
  title: string;
  model: string;
  createdAt: string;
  updatedAt: string;
}

/** One conversation with its messages (GET /account/chats/:id). */
export interface Chat extends ChatSummary {
  messages: SavedChatMessage[];
}
