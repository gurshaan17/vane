import { describe, expect, it } from 'vitest';
import { costMicros, perMillion, usd } from './money.js';

describe('money formatting', () => {
  it('shows balances and small costs readably', () => {
    expect(usd(1_000_000)).toBe('$1.00');
    expect(usd(12_345_678)).toBe('$12.3456');
    expect(usd(1_250_000_000)).toBe('$1,250.00');
    expect(usd(999_095)).toBe('$0.999');
    expect(usd(999_981)).toBe('$0.9999');
    expect(usd(500_000)).toBe('$0.50');
    expect(usd(10_000)).toBe('$0.01');
    expect(usd(330)).toBe('$0.000330');
    expect(usd(0)).toBe('$0.00');
    expect(usd(-4_200)).toBe('-$0.004200');
    expect(usd(-2_500_000)).toBe('-$2.50');
    expect(usd(undefined)).toBe('—');
  });
  it('shows per-million prices without trailing noise', () => {
    expect(perMillion(0.33)).toBe('$0.33');
    expect(perMillion(4.125)).toBe('$4.125');
    expect(perMillion(1.452)).toBe('$1.452');
    expect(perMillion(22)).toBe('$22');
    expect(perMillion(16.5)).toBe('$16.5');
    expect(perMillion(0)).toBe('$0');
    expect(perMillion(0.275)).toBe('$0.275');
  });
  it('computes request cost like the gateway', () => {
    // 7 in and 6 out at $0.33 and $2.75 per million: 18.81 µ$, rounded up.
    expect(
      costMicros({ input_per_1m_usd: 0.33, output_per_1m_usd: 2.75 }, 7, 6),
    ).toBe(19);
  });
});
