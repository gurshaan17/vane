import { MongoServerError, ObjectId, type Db } from 'mongodb';
import { COLLECTIONS } from '../db.js';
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
  type UserRecord,
  type UserStatus,
} from './store.js';

interface UserDocument {
  _id: ObjectId;
  email: string;
  passwordHash: string;
  status: UserStatus;
  createdAt: Date;
  /** Micro-dollars, after open holds. */
  balance: number;
  /** Credit set aside for in-flight requests. */
  holds?: Hold[];
}
type LedgerDocument = Omit<LedgerEntry, 'id' | 'userId'> & {
  _id: ObjectId;
  userId: ObjectId;
};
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

interface ChatDocument {
  _id: ObjectId;
  userId: ObjectId;
  /** The web app's id for the conversation, unique per user. */
  chatId: string;
  title: string;
  model: string;
  messages: ChatRecord['messages'];
  createdAt: Date;
  updatedAt: Date;
}

const toChat = (document: ChatDocument): ChatRecord => ({
  id: document.chatId,
  userId: document.userId.toHexString(),
  title: document.title,
  model: document.model,
  messages: document.messages,
  createdAt: document.createdAt,
  updatedAt: document.updatedAt,
});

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
  balance: document.balance ?? 0,
});

const toEntry = ({ _id, userId, ...entry }: LedgerDocument): LedgerEntry => ({
  ...entry,
  id: _id.toHexString(),
  userId: userId.toHexString(),
});

export class MongoAccountStore implements AccountStore {
  private readonly users;
  private readonly sessions;
  private readonly apiKeys;
  private readonly ledger;
  private readonly chats;

  constructor(
    db: Db,
    private readonly now: () => number = Date.now,
  ) {
    this.users = db.collection<UserDocument>(COLLECTIONS.users);
    this.sessions = db.collection<SessionDocument>(COLLECTIONS.sessions);
    this.apiKeys = db.collection<ApiKeyDocument>(COLLECTIONS.apiKeys);
    this.ledger = db.collection<LedgerDocument>(COLLECTIONS.ledger);
    this.chats = db.collection<ChatDocument>(COLLECTIONS.chats);
  }

