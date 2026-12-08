import { describe, expect, it, vi } from 'vitest';
import { MemoryAccountStore } from '../accounts/memory-store.js';
import type { Principal } from '../auth.js';
import { BillingService, maxPricing, meteredUsage } from './service.js';

async function setup() {
  const clock = { now: 1_000_000 };
  const store = new MemoryAccountStore(() => clock.now);
  const user = await store.createUser({
    email: 'a@example.com',
    passwordHash: 'h',
    createdAt: new Date(),
    grant: 10_000,
  });
  const log = { error: vi.fn(), warn: vi.fn() };
  const billing = new BillingService(store, log, 600_000, () => clock.now);
  const principal: Principal = {
    keyId: `user:${user.id}`,
    roles: new Set(['client']),
    account: { userId: user.id, email: user.email, via: 'session' },
  };
  // The stored record, so balance reads are live.
  return {
    clock,
    store,
    user: store.users.get(user.id)!,
    log,
    billing,
    principal,
  };
}

describe('billing service', () => {
  it('uses a fresh hold id per request, whatever the request id', async () => {
    const { billing, principal } = await setup();
    const a = await billing.hold(principal, 100);
    const b = await billing.hold(principal, 100);
    expect(a.id).not.toBe(b.id);
    expect(a.amount).toBe(100);
    // Holds are at least one micro-dollar.
    expect((await billing.hold(principal, 0.2)).amount).toBe(1);
  });

  it('retries a failed settlement, then gives up and logs', async () => {
    const { billing, principal, store, user, log } = await setup();
    const hold = await billing.hold(principal, 100);
    const settle = store.settle.bind(store);
    let failures = 1;
    store.settle = async (...args) => {
      if (failures-- > 0) throw new Error('blip');
      return settle(...args);
    };
    await billing.settle(principal, hold, 40, { requestId: 'r' });
    expect(user.balance).toBe(10_000 - 40);
    store.settle = async () => {
      throw new Error('down');
    };
    const second = await billing.hold(principal, 100);
    await billing.settle(principal, second, 40, { requestId: 'r2' });
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: 'r2', charge: 40 }),
      'credit settlement failed',
    );
  });

  it('returns abandoned holds uncharged', async () => {
    const { billing, principal, user, clock } = await setup();
    await billing.hold(principal, 500);
    expect(user.balance).toBe(9_500);
    expect(await billing.sweep()).toBe(0);
    clock.now += 600_001;
    expect(await billing.sweep()).toBe(1);
    expect(user.balance).toBe(10_000);
  });

  it('maps usage to billable tokens', () => {
    expect(meteredUsage(undefined)).toBeUndefined();
    expect(meteredUsage({ completion_tokens: 3 })).toBeUndefined();
    expect(meteredUsage({ prompt_tokens: 5, completion_tokens: 3 })).toEqual({
      inputTokens: 5,
      outputTokens: 3,
    });
    expect(
      meteredUsage({
        prompt_tokens: 5,
        completion_tokens: 3,
        total_tokens: 20,
      }),
    ).toEqual({ inputTokens: 5, outputTokens: 15 });
    expect(meteredUsage({ prompt_tokens: 5, total_tokens: 5 })).toEqual({
      inputTokens: 5,
      outputTokens: 0,
    });
    expect(
      meteredUsage({ prompt_tokens: -1, completion_tokens: 3 }),
    ).toBeUndefined();
  });

  it('takes the highest prices among priced models', () => {
    const spec = (pricing?: { inputPer1M: number; outputPer1M: number }) =>
      ({ pricing }) as never;
    expect(maxPricing([])).toBeUndefined();
    expect(maxPricing([spec(), spec()])).toBeUndefined();
    expect(
      maxPricing([
        spec({ inputPer1M: 1, outputPer1M: 9 }),
        spec(),
        spec({ inputPer1M: 3, outputPer1M: 2 }),
      ]),
    ).toEqual({ inputPer1M: 3, outputPer1M: 9 });
  });
});
