import type { ModelSpec } from '@gateway/shared';

/**
 * Money is counted in whole micro-dollars (1 = $0.000001), so balances never
 * collect floating-point error. A price in USD per million tokens is then
 * exactly micro-dollars per token.
 */
export const MICROS_PER_USD = 1_000_000;

export type Pricing = NonNullable<ModelSpec['pricing']>;

/** Price per million tokens after markup, as shown to accounts. */
export function accountPrice(pricing: Pricing, markup: number): Pricing {
  const scale = (value: number) =>
    // Rounded to 1e-6 USD so displayed prices do not show float noise.
    Math.round(value * (1 + markup) * 1e6) / 1e6;
  return {
    inputPer1M: scale(pricing.inputPer1M),
    outputPer1M: scale(pricing.outputPer1M),
  };
}

/**
 * The charge for one request in micro-dollars, rounded up so the operator
 * never undercharges a fraction of a micro-dollar.
 */
export function chargeMicros(
  pricing: Pricing,
  markup: number,
  inputTokens: number,
  outputTokens: number,
) {
  const raw =
    (inputTokens * pricing.inputPer1M + outputTokens * pricing.outputPer1M) *
    (1 + markup);
  // Round away float noise first: 330.00000000000006 must not become 331.
  return Math.ceil(Math.round(raw * 1e6) / 1e6);
}

/** Blended USD per 1k tokens for the auto selector, when no cost is configured. */
export function blendedCostPer1k(model: ModelSpec) {
  if (model.costPer1kTokens !== undefined) return model.costPer1kTokens;
  if (!model.pricing) return undefined;
  return (model.pricing.inputPer1M + model.pricing.outputPer1M) / 2 / 1000;
}

/** Models accounts may use: those with a price. */
export function pricedModels(models: readonly ModelSpec[]) {
  return new Set(
    models.filter((model) => model.pricing).map((model) => model.id),
  );
}

export const usd = (micros: number) => micros / MICROS_PER_USD;
