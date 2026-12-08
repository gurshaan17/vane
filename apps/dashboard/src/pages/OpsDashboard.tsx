import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { Banner } from '../components/Banner.js';
import { describeConnection } from '../components/connection.js';
import { KeyForm } from '../components/KeyForm.js';
import { ago } from '../format.js';
import { usePoll } from '../hooks.js';
import { Overview } from '../views/Overview.js';
import { Link } from '../Link.js';
import { Logo } from '../components/Logo.js';

const POLL_MS = 2000;
/** Five minutes of history at the poll interval. */
const HISTORY = 150;

const fetchStats = (signal: AbortSignal) => api.stats({ signal });

function useNow(intervalMs = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

/** The operator's live view of the gateway, from the admin API. */
export function OpsDashboard() {
  const stats = usePoll(fetchStats, POLL_MS, HISTORY);
  const now = useNow();
  const notice = describeConnection(stats, now);
  return (
    <div className="shell">
      <header className="topbar">
        <Link to="/" className="brand">
          <Logo />
        </Link>
        <h1>Operations</h1>
        <span className="muted small" aria-live="off">
          {stats.updatedAt
            ? `Updated ${ago(stats.updatedAt, now)}`
            : 'Not connected'}
        </span>
        <details className="key-menu">
          <summary>Admin key</summary>
          <KeyForm onChange={stats.refresh} />
        </details>
      </header>
      <main className="content">
        {notice && (
          <Banner notice={notice}>
            {notice.askForKey && <KeyForm onChange={stats.refresh} />}
          </Banner>
        )}
        {stats.data && (
          <div className={stats.stale ? 'frame stale' : 'frame'}>
            <Overview stats={stats.data} history={stats.history} />
          </div>
        )}
      </main>
    </div>
  );
}
