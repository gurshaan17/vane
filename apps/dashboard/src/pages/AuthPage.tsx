import { useState, type FormEvent } from 'react';
import { account, ApiError } from '../account/api.js';
import { useSession } from '../account/session.js';
import { Logo } from '../components/Logo.js';
import { Link } from '../Link.js';
import { navigate, nextPath, useLocation } from '../router.js';

const MIN_PASSWORD = 10;

/** Sign-up and login share one form; only the wording and endpoint differ. */
export function AuthPage({ mode }: { mode: 'signup' | 'login' }) {
  const { signIn } = useSession();
  const { search } = useLocation();
  // The landing page's email box carries the address over in ?email=.
  const [email, setEmail] = useState(
    () => new URLSearchParams(search).get('email') ?? '',
  );
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const signup = mode === 'signup';

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (signup && password.length < MIN_PASSWORD) {
      setError(`Use at least ${MIN_PASSWORD} characters for your password.`);
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const { user } = await (signup
        ? account.signup(email, password)
        : account.login(email, password));
      signIn(user);
      navigate(nextPath(search, signup ? '/app/keys' : '/app/chat'), {
        replace: true,
      });
    } catch (caught) {
      setError(
        caught instanceof ApiError ? caught.message : 'Something went wrong',
      );
      setBusy(false);
    }
  };

  return (
    <main className="auth">
      <Link to="/" className="brand auth-brand">
        <Logo />
      </Link>
      <form className="auth-card" onSubmit={submit} noValidate>
        <h1>{signup ? 'Create your account' : 'Log in'}</h1>
        <p className="muted">
          {signup
            ? 'Start with $1.00 of free credit. No card needed.'
            : 'Welcome back.'}
        </p>
        <label className="field">
          <span>Email</span>
          <input
            type="email"
            autoComplete="email"
            required
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
        </label>
        <label className="field">
          <span>Password</span>
          <input
            type="password"
            autoComplete={signup ? 'new-password' : 'current-password'}
            required
            minLength={signup ? MIN_PASSWORD : undefined}
            aria-describedby={signup ? 'password-hint' : undefined}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
          {signup && (
            <span id="password-hint" className="muted small">
              At least {MIN_PASSWORD} characters.
            </span>
          )}
        </label>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <button
          type="submit"
          className="primary"
          disabled={busy || !email || !password}
        >
          {busy
            ? signup
              ? 'Creating account…'
              : 'Logging in…'
            : signup
              ? 'Create account'
              : 'Log in'}
        </button>
        <p className="muted small">
          {signup ? (
            <>
              Already have an account?{' '}
              <Link to={`/login${search}`}>Log in</Link>
            </>
          ) : (
            <>
              New to Vane?{' '}
              <Link to={`/signup${search}`}>Create an account</Link>
            </>
          )}
        </p>
      </form>
    </main>
  );
}
