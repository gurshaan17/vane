import { afterEach, describe, expect, it } from 'vitest';
import { harness, type Harness } from './harness.js';
import { MemoryAccountStore } from './memory-store.js';
import { ADMIN_SECRET } from './test-config.js';

const open: Harness[] = [];
afterEach(async () => {
  for (const h of open.splice(0)) await h.close();
});
async function setup(...args: Parameters<typeof harness>) {
  const h = await harness(...args);
  open.push(h);
  return h;
}

const CHAT = { model: 'm', messages: [{ role: 'user', content: 'hi' }] };

describe('account API keys', () => {
  it('creates a key shown once, lists, renames and revokes it', async () => {
    const { app, store, post, signup } = await setup();
    const cookie = await signup('ada@example.com');
    const created = await post(
      '/account/keys',
      { name: ' laptop ' },
      { cookie },
    );
    expect(created.statusCode).toBe(201);
    const { key, secret } = created.json();
    expect(secret).toMatch(/^vane_sk_[0-9A-Za-z]{43}$/);
    expect(key).toMatchObject({
      name: 'laptop',
      prefix: secret.slice(0, 12),
      lastUsedAt: null,
    });
    // Only the hash is stored.
    expect(JSON.stringify([...store.apiKeys.values()])).not.toContain(secret);

    const list = await app.inject({
      url: '/account/keys',
      headers: { cookie },
    });
    expect(list.json().keys).toEqual([key]);
    expect(list.body).not.toContain(secret);

    const renamed = await app.inject({
      method: 'PATCH',
      url: `/account/keys/${key.id}`,
      payload: { name: 'desktop' },
      headers: { cookie, 'content-type': 'application/json' },
    });
    expect(renamed.json().key.name).toBe('desktop');

    const auth = { authorization: `Bearer ${secret}` };
    expect((await post('/v1/chat/completions', CHAT, auth)).statusCode).toBe(
      200,
    );
    const revoke = await app.inject({
      method: 'DELETE',
      url: `/account/keys/${key.id}`,
      headers: { cookie },
    });
    expect(revoke.statusCode).toBe(204);
    // Revocation is immediate on this instance, despite the lookup cache.
    const after = await post('/v1/chat/completions', CHAT, auth);
    expect(after.statusCode).toBe(401);
    expect(after.json().error.code).toBe('invalid_api_key');
    const again = await app.inject({
      method: 'DELETE',
      url: `/account/keys/${key.id}`,
      headers: { cookie },
    });
    expect(again.statusCode).toBe(404);
    expect(
      (await app.inject({ url: '/account/keys', headers: { cookie } })).json()
        .keys,
    ).toEqual([]);
  });

  it('keeps every account to its own keys', async () => {
    const { app, post, signup } = await setup();
    const ada = await signup('ada@example.com');
    const bob = await signup('bob@example.com');
    const { key } = (await post('/account/keys', {}, { cookie: ada })).json();
    expect(key.name).toBe('API key');
    for (const method of ['DELETE', 'PATCH'] as const) {
      const response = await app.inject({
        method,
        url: `/account/keys/${key.id}`,
        ...(method === 'PATCH' && { payload: { name: 'mine' } }),
        headers: {
          cookie: bob,
          ...(method === 'PATCH' && { 'content-type': 'application/json' }),
        },
      });
      expect(response.statusCode).toBe(404);
    }
    expect(
      (
        await app.inject({ url: '/account/keys', headers: { cookie: bob } })
      ).json().keys,
    ).toEqual([]);
    const bad = await app.inject({
      method: 'DELETE',
      url: '/account/keys/not-an-id',
      headers: { cookie: ada },
    });
    expect(bad.statusCode).toBe(404);
  });

  it('caps active keys per account and validates names', async () => {
    const { post, signup } = await setup({
      accounts: { session: { secureCookie: false }, maxKeysPerUser: 2 },
    });
    const cookie = await signup('ada@example.com');
    for (const name of ['', '  ', 'x'.repeat(65), 'bad\nname', 7]) {
      const response = await post('/account/keys', { name }, { cookie });
      expect(response.statusCode).toBe(400);
    }
    expect((await post('/account/keys', {}, { cookie })).statusCode).toBe(201);
    expect((await post('/account/keys', {}, { cookie })).statusCode).toBe(201);
    const third = await post('/account/keys', {}, { cookie });
    expect(third.statusCode).toBe(409);
    expect(third.json().error.code).toBe('key_limit_reached');
  });

  it('needs a session for key management, not an API key', async () => {
    const { app, post, signup } = await setup();
    const cookie = await signup('ada@example.com');
    const { secret } = (await post('/account/keys', {}, { cookie })).json();
    const response = await app.inject({
      url: '/account/keys',
      headers: { authorization: `Bearer ${secret}` },
    });
    expect(response.statusCode).toBe(401);
  });
});

