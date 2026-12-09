import { beforeEach, expect, it } from 'vitest';
import { EmailTakenError, KeyLimitError, type AccountStore } from './store.js';

/**
 * Behaviour every AccountStore must share. `make` returns a fresh, empty store
 * and a clock the test can move.
 */
export function accountStoreContract(
  make: () => Promise<{ store: AccountStore; clock: { now: number } }>,
) {
  let store: AccountStore;
  let clock: { now: number };
  // Generous: a real database creates its indexes first.
  beforeEach(async () => {
    ({ store, clock } = await make());
  }, 60_000);

  it('creates users and finds them by email and id', async () => {
    const user = await store.createUser({
      email: 'ada@example.com',
      passwordHash: 'hash',
      createdAt: new Date(1000),
      grant: 0,
    });
    expect(user).toMatchObject({
      email: 'ada@example.com',
      passwordHash: 'hash',
      status: 'active',
    });
    expect(user.id).toMatch(/^[a-f0-9]{24}$/);
    expect(await store.findUserByEmail('ada@example.com')).toEqual(user);
    expect(await store.findUserById(user.id)).toEqual(user);
    expect(await store.findUserByEmail('bob@example.com')).toBeUndefined();
    expect(
      await store.findUserById('000000000000000000000000'),
    ).toBeUndefined();
    expect(await store.findUserById('not-an-id')).toBeUndefined();
  });

  it('refuses a second account with the same email', async () => {
    const input = {
      email: 'x@example.com',
      passwordHash: 'h',
      createdAt: new Date(),
      grant: 0,
    };
    await store.createUser(input);
    await expect(store.createUser(input)).rejects.toBeInstanceOf(
      EmailTakenError,
    );
  });

  it('stores sessions until they expire or are deleted', async () => {
    const user = await store.createUser({
      email: 's@example.com',
      passwordHash: 'h',
      createdAt: new Date(),
      grant: 0,
    });
    await store.createSession({
      tokenHash: 'a'.repeat(64),
      userId: user.id,
      createdAt: new Date(clock.now),
      expiresAt: new Date(clock.now + 10_000),
    });
    await store.createSession({
      tokenHash: 'b'.repeat(64),
      userId: user.id,
      createdAt: new Date(clock.now),
      expiresAt: new Date(clock.now + 10_000),
    });
    expect(await store.findSession('a'.repeat(64))).toMatchObject({
      userId: user.id,
    });
    await store.deleteSession('a'.repeat(64));
    expect(await store.findSession('a'.repeat(64))).toBeUndefined();
    clock.now += 10_000;
    expect(await store.findSession('b'.repeat(64))).toBeUndefined();
    expect(await store.findSession('c'.repeat(64))).toBeUndefined();
  });

  it('manages API keys per user, hiding revoked ones', async () => {
    const ada = await store.createUser({
      email: 'ada@example.com',
      passwordHash: 'h',
      createdAt: new Date(),
      grant: 0,
    });
    const bob = await store.createUser({
      email: 'bob@example.com',
      passwordHash: 'h',
      createdAt: new Date(),
      grant: 0,
    });
    const key = (n: number, userId = ada.id) => ({
      userId,
      name: `key ${n}`,
      prefix: `vane_sk_${n}`,
      hash: String(n).repeat(64).slice(0, 64),
      createdAt: new Date(1000 * n),
    });
    const first = await store.createApiKey(key(1), 2);
    const second = await store.createApiKey(key(2), 2);
    await expect(store.createApiKey(key(3), 2)).rejects.toBeInstanceOf(
      KeyLimitError,
    );
    expect(first).toMatchObject({ ...key(1), id: expect.any(String) });
    expect((await store.listApiKeys(ada.id)).map((k) => k.id)).toEqual([
      second.id,
      first.id,
    ]);
    expect(await store.findApiKeyByHash(first.hash)).toEqual(first);

    expect(
      await store.renameApiKey(bob.id, first.id, 'stolen'),
    ).toBeUndefined();
    expect(
      await store.revokeApiKey(bob.id, first.id, new Date()),
    ).toBeUndefined();
    expect((await store.renameApiKey(ada.id, first.id, 'renamed'))?.name).toBe(
      'renamed',
    );
    await store.touchApiKey(first.id, new Date(5000));
    expect((await store.findApiKeyByHash(first.hash))?.lastUsedAt).toEqual(
      new Date(5000),
    );

    const revoked = await store.revokeApiKey(ada.id, first.id, new Date());
    expect(revoked?.hash).toBe(first.hash);
    expect(await store.findApiKeyByHash(first.hash)).toBeUndefined();
    expect(
      await store.revokeApiKey(ada.id, first.id, new Date()),
    ).toBeUndefined();
    expect(await store.renameApiKey(ada.id, first.id, 'x')).toBeUndefined();
    expect((await store.listApiKeys(ada.id)).map((k) => k.id)).toEqual([
      second.id,
    ]);
    // Revoked keys free their slot.
    await store.createApiKey(key(4), 2);
    expect(await store.listApiKeys('not-an-id')).toEqual([]);
  });

  it('starts balances at the grant and records it in the ledger', async () => {
    const user = await store.createUser({
      email: 'g@example.com',
      passwordHash: 'h',
      createdAt: new Date(5000),
      grant: 1_000_000,
    });
    expect(user.balance).toBe(1_000_000);
    expect((await store.findUserById(user.id))?.balance).toBe(1_000_000);
    const [entry, ...rest] = await store.listLedger(user.id, { limit: 10 });
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({
      userId: user.id,
      delta: 1_000_000,
      reason: 'signup_grant',
      at: new Date(5000),
      balanceAfter: 1_000_000,
    });
    const none = await store.createUser({
      email: 'z@example.com',
      passwordHash: 'h',
      createdAt: new Date(),
      grant: 0,
    });
    expect(none.balance).toBe(0);
    expect(await store.listLedger(none.id, { limit: 10 })).toEqual([]);
    expect(
      await store.listLedger(user.id, { limit: 10, before: entry.id }),
    ).toEqual([]);
    expect(
      await store.listLedger(user.id, { limit: 10, before: 'bad' }),
    ).toEqual([]);
  });

  it('holds credit atomically and settles each hold once', async () => {
    const user = await store.createUser({
      email: 'h@example.com',
      passwordHash: 'h',
      createdAt: new Date(),
      grant: 1000,
    });
    const hold = (id: string, amount: number, at = new Date(clock.now)) => ({
      id,
      amount,
      at,
    });
    // Ten concurrent holds of 300 against 1000: exactly three succeed.
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        store.hold(user.id, hold(`h${i}`, 300)),
      ),
    );
    expect(results.filter(Boolean)).toHaveLength(3);
    expect((await store.findUserById(user.id))?.balance).toBe(100);
    const held = results.flatMap((ok, i) => (ok ? [hold(`h${i}`, 300)] : []));

    const entry = { at: new Date(clock.now), requestId: 'r1', model: 'm' };
    expect(await store.settle(user.id, held[0], 120, entry)).toBe(280);
    // Settling the same hold again changes nothing.
    expect(await store.settle(user.id, held[0], 120, entry)).toBeUndefined();
    // A charge above the hold leaves a debt.
    expect(await store.settle(user.id, held[1], 500, entry)).toBe(80);
    expect(await store.settle(user.id, held[2], 0, entry)).toBe(380);
    const charges = (await store.listLedger(user.id, { limit: 10 })).filter(
      (e) => e.reason === 'request',
    );
    expect(charges.map((e) => e.delta).sort()).toEqual([-120, -500]);
    expect(charges[0]).toMatchObject({ requestId: 'r1', model: 'm' });
    expect(await store.staleHolds(new Date(clock.now + 1), 10)).toEqual([]);

    expect(await store.hold(user.id, hold('big', 381))).toBe(false);
    expect(await store.hold('000000000000000000000000', hold('x', 1))).toBe(
      false,
    );
  });

  it('finds holds older than a cutoff', async () => {
    const user = await store.createUser({
      email: 'o@example.com',
      passwordHash: 'h',
      createdAt: new Date(),
      grant: 1000,
    });
    const old = { id: 'old', amount: 10, at: new Date(clock.now - 60_000) };
    const fresh = { id: 'fresh', amount: 10, at: new Date(clock.now) };
    await store.hold(user.id, old);
    await store.hold(user.id, fresh);
    const stale = await store.staleHolds(new Date(clock.now - 30_000), 10);
    expect(stale).toEqual([{ userId: user.id, hold: old }]);
  });

  it('supports administration: listing, status, password, sessions, credit', async () => {
    const make = (email: string) =>
      store.createUser({
        email,
        passwordHash: 'h',
        createdAt: new Date(),
        grant: 100,
      });
    const ada = await make('ada@example.com');
    const bob = await make('bob@example.org');
    expect((await store.listUsers({ limit: 10 })).map((u) => u.id)).toEqual([
      bob.id,
      ada.id,
    ]);
    expect(
      (await store.listUsers({ limit: 10, email: 'example.org' })).map(
        (u) => u.id,
      ),
    ).toEqual([bob.id]);
    // Filters are substrings, not patterns.
    expect(await store.listUsers({ limit: 10, email: '.*' })).toEqual([]);
    expect(
      (await store.listUsers({ limit: 1, before: bob.id })).map((u) => u.id),
    ).toEqual([ada.id]);

    expect(await store.setUserStatus(ada.id, 'disabled')).toBe(true);
    expect((await store.findUserById(ada.id))?.status).toBe('disabled');
    expect(
      await store.hold(ada.id, { id: 'x', amount: 1, at: new Date() }),
    ).toBe(false);
    expect(await store.setPasswordHash(ada.id, 'new')).toBe(true);
    expect((await store.findUserById(ada.id))?.passwordHash).toBe('new');
    expect(
      await store.setUserStatus('000000000000000000000000', 'active'),
    ).toBe(false);
    expect(await store.setPasswordHash('bad', 'x')).toBe(false);

    const session = (hash: string, userId: string) =>
      store.createSession({
        tokenHash: hash,
        userId,
        createdAt: new Date(clock.now),
        expiresAt: new Date(clock.now + 60_000),
      });
    await session('1'.repeat(64), ada.id);
    await session('2'.repeat(64), bob.id);
    await store.deleteUserSessions(ada.id);
    expect(await store.findSession('1'.repeat(64))).toBeUndefined();
    expect(await store.findSession('2'.repeat(64))).toBeDefined();

    expect(
      await store.adjustBalance(bob.id, -150, { at: new Date(), note: 'fix' }),
    ).toBe(-50);
    const [entry] = await store.listLedger(bob.id, { limit: 1 });
    expect(entry).toMatchObject({
      delta: -150,
      reason: 'admin_adjustment',
      note: 'fix',
      balanceAfter: -50,
    });
    expect(
      await store.adjustBalance('000000000000000000000000', 1, {
        at: new Date(),
      }),
    ).toBeUndefined();
  });

  it('saves, lists, replaces and deletes conversations per user', async () => {
    const ada = await store.createUser({
      email: 'chat-ada@example.com',
      passwordHash: 'h',
      createdAt: new Date(),
      grant: 0,
    });
    const bob = await store.createUser({
      email: 'chat-bob@example.com',
      passwordHash: 'h',
      createdAt: new Date(),
      grant: 0,
    });
    const messages = [
      { role: 'user' as const, content: 'hi' },
      {
        role: 'assistant' as const,
        content: 'hello',
        meta: { model: 'm', inputTokens: 3, outputTokens: 2, costMicros: 7 },
      },
    ];
    const first = await store.saveChat(
      {
        id: 'chat-1',
        userId: ada.id,
        title: 'First',
        model: 'm',
        messages,
        updatedAt: new Date(1000),
      },
      10,
    );
    expect(first).toEqual({
      id: 'chat-1',
      userId: ada.id,
      title: 'First',
      model: 'm',
      messages,
      createdAt: new Date(1000),
      updatedAt: new Date(1000),
    });
    await store.saveChat(
      {
        id: 'chat-2',
        userId: ada.id,
        title: 'Second',
        model: 'm',
        messages: [],
        updatedAt: new Date(2000),
      },
      10,
    );
    // The same id under another user is a different conversation.
    await store.saveChat(
      {
        id: 'chat-1',
        userId: bob.id,
        title: 'Bob',
        model: 'm',
        messages: [],
        updatedAt: new Date(1500),
      },
      10,
    );
    expect((await store.listChats(ada.id, 10)).map((chat) => chat.id)).toEqual([
      'chat-2',
      'chat-1',
    ]);
    expect(await store.listChats(ada.id, 10)).toEqual([
      {
        id: 'chat-2',
        title: 'Second',
        model: 'm',
        createdAt: new Date(2000),
        updatedAt: new Date(2000),
      },
      {
        id: 'chat-1',
        title: 'First',
        model: 'm',
        createdAt: new Date(1000),
        updatedAt: new Date(1000),
      },
    ]);
    expect((await store.findChat(bob.id, 'chat-1'))?.title).toBe('Bob');

    // Replacing keeps createdAt and moves the conversation to the top.
    const replaced = await store.saveChat(
      {
        id: 'chat-1',
        userId: ada.id,
        title: 'First, renamed',
        model: 'other',
        messages: [...messages, { role: 'user', content: 'more' }],
        updatedAt: new Date(3000),
      },
      10,
    );
    expect(replaced.createdAt).toEqual(new Date(1000));
    expect(replaced.messages).toHaveLength(3);
    expect((await store.listChats(ada.id, 10)).map((chat) => chat.id)).toEqual([
      'chat-1',
      'chat-2',
    ]);
    expect(await store.findChat(ada.id, 'chat-1')).toEqual(replaced);

    expect(await store.deleteChat(ada.id, 'chat-1')).toBe(true);
    expect(await store.deleteChat(ada.id, 'chat-1')).toBe(false);
    expect(await store.findChat(ada.id, 'chat-1')).toBeUndefined();
    // Bob's conversation of the same name is untouched.
    expect(await store.findChat(bob.id, 'chat-1')).toBeDefined();
    expect(await store.listChats('not-an-id', 10)).toEqual([]);
    expect(await store.findChat('not-an-id', 'chat-1')).toBeUndefined();
    expect(await store.deleteChat('not-an-id', 'chat-1')).toBe(false);
  });

  it('drops the least recently updated conversations past the cap', async () => {
    const user = await store.createUser({
      email: 'chat-cap@example.com',
      passwordHash: 'h',
      createdAt: new Date(),
      grant: 0,
    });
    for (let i = 1; i <= 5; i++)
      await store.saveChat(
        {
          id: `c${i}`,
          userId: user.id,
          title: `Chat ${i}`,
          model: 'm',
          messages: [],
          updatedAt: new Date(i * 1000),
        },
        3,
      );
    expect((await store.listChats(user.id, 10)).map((chat) => chat.id)).toEqual(
      ['c5', 'c4', 'c3'],
    );
    expect(await store.findChat(user.id, 'c1')).toBeUndefined();
    expect((await store.listChats(user.id, 2)).map((c) => c.id)).toEqual([
      'c5',
      'c4',
    ]);
  });
}
