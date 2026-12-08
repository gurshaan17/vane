import { afterEach, describe, expect, it } from 'vitest';
import { harness, type Harness } from './harness.js';

const open: Harness[] = [];
afterEach(async () => {
  for (const h of open.splice(0)) await h.close();
});
async function setup(...args: Parameters<typeof harness>) {
  const h = await harness(...args);
  open.push(h);
  return h;
}

describe('credits', () => {
  it('starts every account with the sign-up grant, recorded in its usage', async () => {
    const { app, signup } = await setup();
    const cookie = await signup('ada@example.com');
    const me = await app.inject({ url: '/account/me', headers: { cookie } });
    expect(me.json().user.balanceMicros).toBe(1_000_000);
    const usage = await app.inject({
      url: '/account/usage',
      headers: { cookie },
    });
    expect(usage.statusCode).toBe(200);
    expect(usage.json()).toEqual({
      entries: [
        {
          id: expect.stringMatching(/^[a-f0-9]{24}$/),
          at: expect.any(String),
          reason: 'signup_grant',
          deltaMicros: 1_000_000,
          balanceAfterMicros: 1_000_000,
        },
      ],
      next: null,
    });
  });

  it('uses the configured grant, and records nothing for a zero grant', async () => {
    const { app, signup } = await setup({
      accounts: { session: { secureCookie: false }, signupGrantUsd: 0 },
    });
    const cookie = await signup('ada@example.com');
    const me = await app.inject({ url: '/account/me', headers: { cookie } });
    expect(me.json().user.balanceMicros).toBe(0);
    const usage = await app.inject({
      url: '/account/usage',
      headers: { cookie },
    });
    expect(usage.json().entries).toEqual([]);
  });

  it('pages through usage with a cursor and validates the query', async () => {
    const { app, store, signup } = await setup();
    const cookie = await signup('ada@example.com');
    const [user] = store.users.values();
    for (let i = 0; i < 4; i++)
      store.ledger.push({
        id: `f${i}`.padStart(24, '0'),
        userId: user.id,
        delta: -(i + 1),
        reason: 'request',
        at: new Date(),
      });
    const page = (query: string) =>
      app.inject({ url: `/account/usage${query}`, headers: { cookie } });
    const first = (await page('?limit=2')).json();
    expect(
      first.entries.map((e: { deltaMicros: number }) => e.deltaMicros),
    ).toEqual([-4, -3]);
    const second = (await page(`?limit=2&before=${first.next}`)).json();
    expect(
      second.entries.map((e: { deltaMicros: number }) => e.deltaMicros),
    ).toEqual([-2, -1]);
    const third = (await page(`?limit=2&before=${second.next}`)).json();
    expect(third.entries.map((e: { reason: string }) => e.reason)).toEqual([
      'signup_grant',
    ]);
    expect(third.next).toBeNull();
    for (const query of ['?limit=0', '?limit=201', '?limit=x', '?before=zz'])
      expect((await page(query)).statusCode).toBe(400);
    expect((await app.inject({ url: '/account/usage' })).statusCode).toBe(401);
  });
});
