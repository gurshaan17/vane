import { useEffect, useState, type FormEvent } from 'react';
import type { AccountKey } from '@gateway/shared';
import { account, ApiError } from '../account/api.js';
import { CopyButton } from '../components/CopyButton.js';
import { since, date } from '../dates.js';
import { PageHeader } from '../layout/AppShell.js';

const message = (error: unknown) =>
  error instanceof ApiError ? error.message : 'Something went wrong';

/** Create, list, rename and revoke API keys. A new key is shown once. */
export function KeysPage() {
  const [keys, setKeys] = useState<AccountKey[]>();
  const [loadError, setLoadError] = useState<string>();
  const [created, setCreated] = useState<{ name: string; secret: string }>();

  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    account
      .keys({ signal: controller.signal })
      .then(({ keys }) => {
        setKeys(keys);
        setLoadError(undefined);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setLoadError(message(error));
      });
    return () => controller.abort();
  }, [attempt]);

  return (
    <>
      <PageHeader title="API keys">
        <p className="muted">
          Use a key to call Vane from your own code. Requests are charged to
          your balance.
        </p>
      </PageHeader>

      <CreateKey
        onCreated={(key, secret) => {
          setCreated({ name: key.name, secret });
          setKeys((list) => [key, ...(list ?? [])]);
        }}
      />

      {created && (
        <NewKey
          name={created.name}
          secret={created.secret}
          onDone={() => setCreated(undefined)}
        />
      )}

      <section className="panel" aria-labelledby="keys-heading">
        <h2 id="keys-heading">Your keys</h2>
        {loadError ? (
          <p className="form-error" role="alert">
            {loadError}{' '}
            <button type="button" onClick={() => setAttempt((n) => n + 1)}>
              Retry
            </button>
          </p>
        ) : !keys ? (
          <p className="muted" role="status">
            Loading…
          </p>
        ) : keys.length === 0 ? (
          <p className="muted">No keys yet. Create one above to get started.</p>
        ) : (
          <table className="data-table keys-table">
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Key</th>
                <th scope="col">Created</th>
                <th scope="col">Last used</th>
                <th scope="col">
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {keys.map((key) => (
                <KeyRow
                  key={key.id}
                  apiKey={key}
                  onChange={(next) =>
                    setKeys((list) =>
                      next
                        ? list?.map((item) =>
                            item.id === next.id ? next : item,
                          )
                        : list?.filter((item) => item.id !== key.id),
                    )
                  }
                />
              ))}
            </tbody>
          </table>
        )}
      </section>

      <QuickStart />
    </>
  );
}

