import { afterEach, describe, expect, it } from 'vitest';
import { validateConfig } from '@gateway/shared';
import { createApp } from '../app.js';
import { accountsConfig } from './test-config.js';
import { MemoryAccountStore } from './memory-store.js';

const apps: Array<{ close(): Promise<unknown> }> = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

async function setup(overrides: Record<string, unknown> = {}) {
  const store = new MemoryAccountStore();
  const app = createApp(accountsConfig(overrides), { accountStore: store });
  apps.push(app);
  await app.ready();
  const post = (
    url: string,
    payload: unknown,
    headers: Record<string, string> = {},
  ) =>
    app.inject({
      method: 'POST',
      url,
      payload: payload as object,
      headers: { 'content-type': 'application/json', ...headers },
    });
  const cookieOf = (response: { headers: Record<string, unknown> }) =>
    String(response.headers['set-cookie']).split(';', 1)[0];
  return { app, store, post, cookieOf };
}

const ADA = { email: '  Ada@Example.com ', password: 'analytical-engine' };

describe('account API', () => {
  it('signs up, keeps a session, reads the profile and logs out', async () => {
    const { app, store, post, cookieOf } = await setup();
    const signup = await post('/account/signup', ADA);
    expect(signup.statusCode).toBe(201);
    expect(signup.headers['cache-control']).toBe('no-store');
    expect(signup.json().user).toMatchObject({ email: 'ada@example.com' });
    expect(JSON.stringify(signup.json())).not.toContain('password');
    const setCookie = String(signup.headers['set-cookie']);
    expect(setCookie).toMatch(
      /^vane_session=[\w-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=604800$/,
    );
    // Only hashes are stored: neither the password nor the session token.
    const [user] = store.users.values();
    expect(user.passwordHash).toMatch(/^scrypt\$/);
    const token = cookieOf(signup).split('=')[1];
    expect([...store.sessions.keys()]).not.toContain(token);

    const me = await app.inject({
      url: '/account/me',
      headers: { cookie: `other=1; ${cookieOf(signup)}` },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json().user).toEqual(signup.json().user);

    const logout = await post(
      '/account/logout',
      {},
      { cookie: cookieOf(signup) },
    );
    expect(logout.statusCode).toBe(204);
    expect(String(logout.headers['set-cookie'])).toMatch(
      /^vane_session=; .*Max-Age=0/,
    );
    const after = await app.inject({
      url: '/account/me',
      headers: { cookie: cookieOf(signup) },
    });
    expect(after.statusCode).toBe(401);
    expect(after.json().error.code).toBe('not_signed_in');
  });

  it('logs in with the right password only', async () => {
    const { app, post, cookieOf } = await setup();
    await post('/account/signup', ADA);
    const wrong = await post('/account/login', {
      ...ADA,
      password: 'nope-nope-nope',
    });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json().error.code).toBe('invalid_credentials');
    const unknown = await post('/account/login', {
      email: 'nobody@example.com',
      password: 'whatever-123',
    });
    expect(unknown.statusCode).toBe(401);
    expect(unknown.json().error.message).toBe(wrong.json().error.message);
    const login = await post('/account/login', {
      email: 'ADA@example.com',
      password: ADA.password,
    });
    expect(login.statusCode).toBe(200);
    const me = await app.inject({
      url: '/account/me',
      headers: { cookie: cookieOf(login) },
    });
    expect(me.json().user.email).toBe('ada@example.com');
  });

  it('refuses a duplicate email and invalid input', async () => {
    const { post } = await setup();
    expect((await post('/account/signup', ADA)).statusCode).toBe(201);
    const duplicate = await post('/account/signup', {
      ...ADA,
      email: 'ada@example.com',
    });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json().error.code).toBe('email_taken');
    for (const body of [
      { email: 'not-an-email', password: ADA.password },
      { email: 'b@example.com', password: 'short' },
      { email: 'b@example.com', password: 'x'.repeat(257) },
      { email: 42, password: ADA.password },
      { email: 'b@example.com' },
      [],
    ]) {
      const response = await post('/account/signup', body);
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('invalid_request');
    }
  });

  it('accepts only JSON bodies for account writes', async () => {
    const { app } = await setup();
    for (const type of ['text/plain', 'application/x-www-form-urlencoded']) {
      const response = await app.inject({
        method: 'POST',
        url: '/account/signup',
        payload: JSON.stringify(ADA),
        headers: { 'content-type': type },
      });
      expect(response.statusCode).toBe(415);
    }
  });

  it('limits sign-ups per address and failed logins per email', async () => {
    const { post } = await setup({
      accounts: {
        session: { secureCookie: false },
        attempts: { signupsPerIpPerHour: 2, failedLoginsPerEmailPer15Min: 2 },
      },
    });
    for (const name of ['a', 'b'])
      expect(
        (
          await post('/account/signup', {
            ...ADA,
            email: `${name}@example.com`,
          })
        ).statusCode,
      ).toBe(201);
    const third = await post('/account/signup', {
      ...ADA,
      email: 'c@example.com',
    });
    expect(third.statusCode).toBe(429);
    expect(third.json().error.code).toBe('too_many_attempts');
    expect(Number(third.headers['retry-after'])).toBeGreaterThan(3000);

    const bad = { email: 'a@example.com', password: 'wrong-password' };
    expect((await post('/account/login', bad)).statusCode).toBe(401);
    expect((await post('/account/login', bad)).statusCode).toBe(401);
    // Locked for this email now, even with the right password.
    const locked = await post('/account/login', {
      ...bad,
      password: ADA.password,
    });
    expect(locked.statusCode).toBe(429);
    const other = await post('/account/login', {
      email: 'b@example.com',
      password: ADA.password,
    });
    expect(other.statusCode).toBe(200);
  });

  it('refuses disabled accounts at login and on existing sessions', async () => {
    const { app, store, post, cookieOf } = await setup();
    const signup = await post('/account/signup', ADA);
    const [user] = store.users.values();
    user.status = 'disabled';
    app.runtime.accounts!.forgetUser(user.id);
    const me = await app.inject({
      url: '/account/me',
      headers: { cookie: cookieOf(signup) },
    });
    expect(me.statusCode).toBe(401);
    const login = await post('/account/login', ADA);
    expect(login.statusCode).toBe(403);
    expect(login.json().error.code).toBe('account_disabled');
  });

  it('ignores malformed session cookies', async () => {
    const { app } = await setup();
    for (const cookie of [
      'vane_session=',
      'vane_session=a b',
      'vane_session=../x',
    ])
      expect(
        (await app.inject({ url: '/account/me', headers: { cookie } }))
          .statusCode,
      ).toBe(401);
  });

  it('closes the API to callers without credentials once accounts exist', async () => {
    const { app } = await setup();
    expect(app.runtime.current.authenticator.open).toBe(false);
    const response = await app.inject('/v1/models');
    expect(response.statusCode).toBe(401);
  });

  it('sets the Secure flag unless turned off', async () => {
    const { post } = await setup({ accounts: {} });
    const signup = await post('/account/signup', ADA);
    expect(String(signup.headers['set-cookie'])).toMatch(/; Secure$/);
  });
});

describe('accounts configuration', () => {
  it('requires the database section', () => {
    expect(() =>
      validateConfig({
        ...accountsConfig(),
        database: undefined,
      }),
    ).toThrow(/accounts: Accounts need the database section/);
  });
});
