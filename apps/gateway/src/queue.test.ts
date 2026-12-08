import { afterEach, expect, it, vi } from 'vitest';
import { GatewayError } from './errors.js';
import { DispatchQueue, QueueTimeoutError } from './queue.js';

afterEach(() => vi.useRealTimers());

function deadline(ms = 60000) {
  return Date.now() + ms;
}
function threw(action: () => void) {
  try {
    action();
  } catch (error) {
    return error;
  }
  throw new Error('Expected the action to throw');
}

it('wakes only the head once per notification and preserves FIFO order', async () => {
  const queue = new DispatchQueue(10, 5000);
  const signal = new AbortController().signal;
  const order: string[] = [];
  const first = queue.enqueue('m', signal, deadline());
  const second = queue.enqueue('m', signal, deadline());
  const firstWait = first.wait().then(() => order.push('first'));
  const secondWait = second.wait().then(() => order.push('second'));
  queue.notify('m');
  await firstWait;
  expect(order).toEqual(['first']);
  expect(second.isWaiting()).toBe(true);
  first.close();
  queue.notify('m');
  await secondWait;
  expect(order).toEqual(['first', 'second']);
  second.close();
  expect(second.isWaiting()).toBe(false);
});

it('times out a waiter after the queue timeout', async () => {
  vi.useFakeTimers();
  const queue = new DispatchQueue(10, 500);
  const ticket = queue.enqueue(
    'm',
    new AbortController().signal,
    deadline(60000),
  );
  const rejected = expect(ticket.wait()).rejects.toBeInstanceOf(
    QueueTimeoutError,
  );
  await vi.advanceTimersByTimeAsync(500);
  await rejected;
  ticket.close();
});

it('says whether the deadline or the queue limit ended the wait', async () => {
  vi.useFakeTimers();
  const queue = new DispatchQueue(10, 500);
  const signal = new AbortController().signal;
  const byDeadline = queue.enqueue('m', signal, deadline(100));
  const byLimit = queue.enqueue('m', signal, deadline(60000));
  const reasons = Promise.all(
    [byDeadline, byLimit].map((ticket) =>
      ticket.wait().catch((error: QueueTimeoutError) => error.deadlineReached),
    ),
  );
  await vi.advanceTimersByTimeAsync(500);
  // Callers rely on this flag: the timer may fire before Date.now() hits the deadline.
  expect(await reasons).toEqual([true, false]);
  byDeadline.close();
  byLimit.close();
});

it('never waits past the request deadline', async () => {
  vi.useFakeTimers();
  const queue = new DispatchQueue(10, 60000);
  const ticket = queue.enqueue(
    'm',
    new AbortController().signal,
    deadline(120),
  );
  const rejected = expect(ticket.wait()).rejects.toBeInstanceOf(
    QueueTimeoutError,
  );
  await vi.advanceTimersByTimeAsync(119);
  await Promise.resolve();
  await vi.advanceTimersByTimeAsync(1);
  await rejected;
  expect(ticket.isWaiting()).toBe(false);
});

it('removes an aborted waiter promptly and wakes the next ticket', async () => {
  const queue = new DispatchQueue(10, 5000);
  const aborter = new AbortController();
  const first = queue.enqueue('m', aborter.signal, deadline());
  const second = queue.enqueue('m', new AbortController().signal, deadline());
  const firstWait = first.wait();
  const secondWait = second.wait();
  aborter.abort(new Error('client gone'));
  await expect(firstWait).rejects.toThrow('client gone');
  queue.notify('m');
  await secondWait;
  second.close();
});

it('rejects immediately for an aborted signal before waiting', async () => {
  vi.useFakeTimers();
  const queue = new DispatchQueue(10, 60000);
  const aborter = new AbortController();
  const ticket = queue.enqueue('m', aborter.signal, deadline());
  aborter.abort(new Error('already gone'));
  await expect(ticket.wait()).rejects.toThrow('already gone');
  await vi.advanceTimersByTimeAsync(60000);
});

it('rejects new arrivals when the per-model queue is full or disabled', () => {
  const queue = new DispatchQueue(1, 1000);
  const signal = new AbortController().signal;
  const ticket = queue.enqueue('m', signal, deadline());
  const full = threw(() => queue.enqueue('m', signal, deadline()));
  expect(full).toBeInstanceOf(GatewayError);
  expect(full).toMatchObject({ statusCode: 503, code: 'gateway_overloaded' });
  const disabled = threw(() =>
    new DispatchQueue(0, 1000).enqueue('m', signal, deadline()),
  );
  expect(disabled).toMatchObject({
    statusCode: 503,
    code: 'gateway_overloaded',
  });
  ticket.close();
});

it('rejects every waiter and new arrivals during shutdown', async () => {
  const queue = new DispatchQueue(10, 60000);
  const signal = new AbortController().signal;
  const first = queue.enqueue('m', signal, deadline());
  const second = queue.enqueue('m', signal, deadline());
  const firstWait = first.wait();
  const secondWait = second.wait();
  queue.stop();
  for (const wait of [firstWait, secondWait])
    await expect(wait).rejects.toMatchObject({
      statusCode: 503,
      code: 'no_healthy_worker',
    });
  const late = threw(() => queue.enqueue('m', signal, deadline()));
  expect(late).toMatchObject({ statusCode: 503, code: 'no_healthy_worker' });
  queue.stop();
});

it('does not buffer notifications for future waiters or other models', async () => {
  const queue = new DispatchQueue(10, 1000);
  queue.notify('m');
  const ticket = queue.enqueue('m', new AbortController().signal, deadline());
  let woken = false;
  const wait = ticket.wait().then(() => {
    woken = true;
  });
  queue.notify('other');
  await Promise.resolve();
  expect(woken).toBe(false);
  queue.notify('m');
  await wait;
  ticket.close();
});
