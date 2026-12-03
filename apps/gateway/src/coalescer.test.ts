import { afterEach, describe, expect, it, vi } from 'vitest';
import { Coalescer, type SharedExecution } from './coalescer.js';

afterEach(() => {
  vi.useRealTimers();
});

const TIMEOUT = new Error('shared timeout');

/** An execution whose outcome the test controls; it rejects when its signal aborts. */
function controlled() {
  const started: Array<SharedExecution<string>> = [];
  let finish!: (value: string) => void;
  let fail!: (error: unknown) => void;
  const start = (execution: SharedExecution<string>) => {
    started.push(execution);
    return new Promise<string>((resolve, reject) => {
      finish = resolve;
      fail = reject;
      execution.signal.addEventListener('abort', () =>
        reject(execution.signal.reason),
      );
    });
  };
  return {
    start,
    started,
    finish: (value: string) => finish(value),
    fail: (error: unknown) => fail(error),
  };
}

const later = Date.now() + 60_000;

describe('Coalescer', () => {
  it('shares one execution between identical waiters', async () => {
    const coalescer = new Coalescer<string, string>(() => TIMEOUT);
    const work = controlled();
    const routes: string[] = [];
    const leader = coalescer.run(
      'k',
      new AbortController().signal,
      later,
      work.start,
      (r) => routes.push(`a:${r}`),
    );
    work.started[0].publish('w1');
    // A late follower still learns the route.
    const follower = coalescer.run(
      'k',
      new AbortController().signal,
      later,
      work.start,
      (r) => routes.push(`b:${r}`),
    );
    const other = coalescer.run(
      'other',
      new AbortController().signal,
      later,
      controlled().start,
    );
    expect(work.started).toHaveLength(1);
    expect(coalescer.size).toBe(2);
    work.finish('answer');
    await expect(leader).resolves.toEqual({
      value: 'answer',
      coalesced: false,
    });
    await expect(follower).resolves.toEqual({
      value: 'answer',
      coalesced: true,
    });
    expect(routes).toEqual(['a:w1', 'b:w1']);
    expect(coalescer.coalescedCount).toBe(1);
    coalescer.close(new Error('stop'));
    await expect(other).rejects.toThrow('stop');
    expect(coalescer.size).toBe(0);
  });

  it('keeps shared work alive when the leader leaves', async () => {
    const coalescer = new Coalescer<string>(() => TIMEOUT);
    const work = controlled();
    const leaderAbort = new AbortController();
    const leader = coalescer.run('k', leaderAbort.signal, later, work.start);
    const followers = [0, 1].map(() =>
      coalescer.run('k', new AbortController().signal, later, work.start),
    );
    leaderAbort.abort(new Error('leader gone'));
    await expect(leader).rejects.toThrow('leader gone');
    expect(work.started[0].signal.aborted).toBe(false);
    expect(coalescer.waiters).toBe(2);
    work.finish('ok');
    for (const follower of followers)
      await expect(follower).resolves.toMatchObject({ value: 'ok' });
    expect(coalescer.size).toBe(0);
  });

  it('aborts shared work when the last waiter leaves, and starts afresh after', async () => {
    const coalescer = new Coalescer<string>(() => TIMEOUT);
    const work = controlled();
    const a = new AbortController();
    const b = new AbortController();
    const first = coalescer.run('k', a.signal, later, work.start);
    const second = coalescer.run('k', b.signal, later, work.start);
    a.abort(new Error('a'));
    expect(work.started[0].signal.aborted).toBe(false);
    b.abort(new Error('b'));
    await expect(first).rejects.toThrow('a');
    await expect(second).rejects.toThrow('b');
    expect(work.started[0].signal.aborted).toBe(true);
    expect(work.started[0].signal.reason).toEqual(new Error('b'));
    expect(coalescer.size).toBe(0);
    // The abandoned key is free: a new identical request starts new work.
    const again = coalescer.run(
      'k',
      new AbortController().signal,
      later,
      work.start,
    );
    expect(work.started).toHaveLength(2);
    work.finish('fresh');
    await expect(again).resolves.toEqual({ value: 'fresh', coalesced: false });
  });

  it('delivers failures to every waiter and does not cache them', async () => {
    const coalescer = new Coalescer<string>(() => TIMEOUT);
    const work = controlled();
    const waiters = [0, 1].map(() =>
      coalescer.run('k', new AbortController().signal, later, work.start),
    );
    work.fail(new Error('upstream'));
    for (const waiter of waiters)
      await expect(waiter).rejects.toThrow('upstream');
    expect(coalescer.size).toBe(0);
    // Synchronous start failures are delivered too.
    await expect(
      coalescer.run('k', new AbortController().signal, later, () => {
        throw new Error('sync');
      }),
    ).rejects.toThrow('sync');
    expect(coalescer.size).toBe(0);
  });

  it('bounds shared work by the starting deadline; followers do not extend it', async () => {
    vi.useFakeTimers();
    const coalescer = new Coalescer<string>(() => TIMEOUT);
    const work = controlled();
    const leader = coalescer.run(
      'k',
      new AbortController().signal,
      Date.now() + 100,
      work.start,
    );
    const follower = coalescer.run(
      'k',
      new AbortController().signal,
      Date.now() + 10_000,
      work.start,
    );
    const outcomes = Promise.allSettled([leader, follower]);
    await vi.advanceTimersByTimeAsync(99);
    expect(work.started[0].signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcomes).toEqual([
      { status: 'rejected', reason: TIMEOUT },
      { status: 'rejected', reason: TIMEOUT },
    ]);
    expect(coalescer.size).toBe(0);
  });

  it('removes abort listeners from waiters once settled', async () => {
    const coalescer = new Coalescer<string>(() => TIMEOUT);
    const work = controlled();
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const waiter = coalescer.run('k', controller.signal, later, work.start);
    work.finish('ok');
    await waiter;
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    // Aborting afterwards has no effect on a settled waiter.
    controller.abort();
    expect(coalescer.waiters).toBe(0);
  });

  it('rejects an already-aborted waiter without starting work', () => {
    const coalescer = new Coalescer<string>(() => TIMEOUT);
    const controller = new AbortController();
    controller.abort(new Error('gone'));
    const start = vi.fn();
    expect(() => coalescer.run('k', controller.signal, later, start)).toThrow(
      'gone',
    );
    expect(start).not.toHaveBeenCalled();
    expect(coalescer.size).toBe(0);
  });
});
