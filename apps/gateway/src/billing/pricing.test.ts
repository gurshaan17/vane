import { describe, expect, it } from 'vitest';
import {
  accountPrice,
  blendedCostPer1k,
  chargeMicros,
  pricedModels,
} from './pricing.js';
import type { ModelSpec } from '@gateway/shared';

const spec = (id: string, extra: Partial<ModelSpec> = {}): ModelSpec => ({
  id,
  aliases: [],
  capabilities: ['chat'],
  contextWindow: 1000,
  qualitySource: 'placeholder',
  quality: {},
  baseline: { ttftMs: 1, tokensPerSec: 1 },
  ...extra,
});

describe('pricing', () => {
  it('charges list price plus markup in whole micro-dollars, rounding up', () => {
    const price = { inputPer1M: 0.3, outputPer1M: 2.5 };
    // 1000 × 0.3 + 0 = 300 µ$, plus 10% = 330 µ$ exactly (no float creep to 331).
    expect(chargeMicros(price, 0.1, 1000, 0)).toBe(330);
    // 1 × 0.3 × 1.1 = 0.33 µ$ rounds up to 1.
    expect(chargeMicros(price, 0.1, 1, 0)).toBe(1);
    expect(chargeMicros(price, 0.1, 0, 0)).toBe(0);
    // A million in and out at $0.30 / $2.50: $2.80, plus 10% = $3.08.
    expect(chargeMicros(price, 0.1, 1e6, 1e6)).toBe(3_080_000);
    expect(chargeMicros(price, 0, 1e6, 1e6)).toBe(2_800_000);
  });

  it('shows account prices with the markup and no float noise', () => {
    expect(accountPrice({ inputPer1M: 0.3, outputPer1M: 2.5 }, 0.1)).toEqual({
      inputPer1M: 0.33,
      outputPer1M: 2.75,
    });
  });

  it('offers accounts only priced models and blends a selector cost', () => {
    const models = [
      spec('a', { pricing: { inputPer1M: 1, outputPer1M: 3 } }),
      spec('b'),
      spec('c', {
        costPer1kTokens: 0.5,
        pricing: { inputPer1M: 0, outputPer1M: 0 },
      }),
    ];
    expect([...pricedModels(models)]).toEqual(['a', 'c']);
    expect(blendedCostPer1k(models[0])).toBe(0.002);
    expect(blendedCostPer1k(models[1])).toBeUndefined();
    expect(blendedCostPer1k(models[2])).toBe(0.5);
  });
});
