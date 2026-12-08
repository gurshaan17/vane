import { useEffect, type ReactNode } from 'react';
import { useSession } from '../account/session.js';
import {
  ChatIcon,
  KeyIcon,
  LogOutIcon,
  UsageIcon,
} from '../components/icons.js';
import { Logo } from '../components/Logo.js';
import { Link } from '../Link.js';
import { usd } from '../money.js';
import { navigate, useLocation } from '../router.js';

const NAV = [
  { to: '/app/chat', label: 'Playground', icon: <ChatIcon /> },
  { to: '/app/keys', label: 'API keys', icon: <KeyIcon /> },
  { to: '/app/usage', label: 'Usage & credits', icon: <UsageIcon /> },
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
          <Logo />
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
                  {item.icon}
                  <span>{item.label}</span>
                </Link>
              </li>
            ))}
          </ul>
        </nav>
        <div className="sidebar-foot">
          <Link to="/app/usage" className="balance">
            <span className="balance-label">Balance</span>
            <strong className={user.balanceMicros < 0 ? 'negative' : ''}>
              {usd(user.balanceMicros)}
            </strong>
          </Link>
          <div className="account-row">
            <span className="avatar" aria-hidden="true">
              {user.email.charAt(0).toUpperCase()}
            </span>
            <span className="account-email" title={user.email}>
              {user.email}
            </span>
            <button
              type="button"
              className="icon-button"
              aria-label="Log out"
              title="Log out"
              onClick={() =>
                void signOut().then(() => navigate('/', { replace: true }))
              }
            >
              <LogOutIcon />
            </button>
          </div>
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
