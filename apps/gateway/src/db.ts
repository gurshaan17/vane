import { MongoClient, type Db, type IndexDescription } from 'mongodb';

/** Collection names, in one place so stores and index setup agree. */
export const COLLECTIONS = {
  users: 'users',
  sessions: 'sessions',
  apiKeys: 'apiKeys',
  ledger: 'ledger',
  chats: 'chats',
} as const;

/**
 * Indexes every collection needs. Creation is idempotent: an index that
 * already exists with the same definition is left as it is.
 */
export const INDEXES: Record<
  (typeof COLLECTIONS)[keyof typeof COLLECTIONS],
  IndexDescription[]
> = {
  users: [
    { key: { email: 1 }, name: 'email_unique', unique: true },
    // Finds holds left behind by a crashed gateway.
    { key: { 'holds.at': 1 }, name: 'holds_at', sparse: true },
  ],
  sessions: [
    { key: { tokenHash: 1 }, name: 'tokenHash_unique', unique: true },
    // MongoDB deletes a session shortly after its expiresAt passes.
    { key: { expiresAt: 1 }, name: 'expiresAt_ttl', expireAfterSeconds: 0 },
    { key: { userId: 1 }, name: 'userId' },
  ],
  apiKeys: [
    { key: { hash: 1 }, name: 'hash_unique', unique: true },
    { key: { userId: 1, createdAt: -1 }, name: 'userId_createdAt' },
  ],
  ledger: [
    { key: { userId: 1, at: -1 }, name: 'userId_at' },
    // A hold is charged at most once, even if settlement is retried.
    {
      key: { holdId: 1 },
      name: 'holdId_unique',
      unique: true,
      partialFilterExpression: { holdId: { $type: 'string' } },
    },
  ],
  chats: [
    // The web app names conversations; names are unique per user only.
    {
      key: { userId: 1, chatId: 1 },
      name: 'userId_chatId_unique',
      unique: true,
    },
    { key: { userId: 1, updatedAt: -1 }, name: 'userId_updatedAt' },
  ],
};

export interface DatabaseOptions {
  uri: string;
  name: string;
  connectTimeoutMs: number;
}

/** The gateway's MongoDB connection. The driver reconnects on its own after outages. */
export class Database {
  readonly client: MongoClient;
  readonly db: Db;
  private started?: Promise<void>;

  constructor(options: DatabaseOptions) {
    this.client = new MongoClient(options.uri, {
      appName: 'vane-gateway',
      serverSelectionTimeoutMS: options.connectTimeoutMs,
      connectTimeoutMS: options.connectTimeoutMs,
      maxPoolSize: 20,
    });
    this.db = this.client.db(options.name);
  }

  get name() {
    return this.db.databaseName;
  }

  /** Connect and create indexes once; startup fails if the database is unreachable. */
  start() {
    this.started ??= (async () => {
      await this.client.connect();
      await ensureIndexes(this.db);
    })();
    return this.started;
  }

  /** True when the server answers a ping within the timeout. */
  async ping(timeoutMs = 1000) {
    try {
      await this.db.command({ ping: 1 }, { timeoutMS: timeoutMs });
      return true;
    } catch {
      return false;
    }
  }

  close() {
    return this.client.close();
  }
}

export async function ensureIndexes(db: Db) {
  for (const [collection, indexes] of Object.entries(INDEXES))
    await db.collection(collection).createIndexes(indexes);
}
