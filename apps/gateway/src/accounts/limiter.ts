/**
 * Fixed-window attempt counters, kept in memory per gateway instance. Used for
 * sign-up and login throttling, where windows are minutes to hours long.
 */
export class AttemptLimiter {
  private readonly windows = new Map<
    string,
    { count: number; resetAt: number }
  >();

  constructor(
    private readonly maxEntries = 100_000,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Count one attempt. Returns 0 when allowed, otherwise the milliseconds
   * until the window resets. A rejected attempt is not counted.
   */
  hit(key: string, limit: number, windowMs: number): number {
    const now = this.now();
    let entry = this.windows.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      this.windows.delete(key);
      this.windows.set(key, entry);
      this.evict(now);
    }
    if (entry.count >= limit) return entry.resetAt - now;
    entry.count++;
    return 0;
  }

  /** Milliseconds until the key may try again; 0 when it may now. */
  blocked(key: string, limit: number): number {
    const now = this.now();
    const entry = this.windows.get(key);
    return entry && entry.resetAt > now && entry.count >= limit
      ? entry.resetAt - now
      : 0;
  }

  reset(key: string) {
    this.windows.delete(key);
  }

  /** Drop expired windows, then the oldest ones, to stay within maxEntries. */
  private evict(now: number) {
    if (this.windows.size <= this.maxEntries) return;
    for (const [key, entry] of this.windows) {
      if (this.windows.size <= this.maxEntries) return;
      if (entry.resetAt <= now) this.windows.delete(key);
    }
    for (const key of this.windows.keys()) {
      if (this.windows.size <= this.maxEntries) return;
      this.windows.delete(key);
    }
  }
}
