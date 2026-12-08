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
}

export interface SessionRecord {
  userId: string;
  expiresAt: Date;
}

export class EmailTakenError extends Error {
  constructor() {
    super('Email already registered');
  }
}

export interface AccountStore {
  /** Throws EmailTakenError when the email is already registered. */
  createUser(user: {
    email: string;
    passwordHash: string;
    createdAt: Date;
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
}
