import { useState } from 'react';
import { useSession } from '../account/session.js';
import { Link } from '../Link.js';

const python = (base: string) => `from openai import OpenAI

client = OpenAI(
    base_url="${base}",
    api_key="vane_sk_…",
)

reply = client.chat.completions.create(
    model="auto",  # or any Gemini model, e.g. "gemini/gemini-3.6-flash"
    messages=[{"role": "user", "content": "Explain wind shear simply."}],
)
print(reply.choices[0].message.content)`;

const curl = (base: string) => `curl ${base}/chat/completions \\
  -H "Authorization: Bearer $VANE_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"model": "auto", "stream": true,
       "messages": [{"role": "user", "content": "Hello!"}]}'`;

const PROBLEMS = [
  {
    title: 'A new SDK for every provider',
    body: 'Each model family brings its own client, request format and quirks. Switching models means rewriting code.',
  },
  {
    title: 'Outages and rate limits are your problem',
    body: 'When an upstream slows down or starts failing, your app fails with it unless you build retries and failover yourself.',
  },
  {
    title: 'Spend you only see at the end of the month',
    body: 'Provider bills arrive in aggregate. It is hard to tell what a single request, feature or experiment cost.',
  },
];

const FEATURES = [
  {
    title: 'Drop-in OpenAI API',
    body: 'Change the base URL and key. Your existing OpenAI client, streaming included, works unchanged.',
  },
  {
    title: 'Routing and failover',
    body: 'Pick a model or say "auto". Vane routes around unhealthy upstreams, retries, and falls back when a call fails.',
  },
  {
    title: 'Cost on every reply',
    body: 'Prices per million tokens are listed up front. Each request is metered and shows in your activity with its exact cost.',
  },
  {
    title: 'Repeats are free',
    body: 'Identical requests can be answered from cache, and cached replies cost nothing.',
  },
];

const STEPS = [
  ['Create an account', 'Email and password. You start with $1.00 of credit.'],
  ['Make an API key', 'Name it, copy it once, revoke it any time.'],
  ['Call the API', 'From your code, or try any model first in the playground.'],
];

export function Landing() {
  const { state } = useSession();
  const signedIn = state.status === 'signed-in';
  const [tab, setTab] = useState<'python' | 'curl'>('python');
  const base = `${location.origin}/v1`;

  const primary = signedIn ? (
    <Link to="/app/chat" className="button primary large">
      Open the playground
    </Link>
  ) : (
    <Link to="/signup" className="button primary large">
      Start free with $1.00 credit
    </Link>
  );

  return (
    <div className="landing">
      <header className="landing-nav">
        <Link to="/" className="brand">
          Vane
        </Link>
        <nav aria-label="Account">
          {signedIn ? (
            <Link to="/app/chat" className="button">
              Open app
            </Link>
          ) : (
            <>
              <Link to="/login" className="nav-plain">
                Log in
              </Link>
              <Link to="/signup" className="button primary">
                Sign up
              </Link>
            </>
          )}
        </nav>
      </header>

      <main>
        <section className="hero">
          <p className="eyebrow">OpenAI-compatible gateway for Gemini</p>
          <h1>One API key for every Gemini model.</h1>
          <p className="lede">
            Vane gives you a single endpoint that speaks the OpenAI API, routes
            each request to a healthy model, and charges only for the tokens you
            use.
          </p>
          <div className="hero-actions">
            {primary}
            {!signedIn && (
              <Link to="/login" className="nav-plain">
                I already have an account
              </Link>
            )}
          </div>
          <p className="muted small">No card needed. Pay per token.</p>
        </section>

        <section className="code-sample" aria-label="Example request">
          <div className="tabs" role="tablist" aria-label="Example language">
            {(['python', 'curl'] as const).map((name) => (
              <button
                key={name}
                type="button"
                role="tab"
                aria-selected={tab === name}
                onClick={() => setTab(name)}
              >
                {name === 'python' ? 'Python' : 'curl'}
              </button>
            ))}
          </div>
          <pre className="code">
            <code>{(tab === 'python' ? python : curl)(base)}</code>
          </pre>
        </section>

        <section className="landing-section" aria-labelledby="problem">
          <h2 id="problem">The problem</h2>
          <p className="section-lede">
            Calling large language models from a real product is more than one
            HTTP request.
          </p>
          <div className="cards">
            {PROBLEMS.map((item) => (
              <article key={item.title} className="card">
                <h3>{item.title}</h3>
                <p>{item.body}</p>
              </article>
            ))}
          </div>
        </section>

        <section className="landing-section" aria-labelledby="solution">
          <h2 id="solution">How Vane helps</h2>
          <div className="cards">
            {FEATURES.map((item) => (
              <article key={item.title} className="card">
                <h3>{item.title}</h3>
                <p>{item.body}</p>
              </article>
            ))}
          </div>
        </section>

        <section className="landing-section" aria-labelledby="start">
          <h2 id="start">Start in a minute</h2>
          <ol className="steps">
            {STEPS.map(([title, body], index) => (
              <li key={title}>
                <span className="step-number" aria-hidden="true">
                  {index + 1}
                </span>
                <div>
                  <h3>{title}</h3>
                  <p>{body}</p>
                </div>
              </li>
            ))}
          </ol>
          <div className="hero-actions">{primary}</div>
        </section>
      </main>

      <footer className="landing-footer muted small">
        Vane: one API for every Gemini model.
      </footer>
    </div>
  );
}
