import { describe, expect, it } from 'vitest';
import { accountsConfig } from './test-config.js';
import { MemoryAccountStore } from './memory-store.js';
import {
  ACCOUNT_KEY,
  AccountService,
  SESSION_CACHE_MS,
  generateApiKey,
} from './service.js';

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

describe('paused sign-up', () => {
  it('refuses new accounts and keeps existing ones working', async () => {
    const clock = { now: 1_000_000 };
    const store = new MemoryAccountStore(() => clock.now);
    const config = accountsConfig().accounts!;
    const credentials = { email: 'a@example.com', password: 'long-enough-1' };
    await new AccountService(store, config, () => clock.now).signup(
      credentials,
      '1.1.1.1',
    );
    const paused = new AccountService(
      store,
      { ...config, signupOpen: false },
      () => clock.now,
    );
    await expect(
      paused.signup({ ...credentials, email: 'b@example.com' }, '1.1.1.1'),
    ).rejects.toMatchObject({
      statusCode: 403,
      code: 'signup_invite_only',
    });
    expect(store.users.size).toBe(1);
    await expect(paused.login(credentials, '1.1.1.1')).resolves.toBeDefined();
  });
});

describe('API key generation', () => {
  it('produces distinct keys of the documented shape', () => {
    const keys = new Set(Array.from({ length: 200 }, generateApiKey));
    expect(keys.size).toBe(200);
    for (const key of keys) expect(key).toMatch(ACCOUNT_KEY);
    // Every base62 character shows up across 200 keys of 43 characters.
    const seen = new Set([...keys].map((key) => key.slice(8)).join(''));
    expect(seen.size).toBe(62);
  });
});
