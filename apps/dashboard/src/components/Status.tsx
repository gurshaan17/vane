import type { Level } from './connection.js';

export type StatusLevel = 'good' | Level;

const ICON: Record<StatusLevel, string> = {
  good: '✓',
  info: 'i',
  warning: '!',
  critical: '×',
};

/** A status is never color alone: icon, color and a text label together. */
export function StatusIcon({ level }: { level: StatusLevel }) {
  return (
    <span className={`status-icon status-${level}`} aria-hidden="true">
      {ICON[level]}
    </span>
  );
}

export function StatusLabel({
  level,
  children,
}: {
  level: StatusLevel;
  children: string;
}) {
  return (
    <span className="status-label">
      <StatusIcon level={level} />
      {children}
    </span>
  );
}
