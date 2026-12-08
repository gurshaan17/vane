import { useEffect, type ReactNode } from 'react';
import { useSession } from '../account/session.js';
import { Link } from '../Link.js';
import { usd } from '../money.js';
import { navigate, useLocation } from '../router.js';

const NAV = [
  { to: '/app/chat', label: 'Playground' },
  { to: '/app/keys', label: 'API keys' },
  { to: '/app/usage', label: 'Usage & credits' },
];

/** The signed-in layout: a sidebar with navigation and the balance. */
export function AppShell({ children }: { children: ReactNode }) {
  const { state, signOut } = useSession();
  const { path, search } = useLocation();

  useEffect(() => {
    if (state.status === 'signed-out')
      navigate(`/login?next=${encodeURIComponent(path + search)}`, {
        replace: true,
      });
  }, [state.status, path, search]);

  if (state.status !== 'signed-in')
    return (
      <div className="centered muted" role="status">
        {state.status === 'loading' ? 'Loading…' : 'Redirecting to log in…'}
      </div>
    );
  const { user } = state;
  return (
    <div className="app">
      <aside className="sidebar">
        <Link to="/" className="brand">
          Vane
        </Link>
        <nav aria-label="Main">
          <ul>
            {NAV.map((item) => (
              <li key={item.to}>
                <Link
                  to={item.to}
                  className="nav-link"
                  aria-current={path === item.to ? 'page' : undefined}
                >
                  {item.label}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
        <div className="sidebar-foot">
          <Link to="/app/usage" className="balance">
            <span className="muted small">Balance</span>
            <strong className={user.balanceMicros < 0 ? 'negative' : ''}>
              {usd(user.balanceMicros)}
            </strong>
          </Link>
          <p className="small muted account-email" title={user.email}>
            {user.email}
          </p>
          <button
            type="button"
            className="link-button"
            onClick={() =>
              void signOut().then(() => navigate('/', { replace: true }))
            }
          >
            Log out
          </button>
        </div>
      </aside>
      <main className="app-main">{children}</main>
    </div>
  );
}

export function PageHeader({
  title,
  children,
}: {
  title: string;
  children?: ReactNode;
}) {
  return (
    <header className="page-header">
      <h1>{title}</h1>
      {children && <div className="page-intro">{children}</div>}
    </header>
  );
}
