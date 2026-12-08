const day = new Intl.DateTimeFormat(undefined, {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
});
const dayTime = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

/** A calendar date, e.g. "Dec 9, 2026". */
export const date = (iso: string) => day.format(new Date(iso));
/** A date and time, e.g. "Dec 9, 14:05". */
export const dateTime = (iso: string) => dayTime.format(new Date(iso));

/** "just now", "5 min ago", "3 h ago", or a date once older than a week. */
export function since(iso: string | null, now = Date.now()) {
  if (!iso) return 'Never';
  const seconds = Math.max(0, (now - Date.parse(iso)) / 1000);
  if (seconds < 60) return 'Just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)} h ago`;
  if (seconds < 7 * 86_400) return `${Math.floor(seconds / 86_400)} d ago`;
  return date(iso);
}