describe('authenticating the public API', () => {
  it('serves account keys, sessions and configured keys', async () => {
    const { app, post, signup, worker } = await setup();
    const cookie = await signup('ada@example.com');
    const { secret } = (await post('/account/keys', {}, { cookie })).json();
    for (const headers of [
      { authorization: `Bearer ${secret}` },
      { cookie },
      { authorization: `Bearer ${ADMIN_SECRET}` },
    ]) {
      const response = await post('/v1/chat/completions', CHAT, headers);
      expect(response.statusCode).toBe(200);
      expect(response.json().choices[0].message.content).toBe('hello');
    }
    expect(worker.calls).toHaveLength(3);
    const models = await app.inject({ url: '/v1/models', headers: { cookie } });
    expect(models.statusCode).toBe(200);
  });

  it('applies limits per account across its keys and session', async () => {
    const { post, signup } = await setup({
      accounts: {
        session: { secureCookie: false },
        limits: { rpm: 2, tpm: 100_000, maxConcurrent: 4 },
      },
    });
    const cookie = await signup('ada@example.com');
    const { secret } = (await post('/account/keys', {}, { cookie })).json();
    expect(
      (
        await post('/v1/chat/completions', CHAT, {
          authorization: `Bearer ${secret}`,
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (await post('/v1/chat/completions', CHAT, { cookie })).statusCode,
    ).toBe(200);
    const third = await post('/v1/chat/completions', CHAT, { cookie });
    expect(third.statusCode).toBe(429);
    expect(third.json().error.code).toBe('rate_limit_exceeded');
    // Another account has its own budget.
    const bob = await signup('bob@example.com');
    expect(
      (await post('/v1/chat/completions', CHAT, { cookie: bob })).statusCode,
    ).toBe(200);
  });

  it('refuses unknown, malformed and missing credentials', async () => {
    const { post } = await setup();
    for (const headers of [
      {},
      { authorization: 'Bearer vane_sk_' + 'A'.repeat(43) },
      { authorization: 'Bearer not-a-key' },
      { authorization: 'Basic abc' },
      { cookie: 'vane_session=' + 'x'.repeat(43) },
    ]) {
      const response = await post('/v1/chat/completions', CHAT, headers);
      expect(response.statusCode).toBe(401);
      expect(response.headers['www-authenticate']).toBe('Bearer');
    }
  });

  it('accepts only JSON chat bodies on a session cookie', async () => {
    const { app, signup, worker } = await setup();
    const cookie = await signup('ada@example.com');
    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: JSON.stringify(CHAT),
      headers: { cookie, 'content-type': 'text/plain' },
    });
    expect(response.statusCode).toBe(415);
    expect(worker.calls).toHaveLength(0);
  });

  it('never grants admin to an account', async () => {
    const { app, signup } = await setup();
    const cookie = await signup('ada@example.com');
    const response = await app.inject({
      url: '/admin/stats',
      headers: { cookie },
    });
    expect(response.statusCode).toBe(401);
  });

  it('answers 503 when the account store fails, without serving the request', async () => {
    const store = new MemoryAccountStore();
    const { post, worker } = await setup({}, { store });
    store.findApiKeyByHash = async () => {
      throw new Error('database down');
    };
    const response = await post('/v1/chat/completions', CHAT, {
      authorization: 'Bearer vane_sk_' + 'B'.repeat(43),
    });
    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe('accounts_unavailable');
    expect(worker.calls).toHaveLength(0);
  });

  it('records when a key was last used', async () => {
    const { app, post, signup } = await setup();
    const cookie = await signup('ada@example.com');
    const { secret } = (await post('/account/keys', {}, { cookie })).json();
    await post('/v1/chat/completions', CHAT, {
      authorization: `Bearer ${secret}`,
    });
    const [key] = (
      await app.inject({ url: '/account/keys', headers: { cookie } })
    ).json().keys;
    expect(key.lastUsedAt).not.toBeNull();
  });
});
