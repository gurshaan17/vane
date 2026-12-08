import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { validateConfig } from '@gateway/shared';
import { createApp } from './app.js';
import { resolveSecrets } from './config.js';
import { COLLECTIONS, Database, INDEXES } from './db.js';

/**
 * Runs against a real MongoDB only when MONGODB_TEST_URI is set. Each run
 * uses a throwaway database that is dropped afterwards.
 */
const uri = process.env.MONGODB_TEST_URI;

describe.skipIf(!uri)('MongoDB connection', () => {
  // Built lazily: describe bodies run even when the suite is skipped.
  let database: Database;
  beforeAll(() => {
    database = new Database({
      uri: uri!,
      name: `vane_test_${randomBytes(4).toString('hex')}`,
      connectTimeoutMs: 15000,
    });
  });
  afterAll(async () => {
    await database.db.dropDatabase().catch(() => {});
    await database.close();
  });

  it('connects, answers pings and creates every index idempotently', async () => {
    await database.start();
    await database.start();
    expect(await database.ping(5000)).toBe(true);
    for (const [collection, indexes] of Object.entries(INDEXES)) {
      const names = (await database.db.collection(collection).indexes()).map(
        (index) => index.name,
      );
      for (const index of indexes) expect(names).toContain(index.name);
    }
    expect(Object.keys(INDEXES).sort()).toEqual(
      Object.values(COLLECTIONS).sort(),
    );
  }, 60000);

  it('reports the database in the readiness response', async () => {
    const config = resolveSecrets(
      validateConfig({
        logging: { level: 'silent' },
        health: { probeTimeoutMs: 100 },
        models: [
          {
            id: 'm',
            capabilities: ['chat'],
            contextWindow: 8192,
            qualitySource: 'placeholder',
            quality: {},
            baseline: { ttftMs: 0, tokensPerSec: 1 },
          },
        ],
        workers: [
          {
            id: 'w',
            baseUrl: 'http://127.0.0.1:1',
            backend: 'mock',
            models: { m: 'm' },
            maxConcurrency: 1,
          },
        ],
      }),
      {},
    );
    // A connection of its own: closing the app closes the database it was given.
    const own = new Database({
      uri: uri!,
      name: database.name,
      connectTimeoutMs: 15000,
    });
    const app = createApp(config, { database: own });
    try {
      const response = await app.inject('/readyz');
      expect(response.json()).toMatchObject({ database: 'up' });
    } finally {
      await app.close();
    }
  }, 30000);

  it('enforces unique emails', async () => {
    const users = database.db.collection(COLLECTIONS.users);
    await users.insertOne({ email: 'a@example.com' });
    await expect(users.insertOne({ email: 'a@example.com' })).rejects.toThrow(
      /duplicate key/,
    );
  }, 30000);
});

describe('MongoDB connection failures', () => {
  it('reports a failed ping instead of throwing', async () => {
    const database = new Database({
      uri: 'mongodb://127.0.0.1:1',
      name: 'unused',
      connectTimeoutMs: 200,
    });
    try {
      expect(await database.ping(300)).toBe(false);
    } finally {
      await database.close();
    }
  });
});
