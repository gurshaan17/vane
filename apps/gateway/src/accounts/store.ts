/**
 * Persistence for accounts. MongoAccountStore is the real implementation;
 * MemoryAccountStore backs tests and must behave the same way.
 */

export type UserStatus = 'active' | 'disabled';

export interface UserRecord {
  id: string;
  /** Lowercased and trimmed. */
  email: string;
  passwordHash: string;
  status: UserStatus;
  createdAt: Date;
  /** Spendable credit in micro-dollars, after open holds. */
  balance: number;
}

export type LedgerReason = 'signup_grant' | 'request' | 'admin_grant';

/** One change to a balance. Charges are negative. */
export interface LedgerEntry {
  id: string;
  userId: string;
  /** Micro-dollars. */
  delta: number;
  reason: LedgerReason;
  at: Date;
  /** The balance right after this change, when known. */
  balanceAfter?: number;
  requestId?: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  note?: string;
}

export type NewLedgerEntry = Omit<LedgerEntry, 'id' | 'userId'>;

export interface SessionRecord {
  userId: string;
  expiresAt: Date;
}

export interface ApiKeyRecord {
  id: string;
  userId: string;
  name: string;
  /** The first characters of the key, shown so users can tell keys apart. */
  prefix: string;
  /** SHA-256 of the full key; the key itself is never stored. */
  hash: string;
  createdAt: Date;
  lastUsedAt?: Date;
}

export class KeyLimitError extends Error {
  constructor() {
    super('Too many active API keys');
  }
}

export class EmailTakenError extends Error {
  constructor() {
    super('Email already registered');
  }
}

export interface AccountStore {
  /**
   * Throws EmailTakenError when the email is already registered. A positive
   * grant becomes the starting balance and its first ledger entry.
   */
  createUser(user: {
    email: string;
    passwordHash: string;
    createdAt: Date;
    grant: number;
  }): Promise<UserRecord>;
  findUserByEmail(email: string): Promise<UserRecord | undefined>;
  findUserById(id: string): Promise<UserRecord | undefined>;

  createSession(session: {
    tokenHash: string;
    userId: string;
    createdAt: Date;
    expiresAt: Date;
  }): Promise<void>;
  /** Expired sessions are never returned, even before the database removes them. */
  findSession(tokenHash: string): Promise<SessionRecord | undefined>;
  deleteSession(tokenHash: string): Promise<void>;

  /** Throws KeyLimitError when the user already has `maxActive` active keys. */
  createApiKey(
    key: Omit<ApiKeyRecord, 'id' | 'lastUsedAt'>,
    maxActive: number,
  ): Promise<ApiKeyRecord>;
  /** Active keys only, newest first. */
  listApiKeys(userId: string): Promise<ApiKeyRecord[]>;
  /** An active key by hash; revoked keys are never returned. */
  findApiKeyByHash(hash: string): Promise<ApiKeyRecord | undefined>;
  /** Undefined when the user has no such active key. */
  renameApiKey(
    userId: string,
    id: string,
    name: string,
  ): Promise<ApiKeyRecord | undefined>;
  /** Returns the revoked key, or undefined when the user has no such active key. */
  revokeApiKey(
    userId: string,
    id: string,
    at: Date,
  ): Promise<ApiKeyRecord | undefined>;
  touchApiKey(id: string, at: Date): Promise<void>;

  /** Newest first; `before` is the id of the last entry already seen. */
  listLedger(
    userId: string,
    options: { limit: number; before?: string },
  ): Promise<LedgerEntry[]>;
}
