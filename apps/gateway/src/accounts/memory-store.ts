import { randomBytes } from 'node:crypto';
import {
  EmailTakenError,
  type AccountStore,
  type SessionRecord,
  type UserRecord,
} from './store.js';

/** In-process store with the same semantics as MongoAccountStore, for tests. */
export class MemoryAccountStore implements AccountStore {
  readonly users = new Map<string, UserRecord>();
  readonly sessions = new Map<string, SessionRecord>();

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
}
