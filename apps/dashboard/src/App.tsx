import { useEffect } from 'react';
import { SessionProvider } from './account/session.js';
import { AppShell } from './layout/AppShell.js';
import { AuthPage } from './pages/AuthPage.js';
import { Landing } from './pages/Landing.js';
import { OpsDashboard } from './pages/OpsDashboard.js';
import { KeysPage } from './pages/KeysPage.js';
import { ChatPage } from './pages/ChatPage.js';
import { UsagePage } from './pages/UsagePage.js';
import { Link } from './Link.js';
import { navigate, useLocation } from './router.js';

const TITLES: Record<string, string> = {
  '/': 'Vane: one API for every Gemini model',
  '/signup': 'Create account · Vane',
  '/login': 'Log in · Vane',
  '/app/chat': 'Playground · Vane',
  '/app/keys': 'API keys · Vane',
  '/app/usage': 'Usage & credits · Vane',
  '/ops': 'Operations · Vane',
};

function Routes() {
  const { path } = useLocation();
  useEffect(() => {
    document.title = TITLES[path] ?? 'Vane';
    if (path === '/app' || path === '/app/')
      navigate('/app/chat', { replace: true });
  }, [path]);

  switch (path) {
    case '/':
      return <Landing />;
    case '/signup':
      return <AuthPage mode="signup" />;
    case '/login':
      return <AuthPage mode="login" />;
    case '/ops':
      return <OpsDashboard />;
    case '/app/chat':
      return (
        <AppShell>
          <ChatPage />
        </AppShell>
      );
    case '/app/keys':
      return (
        <AppShell>
          <KeysPage />
        </AppShell>
      );
    case '/app/usage':
      return (
        <AppShell>
          <UsagePage />
        </AppShell>
      );
    default:
      return <NotFound />;
  }
}

function NotFound() {
  return (
    <main className="auth">
      <div className="auth-card">
        <h1>Page not found</h1>
        <Link to="/">Go to the home page</Link>
      </div>
    </main>
  );
}

export function App() {
  return (
    <SessionProvider>
      <Routes />
    </SessionProvider>
  );
}
