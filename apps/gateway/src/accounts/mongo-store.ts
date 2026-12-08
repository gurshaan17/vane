import { MongoServerError, ObjectId, type Db } from 'mongodb';
import { COLLECTIONS } from '../db.js';
import {
  EmailTakenError,
  KeyLimitError,
  type AccountStore,
  type ApiKeyRecord,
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

interface ApiKeyDocument {
  _id: ObjectId;
  userId: ObjectId;
  name: string;
  prefix: string;
  hash: string;
  createdAt: Date;
  lastUsedAt?: Date;
  revokedAt?: Date;
}

const DUPLICATE_KEY = 11000;

const toKey = (document: ApiKeyDocument): ApiKeyRecord => ({
  id: document._id.toHexString(),
  userId: document.userId.toHexString(),
  name: document.name,
  prefix: document.prefix,
  hash: document.hash,
  createdAt: document.createdAt,
  ...(document.lastUsedAt && { lastUsedAt: document.lastUsedAt }),
});
const ACTIVE = { revokedAt: { $exists: false } } as const;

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
  private readonly apiKeys;

  constructor(
    db: Db,
    private readonly now: () => number = Date.now,
  ) {
    this.users = db.collection<UserDocument>(COLLECTIONS.users);
    this.sessions = db.collection<SessionDocument>(COLLECTIONS.sessions);
    this.apiKeys = db.collection<ApiKeyDocument>(COLLECTIONS.apiKeys);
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

  async createApiKey(
    key: Omit<ApiKeyRecord, 'id' | 'lastUsedAt'>,
    maxActive: number,
  ) {
    const userId = objectId(key.userId);
    if (!userId) throw new Error('Invalid user id');
    // A soft cap: two simultaneous creations may both pass the count.
    const active = await this.apiKeys.countDocuments({ userId, ...ACTIVE });
    if (active >= maxActive) throw new KeyLimitError();
    const document: ApiKeyDocument = {
      _id: new ObjectId(),
      userId,
      name: key.name,
      prefix: key.prefix,
      hash: key.hash,
      createdAt: key.createdAt,
    };
    await this.apiKeys.insertOne(document);
    return toKey(document);
  }

  async listApiKeys(userId: string) {
    const _id = objectId(userId);
    if (!_id) return [];
    const documents = await this.apiKeys
      .find({ userId: _id, ...ACTIVE })
      .sort({ createdAt: -1 })
      .toArray();
    return documents.map(toKey);
  }

  async findApiKeyByHash(hash: string) {
    const document = await this.apiKeys.findOne({ hash, ...ACTIVE });
    return document ? toKey(document) : undefined;
  }

  async renameApiKey(userId: string, id: string, name: string) {
    const filter = this.owned(userId, id);
    if (!filter) return undefined;
    const document = await this.apiKeys.findOneAndUpdate(
      filter,
      { $set: { name } },
      { returnDocument: 'after' },
    );
    return document ? toKey(document) : undefined;
  }

  async revokeApiKey(userId: string, id: string, at: Date) {
    const filter = this.owned(userId, id);
    if (!filter) return undefined;
    const document = await this.apiKeys.findOneAndUpdate(filter, {
      $set: { revokedAt: at },
    });
    return document ? toKey(document) : undefined;
  }

  async touchApiKey(id: string, at: Date) {
    const _id = objectId(id);
    if (_id)
      await this.apiKeys.updateOne({ _id }, { $set: { lastUsedAt: at } });
  }

  private owned(userId: string, id: string) {
    const _id = objectId(id);
    const owner = objectId(userId);
    return _id && owner ? { _id, userId: owner, ...ACTIVE } : undefined;
  }
}
