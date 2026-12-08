import { useEffect, useState } from 'react';
import type { ListedModel, UsageEntry } from '@gateway/shared';
import { account, ApiError } from '../account/api.js';
import { useSession, useUser } from '../account/session.js';
import { dateTime } from '../dates.js';
import { PageHeader } from '../layout/AppShell.js';
import { perMillion, usd } from '../money.js';

const message = (error: unknown) =>
  error instanceof ApiError ? error.message : 'Something went wrong';

/** Balance, every charge and credit, and what each model costs. */
export function UsagePage() {
  const user = useUser();
  const { refresh } = useSession();
  const [entries, setEntries] = useState<UsageEntry[]>();
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState<string>();
  const [loadingMore, setLoadingMore] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [models, setModels] = useState<ListedModel[]>();

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const controller = new AbortController();
    account
      .usage(undefined, { signal: controller.signal })
      .then((page) => {
        setEntries(page.entries);
        setNext(page.next);
        setError(undefined);
      })
      .catch((caught: unknown) => {
        if (!controller.signal.aborted) setError(message(caught));
      });
    account
      .models({ signal: controller.signal })
      .then(({ data }) => setModels(data.filter((m) => m.pricing)))
      .catch(() => setModels([]));
    return () => controller.abort();
  }, [attempt]);

  const loadMore = async () => {
    if (!next) return;
    setLoadingMore(true);
    try {
      const page = await account.usage(next);
      setEntries((list) => [...(list ?? []), ...page.entries]);
      setNext(page.next);
    } catch (caught) {
      setError(message(caught));
    } finally {
      setLoadingMore(false);
    }
  };

  return (
    <>
      <PageHeader title="Usage & credits">
        <p className="muted">
          Every request is charged by the tokens it uses, at the prices below.
        </p>
      </PageHeader>

      <section
        className="panel balance-panel"
        aria-labelledby="balance-heading"
      >
        <div>
          <h2 id="balance-heading" className="muted small">
            Current balance
          </h2>
          <p
            className={`big-number ${user.balanceMicros < 0 ? 'negative' : ''}`}
          >
            {usd(user.balanceMicros)}
          </p>
        </div>
        <p className="muted small balance-note">
          {user.balanceMicros <= 0
            ? 'Your balance is used up, so new requests are refused. '
            : 'Each request reserves its largest possible cost first and is refunded the difference. '}
          Buying more credit is not available yet.
        </p>
      </section>

      <section className="panel" aria-labelledby="activity-heading">
        <h2 id="activity-heading">Activity</h2>
        {error && (
          <p className="form-error" role="alert">
            {error}{' '}
            <button type="button" onClick={() => setAttempt((n) => n + 1)}>
              Retry
            </button>
          </p>
        )}
        {!entries ? (
          !error && (
            <p className="muted" role="status">
              Loading…
            </p>
          )
        ) : entries.length === 0 ? (
          <p className="muted">No activity yet.</p>
        ) : (
          <>
            <div className="table-wide">
              <table className="data-table usage-table">
                <thead>
                  <tr>
                    <th scope="col">Time</th>
                    <th scope="col">Description</th>
                    <th scope="col" className="num">
                      Tokens in / out
                    </th>
                    <th scope="col" className="num">
                      Amount
                    </th>
                    <th scope="col" className="num">
                      Balance
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {entries.map((entry) => (
                    <tr key={entry.id}>
                      <td>{dateTime(entry.at)}</td>
                      <td>{describe(entry)}</td>
                      <td className="num">
                        {entry.inputTokens !== undefined
                          ? `${entry.inputTokens.toLocaleString()} / ${(entry.outputTokens ?? 0).toLocaleString()}`
                          : ''}
                      </td>
                      <td
                        className={`num ${entry.deltaMicros > 0 ? 'credit' : ''}`}
                      >
                        {entry.deltaMicros > 0 ? '+' : ''}
                        {usd(entry.deltaMicros)}
                      </td>
                      <td className="num">
                        {entry.balanceAfterMicros === null
                          ? ''
                          : usd(entry.balanceAfterMicros)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {next && (
              <button
                type="button"
                className="load-more"
                disabled={loadingMore}
                onClick={() => void loadMore()}
              >
                {loadingMore ? 'Loading…' : 'Load older activity'}
              </button>
            )}
          </>
        )}
      </section>

      <section className="panel" aria-labelledby="prices-heading">
        <h2 id="prices-heading">Prices</h2>
        <p className="muted small">
          US dollars per million tokens. Output includes any thinking tokens a
          model uses. Cached replies are free.
        </p>
        {!models ? (
          <p className="muted" role="status">
            Loading…
          </p>
        ) : (
          <table className="data-table prices-table">
            <thead>
              <tr>
                <th scope="col">Model</th>
                <th scope="col" className="num">
                  Input
                </th>
                <th scope="col" className="num">
                  Output
                </th>
              </tr>
            </thead>
            <tbody>
              {models.map((model) => (
                <tr key={model.id}>
                  <td>
                    <code>{model.id}</code>
                  </td>
                  <td className="num">
                    {perMillion(model.pricing!.input_per_1m_usd)}
                  </td>
                  <td className="num">
                    {perMillion(model.pricing!.output_per_1m_usd)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
}

export function describe(entry: UsageEntry) {
  switch (entry.reason) {
    case 'signup_grant':
      return 'Free credit for signing up';
    case 'request':
      return entry.model
        ? `Request · ${entry.model.replace(/^[^/]+\//, '')}`
        : 'Request';
    case 'admin_adjustment':
      return entry.note ? `Adjustment: ${entry.note}` : 'Adjustment';
    default:
      return entry.reason;
  }
}
