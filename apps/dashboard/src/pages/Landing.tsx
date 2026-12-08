import { useSession } from '../account/session.js';
import { Link } from '../Link.js';

export function Landing() {
  const { state } = useSession();
  return (
    <main className="auth">
      <span className="brand auth-brand">Vane</span>
      <div className="auth-card">
        <h1>One API for every Gemini model</h1>
        <p className="muted">Pay per token. $1.00 of free credit to start.</p>
        {state.status === 'signed-in' ? (
          <Link to="/app/chat" className="button primary">
            Open the app
          </Link>
        ) : (
          <>
            <Link to="/signup" className="button primary">
              Create an account
            </Link>
            <Link to="/login">Log in</Link>
          </>
        )}
      </div>
    </main>
  );
}
