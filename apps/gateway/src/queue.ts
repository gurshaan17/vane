import { GatewayError } from './errors.js';

export class QueueTimeoutError extends Error {
  /**
   * True when the request deadline, not the queue limit, ended the wait.
   * Timers can fire a millisecond before Date.now() reaches the deadline, so
   * callers must use this rather than re-reading the clock.
   */
  constructor(readonly deadlineReached = false) {
    super('Dispatch queue wait timed out');
  }
}

interface Waiter {
  resolve(): void;
  reject(error: unknown): void;
}

interface Channel {
  tickets: QueueTicket[];
  signals: number;
}

/**
 * Bounded per-model FIFO. Only the head is woken, and each wake consumes one
 * capacity/availability notification, so a freed slot cannot be claimed out of order.
 */
export class DispatchQueue {
  private readonly channels = new Map<string, Channel>();
  private stopped = false;

  constructor(
    private readonly maxQueue: number,
    private readonly queueTimeoutMs: number,
  ) {}

  /** Waiting requests per model, for the queue-depth gauge. */
  depths() {
    return new Map(
      [...this.channels].map(([model, channel]) => [
        model,
        channel.tickets.length,
      ]),
    );
  }

  isFull(model: string) {
    return (this.channels.get(model)?.tickets.length ?? 0) >= this.maxQueue;
  }

  enqueue(model: string, signal: AbortSignal, deadlineAt: number) {
    if (this.stopped)
      throw new GatewayError(
        503,
        'no_healthy_worker',
        'Gateway is shutting down',
        'server_error',
      );
    signal.throwIfAborted();
    if (this.isFull(model))
      throw new GatewayError(
        503,
        'gateway_overloaded',
        'Dispatch queue is full',
        'server_error',
      );
    let channel = this.channels.get(model);
    if (!channel) {
      channel = { tickets: [], signals: 0 };
      this.channels.set(model, channel);
    }
    const ticket = new QueueTicket(
      this,
      channel,
      model,
      signal,
      deadlineAt,
      this.queueTimeoutMs,
    );
    channel.tickets.push(ticket);
    return ticket;
  }

  notify(model: string) {
    if (this.stopped) return;
    const channel = this.channels.get(model);
    if (!channel?.tickets.length) return;
    channel.signals = Math.min(channel.signals + 1, channel.tickets.length);
    this.wake(channel);
  }

  detach(ticket: QueueTicket) {
    const channel = this.channels.get(ticket.model);
    if (!channel) return;
    const index = channel.tickets.indexOf(ticket);
    if (index < 0) return;
    const wasHead = index === 0;
    channel.tickets.splice(index, 1);
    if (!channel.tickets.length) {
      this.channels.delete(ticket.model);
      return;
    }
    channel.signals = Math.min(channel.signals, channel.tickets.length);
    if (wasHead) this.wake(channel);
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    for (const channel of [...this.channels.values()])
      for (const ticket of [...channel.tickets])
        ticket.fail(
          new GatewayError(
            503,
            'no_healthy_worker',
            'Gateway is shutting down',
            'server_error',
          ),
        );
    this.channels.clear();
  }

  private wake(channel: Channel) {
    const head = channel.tickets[0];
    if (!head || !head.isWaiting() || channel.signals < 1) return;
    channel.signals--;
    head.wake();
  }
}

export class QueueTicket {
  private waiter?: Waiter;
  private failure?: unknown;
  private closed = false;
  private readonly timer: NodeJS.Timeout;
  private readonly onAbort: () => void;

  constructor(
    private readonly queue: DispatchQueue,
    private readonly channel: Channel,
    readonly model: string,
    private readonly signal: AbortSignal,
    deadlineAt: number,
    queueTimeoutMs: number,
  ) {
    const queueLimitAt = Date.now() + queueTimeoutMs;
    const timeoutAt = Math.min(queueLimitAt, deadlineAt);
    this.timer = setTimeout(
      () => this.fail(new QueueTimeoutError(deadlineAt <= queueLimitAt)),
      Math.max(0, timeoutAt - Date.now()),
    );
    this.timer.unref();
    this.onAbort = () => this.fail(this.signal.reason);
    this.signal.addEventListener('abort', this.onAbort, { once: true });
  }

  isWaiting() {
    return this.waiter !== undefined;
  }

  wait(): Promise<void> {
    if (this.failure !== undefined) return Promise.reject(this.failure);
    if (this.closed)
      return Promise.reject(new Error('Dispatch queue ticket is closed'));
    if (this.channel.tickets[0] === this && this.channel.signals > 0) {
      this.channel.signals--;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      this.waiter = { resolve, reject };
    });
  }

  wake() {
    const waiter = this.waiter;
    this.waiter = undefined;
    waiter?.resolve();
  }

  fail(error: unknown) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.signal.removeEventListener('abort', this.onAbort);
    this.queue.detach(this);
    const waiter = this.waiter;
    this.waiter = undefined;
    if (waiter) waiter.reject(error);
    else this.failure = error;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.signal.removeEventListener('abort', this.onAbort);
    this.queue.detach(this);
  }
}
