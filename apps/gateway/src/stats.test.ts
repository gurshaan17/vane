import { afterEach, describe, expect, it } from 'vitest';
import type { DecisionRecord } from '@gateway/shared';
import { DecisionLog, RequestStats, percentiles } from './stats.js';
import type { FinalizedRequest } from './lifecycle.js';

const decision = (requestId: string, extra: Partial<DecisionRecord> = {}) =>
  ({
    requestId,
    at: 0,
    keyId: 'k',
    task: 'chat',
    taskSource: 'default',
    priority: 'balanced',
    modelRequested: 'm',
    modelSelected: 'm',
    strategy: 'round_robin',
    attempts: 1,
    cache: 'miss',
    coalesced: false,
    status: 200,
    latencyMs: 1,
    ...extra,
  }) satisfies DecisionRecord;

describe('DecisionLog', () => {
  it('keeps the newest records up to capacity, newest first', () => {
    const log = new DecisionLog(3);
    expect(log.recent()).toEqual([]);
    for (const id of ['a', 'b']) log.push(decision(id));
    expect(log.recent().map((d) => d.requestId)).toEqual(['b', 'a']);
    for (const id of ['c', 'd', 'e']) log.push(decision(id));
    expect(log.recent().map((d) => d.requestId)).toEqual(['e', 'd', 'c']);
    expect(log.recent(2).map((d) => d.requestId)).toEqual(['e', 'd']);
  });
});

describe('percentiles', () => {
  it('uses nearest-rank percentiles', () => {
    expect(percentiles([])).toBeNull();
    const values = Array.from({ length: 100 }, (_, i) => 100 - i);
    expect(percentiles(values)).toEqual({ p50: 50, p95: 95, p99: 99 });
    expect(percentiles([7])).toEqual({ p50: 7, p95: 7, p99: 7 });
  });
});

describe('RequestStats', () => {
  const opened: RequestStats[] = [];
  afterEach(() => opened.splice(0).forEach((stats) => stats.close()));

  const result = (
    statusCode: number,
    extra: Partial<FinalizedRequest> = {},
    decisionExtra: Partial<DecisionRecord> = {},
  ): FinalizedRequest => ({
    requestId: 'r',
    outcome: statusCode === 499 ? 'cancelled' : 'completed',
    statusCode,
    durationMs: 10,
    decision: decision('r', { status: statusCode, ...decisionExtra }),
    ...extra,
  });

  it('summarizes the last minute and keeps cumulative totals', () => {
    let now = 0;
    const stats = new RequestStats(() => now);
    opened.push(stats);
    stats.record(result(200, { ttftMs: 5 }, { cache: 'hit' }));
    stats.record(result(200, {}, { cache: 'miss', coalesced: true }));
    stats.record(result(502, {}, { modelSelected: 'other', cache: 'bypass' }));
    stats.record(result(499, {}, { cache: 'bypass' }));
    const window = stats.window();
    expect(window).toMatchObject({
      requests: 4,
      cancelled: 1,
      coalesced: 1,
      cacheHitRate: 0.5,
      ttftMs: { p50: 5, p95: 5, p99: 5 },
      models: {
        m: { requests: 3, errors: 0 },
        other: { requests: 1, errors: 1 },
      },
    });
    expect(window.errorRate).toBeCloseTo(1 / 3);
    now += 60_001;
    expect(stats.window()).toMatchObject({
      requests: 0,
      latencyMs: null,
      cacheHitRate: null,
      errorRate: 0,
    });
    expect(stats.totals).toEqual({
      requests: 4,
      errors: 1,
      cacheHits: 1,
      coalesced: 1,
    });
  });
});
