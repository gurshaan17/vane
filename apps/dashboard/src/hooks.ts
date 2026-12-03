import { useEffect, useRef, useState } from 'react';
import { History, Poller, type PollState } from './poller.js';

export interface Polled<T> extends PollState<T> {
  /** Bounded history of successful samples, oldest first. */
  history: readonly T[];
  refresh: () => void;
}

/**
 * Poll a resource while mounted, pausing while the tab is hidden. Pass
 * historyCapacity to also keep the last N samples (needs an `at` timestamp).
 */
export function usePoll<T>(
  fetcher: (signal: AbortSignal) => Promise<T>,
  intervalMs: number,
  historyCapacity = 0,
): Polled<T> {
  const [state, setState] = useState<PollState<T>>({
    stale: false,
    loading: true,
  });
  const [history, setHistory] = useState<readonly T[]>([]);
  const latest = useRef(fetcher);
  const poller = useRef<Poller<T> | null>(null);
  useEffect(() => {
    latest.current = fetcher;
  });
  useEffect(() => {
    const buffer = new History<{ at: number; value: T }>(historyCapacity);
    let fallbackAt = 0;
    const instance = new Poller<T>(
      (signal) => latest.current(signal),
      (next) => {
        setState(next);
        if (historyCapacity > 0 && next.data !== undefined && !next.error) {
          const at =
            (next.data as { at?: unknown }).at ??
            next.updatedAt ??
            ++fallbackAt;
          if (buffer.push({ at: Number(at), value: next.data }))
            setHistory(buffer.samples.map((sample) => sample.value));
        }
      },
      { intervalMs },
    );
    poller.current = instance;
    const visibility = () => {
      if (document.hidden) instance.stop();
      else instance.start();
    };
    visibility();
    document.addEventListener('visibilitychange', visibility);
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      instance.stop();
      poller.current = null;
    };
  }, [intervalMs, historyCapacity]);
  return { ...state, history, refresh: () => poller.current?.refresh() };
}
