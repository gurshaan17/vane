export interface PollState<T> {
  data?: T;
  error?: Error;
  /** Wall-clock time of the last successful response. */
  updatedAt?: number;
  /** True when the data shown is not current: the last poll failed or is overdue. */
  stale: boolean;
  /** True until the first poll settles. */
  loading: boolean;
}

export interface PollerOptions {
  intervalMs: number;
  /** Data older than this is stale even without an error. Default: 3 intervals. */
  staleAfterMs?: number;
  now?: () => number;
}

/**
 * Polls one resource without overlap: the next request starts an interval
 * after the previous one settles. Each request has its own AbortController,
 * and stop() aborts the one in flight and clears the timer.
 */
export class Poller<T> {
  private state: PollState<T> = { stale: false, loading: true };
  private timer?: ReturnType<typeof setTimeout>;
  private controller?: AbortController;
  private running = false;
  private readonly now: () => number;
  private readonly staleAfterMs: number;

  constructor(
    private readonly fetcher: (signal: AbortSignal) => Promise<T>,
    private readonly onChange: (state: PollState<T>) => void,
    private readonly options: PollerOptions,
  ) {
    this.now = options.now ?? Date.now;
    this.staleAfterMs = options.staleAfterMs ?? options.intervalMs * 3;
  }

  get current() {
    return this.state;
  }

  start() {
    if (this.running) return;
    this.running = true;
    void this.tick();
  }

  stop() {
    this.running = false;
    clearTimeout(this.timer);
    this.controller?.abort();
    this.controller = undefined;
  }

  /** Poll now instead of waiting for the timer. */
  refresh() {
    if (!this.running) return;
    clearTimeout(this.timer);
    this.controller?.abort();
    void this.tick();
  }

  private emit(next: Omit<PollState<T>, 'stale'>) {
    const stale =
      next.error !== undefined ||
      (next.updatedAt !== undefined &&
        this.now() - next.updatedAt > this.staleAfterMs);
    this.state = { ...next, stale };
    this.onChange(this.state);
  }

  private async tick() {
    const controller = new AbortController();
    this.controller = controller;
    try {
      const data = await this.fetcher(controller.signal);
      if (controller.signal.aborted) return;
      this.emit({ data, updatedAt: this.now(), loading: false });
    } catch (error) {
      if (controller.signal.aborted) return;
      this.emit({
        data: this.state.data,
        updatedAt: this.state.updatedAt,
        error: error instanceof Error ? error : new Error(String(error)),
        loading: false,
      });
    }
    if (this.controller === controller) this.controller = undefined;
    if (this.running)
      this.timer = setTimeout(() => void this.tick(), this.options.intervalMs);
  }
}

/** Fixed-capacity history of samples, oldest first. */
export class History<T extends { at: number }> {
  private items: T[] = [];

  constructor(readonly capacity: number) {}

  /** Append a sample; repeats of the latest timestamp are ignored. */
  push(sample: T) {
    if (this.items.at(-1)?.at === sample.at) return false;
    this.items.push(sample);
    if (this.items.length > this.capacity)
      this.items.splice(0, this.items.length - this.capacity);
    return true;
  }

  get samples(): readonly T[] {
    return this.items;
  }

  clear() {
    this.items = [];
  }
}
