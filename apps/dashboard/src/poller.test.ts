import { afterEach, describe, expect, it, vi } from 'vitest';
import { History, Poller, type PollState } from './poller.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('Poller', () => {
  it('polls without overlap and marks failures and overdue data stale', async () => {
    vi.useFakeTimers();
    let now = 0;
    const states: Array<PollState<number>> = [];
    let calls = 0;
    let fail = false;
    const poller = new Poller<number>(
      async () => {
        calls++;
        if (fail) throw new Error('offline');
        return calls;
      },
      (state) => states.push(state),
      { intervalMs: 1000, now: () => now },
    );
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(states.at(-1)).toEqual({
      data: 1,
      updatedAt: 0,
      loading: false,
      stale: false,
    });
    now = 1000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(states.at(-1)?.data).toBe(2);
    fail = true;
    now = 2000;
    await vi.advanceTimersByTimeAsync(1000);
    // The last good data stays visible, marked stale with the error.
    expect(states.at(-1)).toMatchObject({
      data: 2,
      updatedAt: 1000,
      stale: true,
    });
    expect(states.at(-1)?.error?.message).toBe('offline');
    fail = false;
    now = 3000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(states.at(-1)).toMatchObject({ data: 4, stale: false });
    expect(states.at(-1)?.error).toBeUndefined();
    poller.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toBe(4);
  });

  it('aborts the request in flight on stop and ignores its result', async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    let finish!: (value: number) => void;
    const onChange = vi.fn();
    const poller = new Poller<number>(
      (signal) => {
        signals.push(signal);
        return new Promise((resolve) => (finish = resolve));
      },
      onChange,
      { intervalMs: 1000 },
    );
    poller.start();
    poller.stop();
    expect(signals[0].aborted).toBe(true);
    finish(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(onChange).not.toHaveBeenCalled();
    expect(signals).toHaveLength(1);
  });

  it('refresh cancels the pending wait and polls immediately', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const poller = new Poller<number>(
      async () => ++calls,
      () => {},
      {
        intervalMs: 10_000,
      },
    );
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    poller.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(2);
    poller.stop();
  });
});

describe('History', () => {
  it('keeps the newest samples and skips repeats', () => {
    const history = new History<{ at: number }>(3);
    for (const at of [1, 2, 2, 3, 4]) history.push({ at });
    expect(history.samples.map((sample) => sample.at)).toEqual([2, 3, 4]);
  });
});
