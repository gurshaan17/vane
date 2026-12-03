import { Sparkline } from '../charts/Sparkline.js';
import { StatusLabel, type StatusLevel } from './Status.js';

export function StatTile({
  label,
  value,
  note,
  trend,
  status,
}: {
  label: string;
  value: string;
  /** What the value covers, e.g. "p95, last 60 s". */
  note?: string;
  trend?: ReadonlyArray<number | null>;
  status?: { level: StatusLevel; text: string };
}) {
  return (
    <section className="tile" aria-label={label}>
      <h3 className="tile-label">{label}</h3>
      <p className="tile-value">{value}</p>
      {note && <p className="tile-note">{note}</p>}
      {status && <StatusLabel level={status.level}>{status.text}</StatusLabel>}
      {trend && trend.length > 1 && <Sparkline values={trend} />}
    </section>
  );
}
