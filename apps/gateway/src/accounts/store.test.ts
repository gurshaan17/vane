import { randomBytes } from 'node:crypto';
import { afterAll, describe } from 'vitest';
import { Database } from '../db.js';
import { MemoryAccountStore } from './memory-store.js';
import { MongoAccountStore } from './mongo-store.js';
import { accountStoreContract } from './store.contract.js';

describe('memory account store', () => {
  accountStoreContract(async () => {
    const clock = { now: 1_000_000 };
    return { store: new MemoryAccountStore(() => clock.now), clock };
  });
});

/** Runs only with MONGODB_TEST_URI; each run uses a throwaway database. */
const uri = process.env.MONGODB_TEST_URI;
describe.skipIf(!uri)(
  'MongoDB account store',
  () => {
    const databases: Database[] = [];
    afterAll(async () => {
      for (const database of databases) {
        await database.db.dropDatabase().catch(() => {});
        await database.close();
      }
    });
    accountStoreContract(async () => {
      const database = new Database({
        uri: uri!,
        name: `vane_test_${randomBytes(4).toString('hex')}`,
        connectTimeoutMs: 15000,
      });
      databases.push(database);
      await database.start();
      const clock = { now: Date.now() };
      return {
        store: new MongoAccountStore(database.db, () => clock.now),
        clock,
      };
    });
  },
  60000,
);
