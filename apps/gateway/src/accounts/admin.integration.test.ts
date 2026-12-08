import { afterEach, describe, expect, it } from 'vitest';
import { createAdminApp } from '../admin.js';
import { harness, type Harness } from './harness.js';
import { ADMIN_SECRET } from './test-config.js';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

async function setup() {
  const h: Harness = await harness();
  const admin = createAdminApp(h.app.runtime);
  cleanup.push(
    () => h.close(),
    () => admin.close(),
  );
  const auth = { authorization: `Bearer ${ADMIN_SECRET}` };
  const get = (url: string) => admin.inject({ url, headers: auth });
  const adminPost = (url: string, payload?: unknown) =>
    admin.inject({
      method: 'POST',
      url,
      headers: auth,
      ...(payload !== undefined && { payload: payload as object }),
    });
  return { ...h, admin, get, adminPost };
}

const CHAT = { model: 'm', messages: [{ role: 'user', content: 'hi' }] };

describe('account administration', () => {
  it('lists and filters users, newest first, with paging', async () => {
    const { get, signup } = await setup();
    for (const name of ['ada', 'bob', 'cyd'])
      await signup(`${name}@example.com`);
    const all = (await get('/admin/users')).json();
    expect(all.users.map((u: { email: string }) => u.email)).toEqual([
      'cyd@example.com',
      'bob@example.com',
      'ada@example.com',
    ]);
    expect(all.users[0]).toMatchObject({
      status: 'active',
      balanceMicros: 1_000_000,
    });
    expect(JSON.stringify(all)).not.toContain('scrypt');
    const filtered = (await get('/admin/users?email=BO')).json();
    expect(filtered.users.map((u: { email: string }) => u.email)).toEqual([
      'bob@example.com',
    ]);
    const first = (await get('/admin/users?limit=2')).json();
    const rest = (
      await get(`/admin/users?limit=2&before=${first.next}`)
    ).json();
    expect(rest.users.map((u: { email: string }) => u.email)).toEqual([
      'ada@example.com',
    ]);
    expect((await get('/admin/users?limit=0')).statusCode).toBe(400);
  });

  it('shows one user with keys and recent usage', async () => {
    const { get, signup, store, ...h } = await setup();
    const cookie = await signup('ada@example.com');
    await h.app.inject({
      method: 'POST',
      url: '/account/keys',
      payload: { name: 'cli' },
      headers: { cookie, 'content-type': 'application/json' },
    });
    const [user] = store.users.values();
    const detail = (await get(`/admin/users/${user.id}`)).json();
    expect(detail.user.email).toBe('ada@example.com');
    expect(detail.keys.map((k: { name: string }) => k.name)).toEqual(['cli']);
    expect(detail.recentUsage[0].reason).toBe('signup_grant');
    expect(
      (await get('/admin/users/000000000000000000000000')).statusCode,
    ).toBe(404);
  });

  it('adds and deducts credit, recording each adjustment', async () => {
    const { adminPost: post, signup, store, app } = await setup();
    const cookie = await signup('ada@example.com');
    const [user] = store.users.values();
    const add = await post(`/admin/users/${user.id}/credits`, {
      amountUsd: 5,
      note: 'welcome bonus',
    });
    expect(add.json()).toEqual({
      balanceMicros: 6_000_000,
      deltaMicros: 5_000_000,
    });
    const deduct = await post(`/admin/users/${user.id}/credits`, {
      amountUsd: -0.25,
    });
    expect(deduct.json().balanceMicros).toBe(5_750_000);
    const usage = await app.inject({
      url: '/account/usage',
      headers: { cookie },
    });
    expect(usage.json().entries.slice(0, 2)).toMatchObject([
      { reason: 'admin_adjustment', deltaMicros: -250_000 },
      {
        reason: 'admin_adjustment',
        deltaMicros: 5_000_000,
        note: 'welcome bonus',
      },
    ]);
    for (const body of [
      {},
      { amountUsd: 0 },
      { amountUsd: '5' },
      { amountUsd: 10_001 },
      { amountUsd: 1, note: 'x'.repeat(201) },
    ])
      expect(
        (await post(`/admin/users/${user.id}/credits`, body)).statusCode,
      ).toBe(400);
    expect(
      (
        await post('/admin/users/000000000000000000000000/credits', {
          amountUsd: 1,
        })
      ).statusCode,
    ).toBe(404);
  });

  it('disables and re-enables an account everywhere', async () => {
    const h = await setup();
    const cookie = await h.signup('ada@example.com');
    const { secret } = (await h.post('/account/keys', {}, { cookie })).json();
    const [user] = h.store.users.values();
    const disabled = await h.admin.inject({
      method: 'POST',
      url: `/admin/users/${user.id}/disable`,
      headers: { authorization: `Bearer ${ADMIN_SECRET}` },
    });
    expect(disabled.json().user.status).toBe('disabled');
    expect(
      (await h.app.inject({ url: '/account/me', headers: { cookie } }))
        .statusCode,
    ).toBe(401);
    expect(
      (
        await h.post('/v1/chat/completions', CHAT, {
          authorization: `Bearer ${secret}`,
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await h.post('/account/login', {
          email: 'ada@example.com',
          password: 'long-enough-password',
        })
      ).statusCode,
    ).toBe(403);
    await h.admin.inject({
      method: 'POST',
      url: `/admin/users/${user.id}/enable`,
      headers: { authorization: `Bearer ${ADMIN_SECRET}` },
    });
    expect(
      (
        await h.post('/v1/chat/completions', CHAT, {
          authorization: `Bearer ${secret}`,
        })
      ).statusCode,
    ).toBe(200);
  });

  it('resets a password and signs the user out', async () => {
    const h = await setup();
    const cookie = await h.signup('ada@example.com');
    const [user] = h.store.users.values();
    const weak = await h.admin.inject({
      method: 'POST',
      url: `/admin/users/${user.id}/password`,
      headers: { authorization: `Bearer ${ADMIN_SECRET}` },
      payload: { password: 'short' },
    });
    expect(weak.statusCode).toBe(400);
    const reset = await h.admin.inject({
      method: 'POST',
      url: `/admin/users/${user.id}/password`,
      headers: { authorization: `Bearer ${ADMIN_SECRET}` },
      payload: { password: 'brand-new-password' },
    });
    expect(reset.statusCode).toBe(204);
    expect(
      (await h.app.inject({ url: '/account/me', headers: { cookie } }))
        .statusCode,
    ).toBe(401);
    const login = (password: string) =>
      h.post('/account/login', { email: 'ada@example.com', password });
    expect((await login('long-enough-password')).statusCode).toBe(401);
    expect((await login('brand-new-password')).statusCode).toBe(200);
  });

  it('requires an admin key', async () => {
    const { admin, signup } = await setup();
    const cookie = await signup('ada@example.com');
    expect((await admin.inject('/admin/users')).statusCode).toBe(401);
    expect(
      (await admin.inject({ url: '/admin/users', headers: { cookie } }))
        .statusCode,
    ).toBe(401);
  });
});
