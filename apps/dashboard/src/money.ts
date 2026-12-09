/**
 * Money arrives from the gateway in whole micro-dollars (1,000,000 = $1).
 * Amounts of a cent or more show up to four decimals, truncated rather than
 * rounded so a balance never reads higher than it is, with trailing zeros
 * trimmed to cents. Smaller amounts, such as one request's cost, show all six.
 */
export function usd(micros: number | null | undefined) {
  if (micros === null || micros === undefined || !Number.isFinite(micros))
    return '—';
  const sign = micros < 0 ? '-' : '';
  const abs = Math.abs(Math.trunc(micros));
  if (abs === 0) return '$0.00';
  if (abs < 10_000) return `${sign}$${(abs / 1_000_000).toFixed(6)}`;
  const dollars = Math.floor(abs / 1_000_000);
  const fraction = String(Math.floor((abs % 1_000_000) / 100))
    .padStart(4, '0')
    .replace(/0+$/, '')
    .padEnd(2, '0');
  return `${sign}$${dollars.toLocaleString('en')}.${fraction}`;
}

/** A price per million tokens, e.g. "$0.33". */
export function perMillion(dollars: number) {
  if (dollars > 0 && dollars < 0.01) return `$${dollars.toPrecision(2)}`;
  // Exact: catalog prices carry at most three decimals ($4.125, $1.452).
  return `$${Number(dollars.toFixed(3))}`;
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
