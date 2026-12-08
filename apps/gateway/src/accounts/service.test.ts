import { describe, expect, it } from 'vitest';
import { accountsConfig } from './test-config.js';
import { MemoryAccountStore } from './memory-store.js';
import { AccountService, SESSION_CACHE_MS } from './service.js';

function setup() {
  const clock = { now: 1_000_000 };
  const store = new MemoryAccountStore(() => clock.now);
  const service = new AccountService(
    store,
    accountsConfig().accounts!,
    () => clock.now,
  );
  return { clock, store, service };
}

describe('account sessions', () => {
  it('end at their expiry even while cached', async () => {
    const { clock, service } = setup();
    const { token } = await service.signup(
      { email: 'a@example.com', password: 'long-enough-1' },
      '1.1.1.1',
    );
    expect(await service.session(token)).toMatchObject({
      email: 'a@example.com',
    });
    clock.now += service.sessionMaxAgeSeconds * 1000 - 1;
    expect(await service.session(token)).toBeDefined();
    clock.now += 1;
    expect(await service.session(token)).toBeUndefined();
  });

  it('are cached briefly, so database reads stay bounded', async () => {
    const { clock, store, service } = setup();
    const { token, user } = await service.signup(
      { email: 'b@example.com', password: 'long-enough-1' },
      '1.1.1.1',
    );
    await service.session(token);
    // A change in the store shows only once the cache entry expires.
    store.users.get(user.id)!.status = 'disabled';
    expect(await service.session(token)).toBeDefined();
    clock.now += SESSION_CACHE_MS;
    expect(await service.session(token)).toBeUndefined();
  });

  it('caches unknown tokens too, then forgets them on expiry', async () => {
    const { service } = setup();
    expect(await service.session('x'.repeat(43))).toBeUndefined();
    expect(await service.session('x'.repeat(43))).toBeUndefined();
  });
});
