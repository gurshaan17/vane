import { describe as suite, expect, it } from 'vitest';
import type { UsageEntry } from '@gateway/shared';
import { describe } from './UsagePage.js';

const entry = (fields: Partial<UsageEntry>): UsageEntry => ({
  id: '1',
  at: '2026-12-09T00:00:00Z',
  reason: 'request',
  deltaMicros: -1,
  balanceAfterMicros: 0,
  ...fields,
});

suite('usage descriptions', () => {
  it('names each kind of ledger entry', () => {
    expect(describe(entry({ reason: 'signup_grant' }))).toBe(
      'Free credit for signing up',
    );
    expect(describe(entry({ model: 'gemini/gemini-3.6-flash' }))).toBe(
      'Request · gemini-3.6-flash',
    );
    expect(
      describe(entry({ reason: 'admin_adjustment', note: 'Thanks!' })),
    ).toBe('Adjustment: Thanks!');
    expect(describe(entry({ reason: 'admin_adjustment' }))).toBe('Adjustment');
  });
});
