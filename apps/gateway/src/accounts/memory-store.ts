import { randomBytes } from 'node:crypto';
import {
  EmailTakenError,
  KeyLimitError,
  type AccountStore,
  type ApiKeyRecord,
  type SessionRecord,
  type UserRecord,
} from './store.js';

/** A copy without the revocation time, as stores return keys. */
function active(key: ApiKeyRecord & { revokedAt?: Date }): ApiKeyRecord {
  const copy: ApiKeyRecord & { revokedAt?: Date } = { ...key };
  delete copy.revokedAt;
  return copy;
}

/** In-process store with the same semantics as MongoAccountStore, for tests. */
export class MemoryAccountStore implements AccountStore {
  readonly users = new Map<string, UserRecord>();
  readonly sessions = new Map<string, SessionRecord>();
  readonly apiKeys = new Map<string, ApiKeyRecord & { revokedAt?: Date }>();

  constructor(private readonly now: () => number = Date.now) {}

  async createUser(user: {
    email: string;
    passwordHash: string;
    createdAt: Date;
  }) {
    for (const existing of this.users.values())
      if (existing.email === user.email) throw new EmailTakenError();
    const record: UserRecord = {
      id: randomBytes(12).toString('hex'),
      email: user.email,
      passwordHash: user.passwordHash,
      status: 'active',
      createdAt: user.createdAt,
    };
    this.users.set(record.id, record);
    return { ...record };
  }

  async findUserByEmail(email: string) {
    for (const user of this.users.values())
      if (user.email === email) return { ...user };
    return undefined;
  }

  async findUserById(id: string) {
    const user = this.users.get(id);
    return user && { ...user };
  }

  async createSession(session: {
    tokenHash: string;
    userId: string;
    createdAt: Date;
    expiresAt: Date;
  }) {
    this.sessions.set(session.tokenHash, {
      userId: session.userId,
      expiresAt: session.expiresAt,
    });
  }

  async findSession(tokenHash: string) {
    const session = this.sessions.get(tokenHash);
    if (!session || session.expiresAt.getTime() <= this.now()) return undefined;
    return { ...session };
  }

  async deleteSession(tokenHash: string) {
    this.sessions.delete(tokenHash);
  }

  async createApiKey(
    key: Omit<ApiKeyRecord, 'id' | 'lastUsedAt'>,
    maxActive: number,
  ) {
    const active = (await this.listApiKeys(key.userId)).length;
    if (active >= maxActive) throw new KeyLimitError();
    for (const existing of this.apiKeys.values())
      if (existing.hash === key.hash) throw new Error('Duplicate key hash');
    const record = { ...key, id: randomBytes(12).toString('hex') };
    this.apiKeys.set(record.id, record);
    return { ...record };
  }

  async listApiKeys(userId: string) {
    return [...this.apiKeys.values()]
      .filter((key) => key.userId === userId && !key.revokedAt)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map(active);
  }

  async findApiKeyByHash(hash: string) {
    for (const key of this.apiKeys.values())
      if (key.hash === hash && !key.revokedAt) return active(key);
    return undefined;
  }

  async renameApiKey(userId: string, id: string, name: string) {
    const key = this.apiKeys.get(id);
    if (!key || key.userId !== userId || key.revokedAt) return undefined;
    key.name = name;
    return active(key);
  }

  async revokeApiKey(userId: string, id: string, at: Date) {
    const key = this.apiKeys.get(id);
    if (!key || key.userId !== userId || key.revokedAt) return undefined;
    key.revokedAt = at;
    return active(key);
  }

  async touchApiKey(id: string, at: Date) {
    const key = this.apiKeys.get(id);
    if (key) key.lastUsedAt = at;
  }
}
