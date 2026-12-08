/**
 * Money arrives from the gateway in whole micro-dollars (1,000,000 = $1).
 * Balances show cents once they are large enough; small amounts, such as a
 * single request's cost, show enough digits to be non-zero.
 */
export function usd(micros: number | null | undefined) {
  if (micros === null || micros === undefined || !Number.isFinite(micros))
    return '—';
  const value = micros / 1_000_000;
  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  const digits = abs >= 1 ? 2 : abs >= 0.01 ? 4 : abs === 0 ? 2 : 6;
  return `${sign}$${abs.toFixed(digits)}`;
}

/** A price per million tokens, e.g. "$0.33". */
export function perMillion(dollars: number) {
  if (dollars > 0 && dollars < 0.01) return `$${dollars.toPrecision(2)}`;
  return `$${Number(dollars.toFixed(dollars < 1 ? 3 : 2))}`;
}

/** Cost in micro-dollars of a request at per-million prices, rounded up. */
export function costMicros(
  pricing: { input_per_1m_usd: number; output_per_1m_usd: number },
  inputTokens: number,
  outputTokens: number,
) {
  return Math.ceil(
    Math.round(
      (inputTokens * pricing.input_per_1m_usd +
        outputTokens * pricing.output_per_1m_usd) *
        1e6,
    ) / 1e6,
  );
}
