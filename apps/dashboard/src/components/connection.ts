import { AdminError } from '../api.js';
import { ago } from '../format.js';
import type { PollState } from '../poller.js';

export type Level = 'info' | 'warning' | 'critical';

export interface ConnectionNotice {
  level: Level;
  title: string;
  detail: string;
  /** The admin key form should be offered. */
  askForKey: boolean;
}

/** What the operator should be told about the admin connection, if anything. */
export function describeConnection(
  state: PollState<unknown>,
  now: number,
): ConnectionNotice | null {
  const shown =
    state.data !== undefined
      ? ` Showing data from ${ago(state.updatedAt, now)}.`
      : '';
  const error = state.error;
  if (error) {
    const kind = error instanceof AdminError ? error.kind : 'http';
    if (kind === 'unauthorized' || kind === 'forbidden')
      return {
        level: 'warning',
        title:
          kind === 'unauthorized'
            ? 'Admin key required'
            : 'Admin role required',
        detail: error.message + shown,
        askForKey: true,
      };
    if (kind === 'offline' || kind === 'timeout')
      return {
        level: 'critical',
        title: 'Gateway unreachable',
        detail: error.message + shown,
        askForKey: false,
      };
    return {
      level: 'critical',
      title: kind === 'invalid' ? 'Unexpected response' : 'Admin API error',
      detail: error.message + shown,
      askForKey: false,
    };
  }
  if (state.data === undefined && state.loading)
    return {
      level: 'info',
      title: 'Connecting',
      detail: 'Waiting for the first response from the gateway admin API.',
      askForKey: false,
    };
  if (state.stale)
    return {
      level: 'warning',
      title: 'Data is stale',
      detail: `The last successful update was ${ago(state.updatedAt, now)}.`,
      askForKey: false,
    };
  return null;
}
