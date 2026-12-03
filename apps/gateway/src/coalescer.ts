/**
 * Shares one upstream execution between identical in-flight requests.
 *
 * The execution owns its own abort controller, so it can outlive the client that
 * started it. Waiters are reference counted: a waiter that aborts (disconnect or
 * its own deadline) leaves alone, and the shared work is aborted only when the
 * last waiter has gone. The execution is bounded by the deadline of the request
 * that started it; later followers never extend it.
 */
export interface SharedExecution<R> {
  readonly signal: AbortSignal;
  /** Tell every current and future waiter how the execution was routed. */
  publish(route: R): void;
}

interface Waiter<T, R> {
  signal: AbortSignal;
  onAbort: () => void;
  onRoute?: (route: R) => void;
  resolve: (result: { value: T; coalesced: boolean }) => void;
  reject: (error: unknown) => void;
  coalesced: boolean;
}

interface Execution<T, R> {
  controller: AbortController;
  waiters: Set<Waiter<T, R>>;
  route?: R;
  timer?: NodeJS.Timeout;
}

export class Coalescer<T, R = unknown> {
  private executions = new Map<string, Execution<T, R>>();
  private joined = 0;

  constructor(private readonly timeoutReason: () => unknown) {}

  /** In-flight shared executions. */
  get size() {
    return this.executions.size;
  }

  /** Total followers that joined an existing execution. */
  get coalescedCount() {
    return this.joined;
  }

  /** Waiters currently attached across all executions. */
  get waiters() {
    let count = 0;
    for (const execution of this.executions.values())
      count += execution.waiters.size;
    return count;
  }

  run(
    key: string,
    signal: AbortSignal,
    deadlineAt: number,
    start: (execution: SharedExecution<R>) => Promise<T>,
    onRoute?: (route: R) => void,
  ): Promise<{ value: T; coalesced: boolean }> {
    signal.throwIfAborted();
    let execution = this.executions.get(key);
    const coalesced = execution !== undefined;
    if (!execution) {
      execution = { controller: new AbortController(), waiters: new Set() };
      this.executions.set(key, execution);
    } else this.joined++;
    const current = execution;
    const promise = new Promise<{ value: T; coalesced: boolean }>(
      (resolve, reject) => {
        const waiter: Waiter<T, R> = {
          signal,
          onRoute,
          resolve,
          reject,
          coalesced,
          onAbort: () => {
            if (!current.waiters.delete(waiter)) return;
            reject(signal.reason);
            if (current.waiters.size === 0)
              this.abandon(key, current, signal.reason);
          },
        };
        current.waiters.add(waiter);
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      },
    );
    if (current.route !== undefined) onRoute?.(current.route);
    if (!coalesced) {
      const remaining = deadlineAt - Date.now();
      current.timer = setTimeout(
        () => current.controller.abort(this.timeoutReason()),
        Math.max(0, Math.min(remaining, 2147483647)),
      );
      current.timer.unref();
      let started: Promise<T>;
      try {
        started = start({
          signal: current.controller.signal,
          publish: (route) => {
            current.route = route;
            for (const waiter of current.waiters) waiter.onRoute?.(route);
          },
        });
      } catch (error) {
        started = Promise.reject(error);
      }
      started.then(
        (value) =>
          this.settle(key, current, (waiter) =>
            waiter.resolve({ value, coalesced: waiter.coalesced }),
          ),
        (error) => this.settle(key, current, (waiter) => waiter.reject(error)),
      );
    }
    return promise;
  }

  /** Abort every shared execution, for example at shutdown. */
  close(reason: unknown) {
    for (const [key, execution] of this.executions)
      this.abandon(key, execution, reason);
  }

  private detach(key: string, execution: Execution<T, R>) {
    clearTimeout(execution.timer);
    if (this.executions.get(key) === execution) this.executions.delete(key);
  }

  private abandon(key: string, execution: Execution<T, R>, reason: unknown) {
    this.detach(key, execution);
    execution.controller.abort(reason);
  }

  private settle(
    key: string,
    execution: Execution<T, R>,
    deliver: (waiter: Waiter<T, R>) => void,
  ) {
    this.detach(key, execution);
    for (const waiter of execution.waiters) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
      deliver(waiter);
    }
    execution.waiters.clear();
  }
}
