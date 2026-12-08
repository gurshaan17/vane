/** Shapes of the public account API (/account/*), shared by gateway and UI. */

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
