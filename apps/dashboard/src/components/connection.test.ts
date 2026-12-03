import { describe, expect, it } from 'vitest';
import { AdminError } from '../api.js';
import { describeConnection } from './connection.js';

describe('describeConnection', () => {
  it('stays quiet when data is fresh', () => {
    expect(
      describeConnection(
        { data: 1, updatedAt: 0, stale: false, loading: false },
        1000,
      ),
    ).toBeNull();
  });

  it('explains each failure and keeps the last data in view', () => {
    const at = (error: Error, data?: number) =>
      describeConnection(
        { data, error, updatedAt: data && 0, stale: true, loading: false },
        30_000,
      );
    expect(at(new AdminError('unauthorized', 'needs key', 401))).toMatchObject({
      level: 'warning',
      title: 'Admin key required',
      askForKey: true,
    });
    expect(at(new AdminError('forbidden', 'no role', 403))).toMatchObject({
      title: 'Admin role required',
      askForKey: true,
    });
    const offline = at(new AdminError('offline', 'down.'), 5);
    expect(offline).toMatchObject({
      level: 'critical',
      title: 'Gateway unreachable',
    });
    expect(offline?.detail).toContain('Showing data from 30s ago');
    expect(at(new AdminError('invalid', 'odd'))?.title).toBe(
      'Unexpected response',
    );
    expect(at(new Error('boom'))?.title).toBe('Admin API error');
  });

  it('reports the first load and silent staleness', () => {
    expect(describeConnection({ stale: false, loading: true }, 0)?.title).toBe(
      'Connecting',
    );
    expect(
      describeConnection(
        { data: 1, updatedAt: 0, stale: true, loading: false },
        10_000,
      ),
    ).toMatchObject({ level: 'warning', title: 'Data is stale' });
  });
});
