import { useState, type FormEvent } from 'react';
import { adminKey } from '../api.js';

/**
 * Enter an admin key for this browser tab only (sessionStorage). Not needed
 * when the dashboard proxy injects GATEWAY_ADMIN_KEY server-side.
 */
export function KeyForm({ onChange }: { onChange: () => void }) {
  const [saved, setSaved] = useState(() => Boolean(adminKey.get()));
  const [draft, setDraft] = useState('');
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const value = draft.trim();
    if (!value) return;
    adminKey.set(value);
    setDraft('');
    setSaved(true);
    onChange();
  };
  const forget = () => {
    adminKey.set(undefined);
    setSaved(false);
    onChange();
  };
  return (
    <form className="key-form" onSubmit={submit}>
      <label>
        <span className="visually-hidden">Admin key</span>
        <input
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder={saved ? 'Replace admin key' : 'Admin key'}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
        />
      </label>
      <button type="submit" disabled={!draft.trim()}>
        Use key
      </button>
      {saved && (
        <button type="button" className="link-button" onClick={forget}>
          Forget key
        </button>
      )}
      <span className="muted small">
        {saved ? 'Key kept for this tab only.' : 'Kept for this tab only.'}
      </span>
    </form>
  );
}