  async createUser(user: {
    email: string;
    passwordHash: string;
    createdAt: Date;
    grant: number;
  }) {
    const document: UserDocument = {
      _id: new ObjectId(),
      email: user.email,
      passwordHash: user.passwordHash,
      status: 'active',
      createdAt: user.createdAt,
      balance: Math.max(0, user.grant),
    };
    try {
      await this.users.insertOne(document);
    } catch (error) {
      if (error instanceof MongoServerError && error.code === DUPLICATE_KEY)
        throw new EmailTakenError();
      throw error;
    }
    // The balance is already right if this fails; only its history would miss the grant.
    if (user.grant > 0)
      await this.record(document._id, {
        delta: user.grant,
        reason: 'signup_grant',
        at: user.createdAt,
        balanceAfter: user.grant,
      });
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

  async listLedger(
    userId: string,
    options: { limit: number; before?: string },
  ) {
    const owner = objectId(userId);
    if (!owner) return [];
    const before =
      options.before === undefined ? undefined : objectId(options.before);
    if (options.before !== undefined && !before) return [];
    const documents = await this.ledger
      .find({ userId: owner, ...(before && { _id: { $lt: before } }) })
      .sort({ _id: -1 })
      .limit(options.limit)
      .toArray();
    return documents.map(toEntry);
  }

  async hold(userId: string, hold: Hold) {
    const _id = objectId(userId);
    if (!_id) return false;
    // One document, one update: the balance check and the debit cannot interleave.
    const result = await this.users.updateOne(
      { _id, status: 'active', balance: { $gte: hold.amount } },
      { $inc: { balance: -hold.amount }, $push: { holds: hold } },
    );
    return result.modifiedCount === 1;
  }

  async settle(
    userId: string,
    hold: Hold,
    charge: number,
    entry: Omit<NewLedgerEntry, 'delta' | 'reason' | 'balanceAfter' | 'holdId'>,
  ) {
    const _id = objectId(userId);
    if (!_id) return undefined;
    // Matching on the hold makes this idempotent: a second settle finds nothing.
    const document = await this.users.findOneAndUpdate(
      { _id, 'holds.id': hold.id },
      {
        $pull: { holds: { id: hold.id } },
        $inc: { balance: hold.amount - charge },
      },
      { returnDocument: 'after', projection: { balance: 1 } },
    );
    if (!document) return undefined;
    if (charge > 0)
      try {
        await this.record(_id, {
          ...entry,
          delta: -charge,
          reason: 'request',
          balanceAfter: document.balance,
        });
      } catch (error) {
        // The unique request index already holds this charge.
        if (
          !(error instanceof MongoServerError && error.code === DUPLICATE_KEY)
        )
          throw error;
      }
    return document.balance;
  }

  async staleHolds(before: Date, limit: number) {
    const documents = await this.users
      .find(
        { holds: { $elemMatch: { at: { $lt: before } } } },
        { projection: { holds: 1 } },
      )
      .limit(limit)
      .toArray();
    return documents.flatMap((document) =>
      (document.holds ?? [])
        .filter((hold) => hold.at < before)
        .map((hold) => ({ userId: document._id.toHexString(), hold })),
    );
  }

  async listUsers(options: { limit: number; before?: string; email?: string }) {
    const before =
      options.before === undefined ? undefined : objectId(options.before);
    if (options.before !== undefined && !before) return [];
    const escaped = options.email?.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const documents = await this.users
      .find(
        {
          ...(before && { _id: { $lt: before } }),
          // Emails are stored lowercased, so a lowercased needle suffices.
          ...(escaped && { email: { $regex: escaped.toLowerCase() } }),
        },
        { projection: { holds: 0 } },
      )
      .sort({ _id: -1 })
      .limit(options.limit)
      .toArray();
    return documents.map(toUser);
  }

  async setUserStatus(userId: string, status: UserStatus) {
    const _id = objectId(userId);
    if (!_id) return false;
    return (
      (await this.users.updateOne({ _id }, { $set: { status } }))
        .matchedCount === 1
    );
  }

  async setPasswordHash(userId: string, passwordHash: string) {
    const _id = objectId(userId);
    if (!_id) return false;
    return (
      (await this.users.updateOne({ _id }, { $set: { passwordHash } }))
        .matchedCount === 1
    );
  }

  async deleteUserSessions(userId: string) {
    const _id = objectId(userId);
    if (_id) await this.sessions.deleteMany({ userId: _id });
  }

  async adjustBalance(
    userId: string,
    delta: number,
    entry: { at: Date; note?: string },
  ) {
    const _id = objectId(userId);
    if (!_id) return undefined;
    const document = await this.users.findOneAndUpdate(
      { _id },
      { $inc: { balance: delta } },
      { returnDocument: 'after', projection: { balance: 1 } },
    );
    if (!document) return undefined;
    await this.record(_id, {
      ...entry,
      delta,
      reason: 'admin_adjustment',
      balanceAfter: document.balance,
    });
    return document.balance;
  }

  async saveChat(chat: Omit<ChatRecord, 'createdAt'>, maxChats: number) {
    const userId = objectId(chat.userId);
    if (!userId) throw new Error('Invalid user id');
    const upsert = () =>
      this.chats.findOneAndUpdate(
        { userId, chatId: chat.id },
        {
          $set: {
            title: chat.title,
            model: chat.model,
            messages: chat.messages,
            updatedAt: chat.updatedAt,
          },
          $setOnInsert: { createdAt: chat.updatedAt },
        },
        { upsert: true, returnDocument: 'after' },
      );
    let document;
    try {
      document = await upsert();
    } catch (error) {
      // Two first saves of one conversation raced; the loser updates the winner's.
      if (!(error instanceof MongoServerError && error.code === DUPLICATE_KEY))
        throw error;
      document = await upsert();
    }
    const overflow = await this.chats
      .find({ userId }, { projection: { _id: 1 } })
      .sort({ updatedAt: -1, _id: -1 })
      .skip(maxChats)
      .toArray();
    if (overflow.length)
      await this.chats.deleteMany({
        _id: { $in: overflow.map(({ _id }) => _id) },
      });
    return toChat(document!);
  }

  async listChats(userId: string, limit: number) {
    const owner = objectId(userId);
    if (!owner) return [];
    const documents = await this.chats
      .find({ userId: owner }, { projection: { messages: 0 } })
      .sort({ updatedAt: -1, _id: -1 })
      .limit(limit)
      .toArray();
    return documents.map((document) =>
      chatSummary({ ...document, id: document.chatId }),
    );
  }

  async findChat(userId: string, id: string) {
    const owner = objectId(userId);
    if (!owner) return undefined;
    const document = await this.chats.findOne({ userId: owner, chatId: id });
    return document ? toChat(document) : undefined;
  }

  async deleteChat(userId: string, id: string) {
    const owner = objectId(userId);
    if (!owner) return false;
    return (
      (await this.chats.deleteOne({ userId: owner, chatId: id }))
        .deletedCount === 1
    );
  }

  protected async record(userId: ObjectId, entry: NewLedgerEntry) {
    const document: LedgerDocument = { ...entry, _id: new ObjectId(), userId };
    await this.ledger.insertOne(document);
    return toEntry(document);
  }

  private owned(userId: string, id: string) {
    const _id = objectId(id);
    const owner = objectId(userId);
    return _id && owner ? { _id, userId: owner, ...ACTIVE } : undefined;
  }
}