function CreateKey({
  onCreated,
}: {
  onCreated: (key: AccountKey, secret: string) => void;
}) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const { key, secret } = await account.createKey(name.trim() || 'API key');
      onCreated(key, secret);
      setName('');
    } catch (caught) {
      setError(message(caught));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="panel inline-form" onSubmit={submit}>
      <label className="field grow">
        <span>New key name</span>
        <input
          placeholder="e.g. laptop, production server"
          maxLength={64}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      <button type="submit" className="primary" disabled={busy}>
        {busy ? 'Creating…' : 'Create key'}
      </button>
      {error && (
        <p className="form-error full" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

function NewKey({
  name,
  secret,
  onDone,
}: {
  name: string;
  secret: string;
  onDone: () => void;
}) {
  return (
    <section className="panel new-key" role="status" aria-live="polite">
      <h2>Copy your new key “{name}” now</h2>
      <p>
        This is the only time Vane shows it. Store it somewhere safe, such as a
        password manager or your server&rsquo;s secrets.
      </p>
      <div className="secret-row">
        <code className="secret">{secret}</code>
        <CopyButton text={secret} />
      </div>
      <button type="button" className="link-button" onClick={onDone}>
        I&rsquo;ve saved it
      </button>
    </section>
  );
}

function KeyRow({
  apiKey,
  onChange,
}: {
  apiKey: AccountKey;
  onChange: (next?: AccountKey) => void;
}) {
  const [mode, setMode] = useState<'view' | 'rename' | 'revoke'>('view');
  const [draft, setDraft] = useState(apiKey.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const act = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(undefined);
    try {
      await work();
    } catch (caught) {
      setError(message(caught));
    } finally {
      setBusy(false);
    }
  };
  const rename = (event: FormEvent) => {
    event.preventDefault();
    void act(async () => {
      const { key } = await account.renameKey(apiKey.id, draft.trim());
      onChange(key);
      setMode('view');
    });
  };
  const revoke = () =>
    act(async () => {
      await account.revokeKey(apiKey.id);
      onChange(undefined);
    });

  return (
    <tr>
      <td>
        {mode === 'rename' ? (
          <form className="row-form" onSubmit={rename}>
            <label>
              <span className="visually-hidden">Key name</span>
              <input
                autoFocus
                maxLength={64}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
              />
            </label>
            <button type="submit" disabled={busy || !draft.trim()}>
              Save
            </button>
            <button
              type="button"
              className="link-button"
              onClick={() => {
                setDraft(apiKey.name);
                setMode('view');
              }}
            >
              Cancel
            </button>
          </form>
        ) : (
          apiKey.name
        )}
        {error && (
          <p className="form-error small" role="alert">
            {error}
          </p>
        )}
      </td>
      <td>
        <code>{apiKey.prefix}…</code>
      </td>
      <td>{date(apiKey.createdAt)}</td>
      <td>{since(apiKey.lastUsedAt)}</td>
      <td className="actions">
        {mode === 'revoke' ? (
          <span className="confirm">
            <span className="small">Revoke? Apps using it stop working.</span>
            <button
              type="button"
              className="danger"
              disabled={busy}
              onClick={() => void revoke()}
            >
              Revoke key
            </button>
            <button
              type="button"
              className="link-button"
              onClick={() => setMode('view')}
            >
              Cancel
            </button>
          </span>
        ) : mode === 'view' ? (
          <>
            <button type="button" onClick={() => setMode('rename')}>
              Rename
            </button>
            <button
              type="button"
              className="danger"
              onClick={() => setMode('revoke')}
            >
              Revoke
            </button>
          </>
        ) : null}
      </td>
    </tr>
  );
}

/** How to call Vane: any OpenAI-compatible client works with the base URL. */
function QuickStart() {
  const base = `${location.origin}/v1`;
  const curl = `curl ${base}/chat/completions \\
  -H "Authorization: Bearer $VANE_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"model": "gemini/gemini-3.5-flash-lite",
       "messages": [{"role": "user", "content": "Hello!"}]}'`;
  const python = `import os
from openai import OpenAI

client = OpenAI(base_url="${base}", api_key=os.environ["VANE_API_KEY"])
reply = client.chat.completions.create(
    model="deepseek/deepseek-flash",
    messages=[{"role": "user", "content": "Hello!"}],
)
print(reply.choices[0].message.content)`;
  const [tab, setTab] = useState<'curl' | 'python'>('curl');
  const code = tab === 'curl' ? curl : python;
  return (
    <section className="panel" aria-labelledby="quick-heading">
      <h2 id="quick-heading">Quick start</h2>
      <p className="muted">
        Vane speaks the OpenAI API. Point any OpenAI client at{' '}
        <code>{base}</code> and use your key. Name a model such as{' '}
        <code>gemini/gemini-3.5-flash-lite</code>,{' '}
        <code>deepseek/deepseek-flash</code> or <code>openai/gpt-6-luna</code>{' '}
        (all of them, with prices, are at <code>/v1/models</code>), or pick{' '}
        <code>auto</code> to let Vane choose.
      </p>
      <div className="tabs" role="tablist" aria-label="Example language">
        {(['curl', 'python'] as const).map((name) => (
          <button
            key={name}
            type="button"
            role="tab"
            aria-selected={tab === name}
            onClick={() => setTab(name)}
          >
            {name === 'curl' ? 'curl' : 'Python'}
          </button>
        ))}
        <span className="tabs-end">
          <CopyButton text={code} />
        </span>
      </div>
      <pre className="code">
        <code>{code}</code>
      </pre>
    </section>
  );
}
