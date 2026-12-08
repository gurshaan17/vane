import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database } from '../db.js';
import { harness, type Harness } from './harness.js';
import { MongoAccountStore } from './mongo-store.js';

/**
 * The whole account flow against a real MongoDB: sign-up, a key, a billed
 * chat. Runs only with MONGODB_TEST_URI, in a throwaway database.
 */
const uri = process.env.MONGODB_TEST_URI;

describe.skipIf(!uri)('accounts on MongoDB', () => {
  let database: Database;
  let h: Harness;
  beforeAll(async () => {
    database = new Database({
      uri: uri!,
      name: `vane_test_${randomBytes(4).toString('hex')}`,
      connectTimeoutMs: 15000,
    });
    await database.start();
    h = await harness({}, { store: new MongoAccountStore(database.db) });
  }, 60_000);
  afterAll(async () => {
    await h?.close();
    await database.db.dropDatabase().catch(() => {});
    await database.close();
  });

  it('signs up, creates a key, and bills a chat made with it', async () => {
    const cookie = await h.signup('ada@example.com');
    const { secret } = (await h.post('/account/keys', {}, { cookie })).json();
    const response = await h.post(
      '/v1/chat/completions',
      { model: 'm', stream: true, messages: [{ role: 'user', content: 'hi' }] },
      { authorization: `Bearer ${secret}` },
    );
    expect(response.statusCode).toBe(200);
    await h.app.runtime.billing!.idle();
    const me = await h.app.inject({ url: '/account/me', headers: { cookie } });
    // 100 input and 50 output tokens at $1 and $4 per million, plus 10%.
    expect(me.json().user.balanceMicros).toBe(1_000_000 - 330);
    const usage = await h.app.inject({
      url: '/account/usage',
      headers: { cookie },
    });
    expect(
      usage.json().entries.map((e: { reason: string }) => e.reason),
    ).toEqual(['request', 'signup_grant']);
    const [key] = (
      await h.app.inject({ url: '/account/keys', headers: { cookie } })
    ).json().keys;
    expect(key.lastUsedAt).not.toBeNull();
  }, 60_000);
});
