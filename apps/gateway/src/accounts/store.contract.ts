import { beforeEach, expect, it } from 'vitest';
import { EmailTakenError, type AccountStore } from './store.js';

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
}
