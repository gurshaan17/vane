/** Display formatting shared by every view. Missing values render as an em dash. */

export const DASH = '—';

const compact = new Intl.NumberFormat('en', {
  notation: 'compact',
  maximumFractionDigits: 1,
});
const whole = new Intl.NumberFormat('en');

export function count(value: number | null | undefined) {
  if (value === null || value === undefined || !Number.isFinite(value))
    return DASH;
  return Math.abs(value) < 10_000 ? whole.format(value) : compact.format(value);
}

export function ms(value: number | null | undefined) {
  if (value === null || value === undefined || !Number.isFinite(value))
    return DASH;
  if (value < 10)
    return `${Number.isInteger(value) ? value : value.toFixed(1)} ms`;
  if (value < 1000) return `${Math.round(value)} ms`;
  return `${(value / 1000).toFixed(value < 10_000 ? 2 : 1)} s`;
}

/** A ratio in [0, 1] as a percentage. */
export function percent(value: number | null | undefined) {
  if (value === null || value === undefined || !Number.isFinite(value))
    return DASH;
  const pct = value * 100;
  if (pct > 0 && pct < 0.1) return '<0.1%';
  return `${pct.toFixed(pct >= 10 || pct === 0 ? 0 : 1)}%`;
}

export function rate(value: number | null | undefined) {
  if (value === null || value === undefined || !Number.isFinite(value))
    return DASH;
  return value < 10 ? value.toFixed(value === 0 ? 0 : 2) : count(value);
}

export function bytes(value: number | null | undefined) {
  if (value === null || value === undefined || !Number.isFinite(value))
    return DASH;
  const units = ['B', 'KB', 'MB', 'GB'];
  let scaled = value;
  let unit = 0;
  while (scaled >= 1024 && unit < units.length - 1) {
    scaled /= 1024;
    unit++;
  }
  return `${unit === 0 ? scaled : scaled.toFixed(1)} ${units[unit]}`;
}

/** A span such as uptime, at the two largest units. */
export function duration(milliseconds: number) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  const d = Math.floor(seconds / 86_400);
  const h = Math.floor((seconds % 86_400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${s}s`;
  return `${s}s`;
}

export function ago(at: number | undefined, now: number) {
  if (at === undefined) return 'never';
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  return seconds < 2 ? 'just now' : `${duration(seconds * 1000)} ago`;
}

export function clock(at: number) {
  return new Date(at).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

/** Round axis ticks from zero to a clean maximum covering `max`. */
export function niceTicks(max: number, target = 4): number[] {
  if (!Number.isFinite(max) || max <= 0) return [0, 1];
  const raw = max / target;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const step =
    [1, 2, 2.5, 5, 10].map((f) => f * magnitude).find((s) => s >= raw) ??
    10 * magnitude;
  const ticks: number[] = [];
  for (let tick = 0; tick < max + step * 1e-9; tick += step)
    ticks.push(Number(tick.toPrecision(12)));
  if (ticks[ticks.length - 1] < max)
    ticks.push(Number((ticks[ticks.length - 1] + step).toPrecision(12)));
  return ticks;
}
