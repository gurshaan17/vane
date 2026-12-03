import type { AdminStats, AdminWorker } from '@gateway/shared';
import { LineChart } from '../charts/LineChart.js';
import { StatTile } from '../components/StatTile.js';
import type { StatusLevel } from '../components/Status.js';
import * as fmt from '../format.js';

function workerStatus(workers: readonly AdminWorker[]): {
  level: StatusLevel;
  text: string;
} {
  const down = workers.filter(
    (w) =>
      w.health === 'unhealthy' ||
      w.health === 'draining' ||
      w.breaker === 'open',
  ).length;
  const degraded = workers.filter(
    (w) => w.health === 'degraded' || w.breaker === 'half_open',
  ).length;
  if (down) return { level: 'critical', text: `${down} unavailable` };
  if (degraded) return { level: 'warning', text: `${degraded} degraded` };
  return { level: 'good', text: 'All available' };
}

function errorStatus(stats: AdminStats) {
  if (stats.window.requests === 0) return undefined;
  const value = stats.window.errorRate;
  if (value >= 0.05) return { level: 'critical' as const, text: 'High' };
  if (value >= 0.01) return { level: 'warning' as const, text: 'Elevated' };
  return undefined;
}

export function Overview({
  stats,
  history,
}: {
  stats: AdminStats;
  history: readonly AdminStats[];
}) {
  const { window } = stats;
  const span = `last ${window.seconds} s`;
  const times = history.map((s) => s.at);
  const pick = (read: (s: AdminStats) => number | null | undefined) =>
    history.map((s) => read(s) ?? null);
  const healthy = stats.workers.filter((w) => w.health === 'healthy').length;
  const percentiles = (
    read: (s: AdminStats) => AdminStats['window']['latencyMs'],
  ) =>
    (['p50', 'p95', 'p99'] as const).map((p, index) => ({
      key: p,
      label: p,
      color: `var(--series-${index + 1})`,
      values: pick((s) => read(s)?.[p]),
    }));

  return (
    <div className="overview">
      <div className="tiles">
        <StatTile
          label="Request rate"
          value={`${fmt.rate(window.ratePerSec)}/s`}
          note={`${fmt.count(window.requests)} requests, ${span}`}
          trend={pick((s) => s.window.ratePerSec)}
        />
        <StatTile
          label="Error rate"
          value={fmt.percent(window.errorRate)}
          note={`5xx share, ${span}`}
          trend={pick((s) => s.window.errorRate)}
          status={errorStatus(stats)}
        />
        <StatTile
          label="Latency"
          value={fmt.ms(window.latencyMs?.p95)}
          note={window.latencyMs ? `p95, ${span}` : `No requests, ${span}`}
          trend={pick((s) => s.window.latencyMs?.p95)}
        />
        <StatTile
          label="Time to first token"
          value={fmt.ms(window.ttftMs?.p95)}
          note={window.ttftMs ? `p95 streams, ${span}` : `No streams, ${span}`}
          trend={pick((s) => s.window.ttftMs?.p95)}
        />
        <StatTile
          label="Cache hit rate"
          value={fmt.percent(window.cacheHitRate)}
          note={
            window.cacheHitRate === null
              ? `No cacheable requests, ${span}`
              : `Of cacheable requests, ${span}`
          }
          trend={pick((s) => s.window.cacheHitRate)}
        />
        <StatTile
          label="In flight"
          value={fmt.count(stats.inFlight)}
          note="Admitted requests now"
          trend={pick((s) => s.inFlight)}
        />
        <StatTile
          label="Event-loop delay"
          value={fmt.ms(stats.eventLoopDelayMs.p99)}
          note={`p99, max ${fmt.ms(stats.eventLoopDelayMs.max)}`}
          trend={pick((s) => s.eventLoopDelayMs.p99)}
        />
        <StatTile
          label="Workers"
          value={`${healthy} of ${stats.workers.length}`}
          note="Healthy"
          status={
            stats.workers.length
              ? workerStatus(stats.workers)
              : { level: 'warning', text: 'None configured' }
          }
        />
      </div>

      <div className="charts">
        <LineChart
          title={`End-to-end latency, rolling ${window.seconds} s window`}
          times={times}
          series={percentiles((s) => s.window.latencyMs)}
          format={fmt.ms}
        />
        <LineChart
          title={`Time to first token, rolling ${window.seconds} s window`}
          times={times}
          series={percentiles((s) => s.window.ttftMs)}
          format={fmt.ms}
        />
      </div>

      <dl className="facts">
        <div>
          <dt>Uptime</dt>
          <dd>{fmt.duration(stats.uptimeMs)}</dd>
        </div>
        <div>
          <dt>Config version</dt>
          <dd>{stats.configVersion}</dd>
        </div>
        <div>
          <dt>Requests since start</dt>
          <dd>{fmt.count(stats.totals.requests)}</dd>
        </div>
        <div>
          <dt>Errors since start</dt>
          <dd>{fmt.count(stats.totals.errors)}</dd>
        </div>
        <div>
          <dt>Cache hits since start</dt>
          <dd>{fmt.count(stats.totals.cacheHits)}</dd>
        </div>
        <div>
          <dt>Coalesced since start</dt>
          <dd>{fmt.count(stats.totals.coalesced)}</dd>
        </div>
        <div>
          <dt>Cancelled, {span}</dt>
          <dd>{fmt.count(window.cancelled)}</dd>
        </div>
        <div>
          <dt>Cache size</dt>
          <dd>
            {fmt.count(stats.cache.entries)} entries,{' '}
            {fmt.bytes(stats.cache.bytes)}
          </dd>
        </div>
      </dl>
    </div>
  );
}
