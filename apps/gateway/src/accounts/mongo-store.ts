import { MongoServerError, ObjectId, type Db } from 'mongodb';
import { COLLECTIONS } from '../db.js';
import {
  EmailTakenError,
  type AccountStore,
  type UserRecord,
  type UserStatus,
} from './store.js';

interface UserDocument {
  _id: ObjectId;
  email: string;
  passwordHash: string;
  status: UserStatus;
  createdAt: Date;
}
interface SessionDocument {
  tokenHash: string;
  userId: ObjectId;
  createdAt: Date;
  expiresAt: Date;
}

const DUPLICATE_KEY = 11000;

/** Ids from clients or stale caches may be malformed; those match nothing. */
export function objectId(id: string) {
  return ObjectId.isValid(id) && /^[a-f0-9]{24}$/i.test(id)
    ? new ObjectId(id)
    : undefined;
}

const toUser = (document: UserDocument): UserRecord => ({
  id: document._id.toHexString(),
  email: document.email,
  passwordHash: document.passwordHash,
  status: document.status,
  createdAt: document.createdAt,
});

export class MongoAccountStore implements AccountStore {
  private readonly users;
  private readonly sessions;

  constructor(
    db: Db,
    private readonly now: () => number = Date.now,
  ) {
    this.users = db.collection<UserDocument>(COLLECTIONS.users);
    this.sessions = db.collection<SessionDocument>(COLLECTIONS.sessions);
  }

  async createUser(user: {
    email: string;
    passwordHash: string;
    createdAt: Date;
  }) {
    const document: UserDocument = {
      _id: new ObjectId(),
      email: user.email,
      passwordHash: user.passwordHash,
      status: 'active',
      createdAt: user.createdAt,
    };
    try {
      await this.users.insertOne(document);
    } catch (error) {
      if (error instanceof MongoServerError && error.code === DUPLICATE_KEY)
        throw new EmailTakenError();
      throw error;
    }
    return toUser(document);
  }

  async findUserByEmail(email: string) {
    const document = await this.users.findOne({ email });
    return document ? toUser(document) : undefined;
  }

  async findUserById(id: string) {
    const _id = objectId(id);
    if (!_id) return undefined;
    const document = await this.users.findOne({ _id });
    return document ? toUser(document) : undefined;
  }

  async createSession(session: {
    tokenHash: string;
    userId: string;
    createdAt: Date;
    expiresAt: Date;
  }) {
    const userId = objectId(session.userId);
    if (!userId) throw new Error('Invalid user id');
    await this.sessions.insertOne({ ...session, userId });
  }

  async findSession(tokenHash: string) {
    // The TTL monitor runs about once a minute; expired documents may linger until then.
    const document = await this.sessions.findOne({
      tokenHash,
      expiresAt: { $gt: new Date(this.now()) },
    });
    return document
      ? { userId: document.userId.toHexString(), expiresAt: document.expiresAt }
      : undefined;
  }

  async deleteSession(tokenHash: string) {
    await this.sessions.deleteOne({ tokenHash });
  }
}
