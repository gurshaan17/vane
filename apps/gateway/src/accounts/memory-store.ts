import {
  EmailTakenError,
  KeyLimitError,
  type AccountStore,
  type ApiKeyRecord,
  chatSummary,
  type ChatRecord,
  type Hold,
  type LedgerEntry,
  type NewLedgerEntry,
  type UserStatus,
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
  readonly sessions = new Map<string, SessionRecord & { tokenHash: string }>();
  readonly apiKeys = new Map<string, ApiKeyRecord & { revokedAt?: Date }>();
  readonly ledger: LedgerEntry[] = [];
  readonly holds = new Map<string, Hold[]>();
  /** Keyed by `${userId}/${chatId}`; insertion order breaks updatedAt ties. */
  readonly chats = new Map<string, ChatRecord & { order: number }>();
  private sequence = 0;

  /** Increasing ids, so they sort like MongoDB ObjectIds created in order. */
  private nextId() {
    return (++this.sequence).toString(16).padStart(24, '0');
  }

  protected record(userId: string, entry: NewLedgerEntry) {
    const stored = { ...entry, id: this.nextId(), userId };
    this.ledger.push(stored);
    return stored;
  }

  constructor(private readonly now: () => number = Date.now) {}

  async createUser(user: {
    email: string;
    passwordHash: string;
    createdAt: Date;
    grant: number;
  }) {
    for (const existing of this.users.values())
      if (existing.email === user.email) throw new EmailTakenError();
    const record: UserRecord = {
      id: this.nextId(),
      email: user.email,
      passwordHash: user.passwordHash,
      status: 'active',
      createdAt: user.createdAt,
      balance: Math.max(0, user.grant),
    };
    this.users.set(record.id, record);
    if (user.grant > 0)
      this.record(record.id, {
        delta: user.grant,
        reason: 'signup_grant',
        at: user.createdAt,
        balanceAfter: user.grant,
      });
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
      tokenHash: session.tokenHash,
      userId: session.userId,
      expiresAt: session.expiresAt,
    });
  }

  async findSession(tokenHash: string) {
    const session = this.sessions.get(tokenHash);
    if (!session || session.expiresAt.getTime() <= this.now()) return undefined;
    return { userId: session.userId, expiresAt: session.expiresAt };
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
    const record = { ...key, id: this.nextId() };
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

  async listLedger(
    userId: string,
    options: { limit: number; before?: string },
  ) {
    // Like MongoDB: a cursor that is not an id matches nothing.
    if (options.before !== undefined && !/^[a-f0-9]{24}$/.test(options.before))
      return [];
    return this.ledger
      .filter(
        (entry) =>
          entry.userId === userId &&
          (options.before === undefined || entry.id < options.before),
      )
      .reverse()
      .slice(0, options.limit)
      .map((entry) => ({ ...entry }));
  }

  async hold(userId: string, hold: Hold) {
    const user = this.users.get(userId);
    if (!user || user.status !== 'active' || user.balance < hold.amount)
      return false;
    user.balance -= hold.amount;
    this.holds.set(userId, [...(this.holds.get(userId) ?? []), { ...hold }]);
    return true;
  }

  async settle(
    userId: string,
    hold: Hold,
    charge: number,
    entry: Omit<NewLedgerEntry, 'delta' | 'reason' | 'balanceAfter' | 'holdId'>,
  ) {
    const user = this.users.get(userId);
    const holds = this.holds.get(userId) ?? [];
    const index = holds.findIndex((open) => open.id === hold.id);
    if (!user || index < 0) return undefined;
    holds.splice(index, 1);
    user.balance += hold.amount - charge;
    if (charge > 0)
      this.record(userId, {
        ...entry,
        delta: -charge,
        reason: 'request',
        holdId: hold.id,
        balanceAfter: user.balance,
      });
    return user.balance;
  }

  async staleHolds(before: Date, limit: number) {
    const stale: Array<{ userId: string; hold: Hold }> = [];
    for (const [userId, holds] of this.holds)
      for (const hold of holds)
        if (hold.at < before && stale.length < limit)
          stale.push({ userId, hold: { ...hold } });
    return stale;
  }

  async listUsers(options: { limit: number; before?: string; email?: string }) {
    if (options.before !== undefined && !/^[a-f0-9]{24}$/.test(options.before))
      return [];
    const needle = options.email?.toLowerCase();
    return [...this.users.values()]
      .filter(
        (user) =>
          (options.before === undefined || user.id < options.before) &&
          (!needle || user.email.includes(needle)),
      )
      .reverse()
      .slice(0, options.limit)
      .map((user) => ({ ...user }));
  }

  async setUserStatus(userId: string, status: UserStatus) {
    const user = this.users.get(userId);
    if (user) user.status = status;
    return !!user;
  }

  async setPasswordHash(userId: string, passwordHash: string) {
    const user = this.users.get(userId);
    if (user) user.passwordHash = passwordHash;
    return !!user;
  }

  async deleteUserSessions(userId: string) {
    for (const [hash, session] of this.sessions)
      if (session.userId === userId) this.sessions.delete(hash);
  }

  async adjustBalance(
    userId: string,
    delta: number,
    entry: { at: Date; note?: string },
  ) {
    const user = this.users.get(userId);
    if (!user) return undefined;
    user.balance += delta;
    this.record(userId, {
      ...entry,
      delta,
      reason: 'admin_adjustment',
      balanceAfter: user.balance,
    });
    return user.balance;
  }

  async saveChat(chat: Omit<ChatRecord, 'createdAt'>, maxChats: number) {
    const key = `${chat.userId}/${chat.id}`;
    const existing = this.chats.get(key);
    const stored = {
      ...structuredClone(chat),
      createdAt: existing?.createdAt ?? chat.updatedAt,
      order: ++this.sequence,
    };
    this.chats.set(key, stored);
    const owned = this.ownedChats(chat.userId);
    for (const extra of owned.slice(maxChats))
      this.chats.delete(`${chat.userId}/${extra.id}`);
    return this.plainChat(stored);
  }

  async listChats(userId: string, limit: number) {
    return this.ownedChats(userId).slice(0, limit).map(chatSummary);
  }

  async findChat(userId: string, id: string) {
    const chat = this.chats.get(`${userId}/${id}`);
    return chat ? this.plainChat(chat) : undefined;
  }

  async deleteChat(userId: string, id: string) {
    return this.chats.delete(`${userId}/${id}`);
  }

  /** Most recently updated first, like the MongoDB sort. */
  private ownedChats(userId: string) {
    return [...this.chats.values()]
      .filter((chat) => chat.userId === userId)
      .sort(
        (a, b) =>
          b.updatedAt.getTime() - a.updatedAt.getTime() || b.order - a.order,
      );
  }

  private plainChat(chat: ChatRecord): ChatRecord {
    return structuredClone({
      ...chatSummary(chat),
      userId: chat.userId,
      messages: chat.messages,
    });
  }
}
