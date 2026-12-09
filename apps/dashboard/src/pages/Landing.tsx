import { useState, type CSSProperties, type FormEvent } from 'react';
import { useSession } from '../account/session.js';
import { CopyButton } from '../components/CopyButton.js';
import { Logo, LogoMark } from '../components/Logo.js';
import { Link } from '../Link.js';
import { costMicros, usd } from '../money.js';
import { navigate } from '../router.js';

/**
 * Providers Vane is built to put behind one API. Gemini, DeepSeek and OpenAI
 * are served today; Claude is shown as coming soon, never as available.
 */
const PROVIDERS = [
  {
    id: 'claude',
    name: 'Claude',
    maker: 'Anthropic',
    live: false,
    tilt: -7,
  },
  {
    id: 'openai',
    name: 'ChatGPT',
    maker: 'OpenAI',
    live: true,
    tilt: 4,
  },
  {
    id: 'gemini',
    name: 'Gemini',
    maker: 'Google',
    live: true,
    tilt: -4,
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    maker: 'DeepSeek',
    live: true,
    tilt: 7,
  },
] as const;

type ProviderId = (typeof PROVIDERS)[number]['id'];

const PROVIDER_NOTES: Record<ProviderId, string> = {
  claude: 'Anthropic’s Claude models, through the same request format.',
  openai:
    'Eight GPT models, from GPT-4o mini to GPT-6.2 Astra, the family behind ChatGPT.',
  gemini:
    'Seven Gemini models today, from 3.1 Flash-Lite to Gemini 4, priced per token.',
  deepseek:
    'DeepSeek V4.1 Flash and V4-Pro, thinking models with a 1M-token context, priced per token.',
};

const providerLogo = (id: ProviderId) => `/providers/${id}.svg`;

/**
 * The routing example: an `auto` request that Vane routed to its default,
 * gemini-3.1-flash-lite, 12 tokens in and 20 out, at that model's account
 * price ($0.275 in / $1.65 out per million tokens).
 */
const EXAMPLE_PRICE = { input_per_1m_usd: 0.275, output_per_1m_usd: 1.65 };
const EXAMPLE = { input: 12, output: 20 };
const exampleCost = costMicros(EXAMPLE_PRICE, EXAMPLE.input, EXAMPLE.output);

/**
 * Example activity, priced exactly as the ledger would charge it at the
 * account prices in config/models/gemini.overrides.yaml,
 * config/models/deepseek.yaml and config/models/openai.yaml (list price + 10%).
 * Update these with them.
 */
const LEDGER = (() => {
  const rows = [
    {
      what: 'Free credit for signing up',
      model: '',
      tokens: '',
      delta: 1_000_000,
    },
    {
      what: 'Request',
      model: 'gemini-3.1-flash-lite',
      tokens: '12 / 20',
      delta: -exampleCost,
    },
    {
      what: 'Request',
      model: 'gpt-6.1-terra',
      tokens: '1,204 / 356',
      delta: -costMicros(
        { input_per_1m_usd: 1.1, output_per_1m_usd: 5.5 },
        1204,
        356,
      ),
    },
    {
      what: 'Request',
      model: 'deepseek-v4-pro',
      tokens: '86 / 412',
      delta: -costMicros(
        { input_per_1m_usd: 1.452, output_per_1m_usd: 4.356 },
        86,
        412,
      ),
    },
  ];
  let balance = 0;
  return rows
    .map((row) => ({ ...row, balance: (balance += row.delta) }))
    .reverse();
})();

const COMPARE = [
  {
    without:
      'Anthropic, OpenAI, Google and DeepSeek each ship their own SDK, request format and quirks. Switching providers means rewriting the call.',
    title: 'One request format for every provider',
    with: 'Vane speaks the OpenAI API. Point the client you already use at Vane, change two lines, and switch models by changing one string.',
  },
  {
    without:
      'When an upstream slows down or starts failing, your app fails with it unless you build retries and failover yourself.',
    title: 'Routing that routes around trouble',
    with: 'Name a model or send "auto". Vane skips unhealthy upstreams, retries, and falls back to another model when a call fails.',
  },
  {
    without:
      'Spend arrives as one number at the end of the month. Nobody can say what a single request or feature cost.',
    title: 'A price on every reply',
    with: 'Prices per million tokens are listed up front. Each request is metered to the micro-dollar and lands in your activity.',
  },
];

export function Landing() {
  const { state } = useSession();
  const signedIn = state.status === 'signed-in';
  const base = `${location.origin}/v1`;
  const python = `import os
from openai import OpenAI

client = OpenAI(
    base_url="${base}",
    api_key=os.environ["VANE_API_KEY"],
)

reply = client.chat.completions.create(
    model="auto",
    messages=[{"role": "user", "content": "Which way is the wind blowing?"}],
)`;

  const cta = signedIn ? (
    <Link to="/app/chat" className="lp-cta">
      Open the playground
    </Link>
  ) : (
    <Link to="/signup" className="lp-cta">
      Get an API key
    </Link>
  );

  return (
    <div className="lp">
      <header className="lp-nav">
        <Link to="/" className="lp-wordmark" aria-label="Vane home">
          <Logo />
        </Link>
        <nav aria-label="Main">
          <a href="#models" className="lp-navlink lp-hide-narrow">
            Models
          </a>
          <a href="#how" className="lp-navlink lp-hide-narrow">
            How it works
          </a>
          <a href="#pricing" className="lp-navlink lp-hide-narrow">
            Pricing
          </a>
          {signedIn ? (
            <Link to="/app/chat" className="lp-navbutton">
              Open app
            </Link>
          ) : (
            <>
              <Link to="/login" className="lp-navlink">
                Log in
              </Link>
              <Link to="/signup" className="lp-navbutton">
                Sign up
              </Link>
            </>
          )}
        </nav>
      </header>

      <main>
        <section className="lp-hero" aria-labelledby="lp-title">
          <ProviderRow />
          <h1 id="lp-title" className="lp-display">
            <span className="lp-line lp-ink">
              One API for every AI&nbsp;model.
            </span>
            <span className="lp-line">
              Call <Pill id="claude" />, <Pill id="openai" />,
            </span>
            <span className="lp-line">
              <Pill id="gemini" /> and <Pill id="deepseek" />.
            </span>
          </h1>
          <p className="lp-availability">
            <span className="lp-live-dot" aria-hidden="true" />
            Gemini, DeepSeek and ChatGPT are live today. Claude is coming soon.
          </p>
          <p className="lp-lede">
            Vane is one <strong>OpenAI-compatible</strong> endpoint in front of
            the AI providers you use. Send one request format, let Vane route
            each call to a healthy model, and pay only for the tokens it used.
          </p>
          {signedIn ? (
            <div className="lp-actions">{cta}</div>
          ) : (
            <SignupCapsule />
          )}
          <p className="lp-fine">
            <TagIcon />
            $1.00 of free credit to start. No card needed.
          </p>
        </section>

        <section id="models" className="lp-band" aria-labelledby="lp-models">
          <div className="lp-band-head">
            <p className="lp-label">Models</p>
            <h2 id="lp-models" className="lp-heading">
              The providers you use, behind one key.
            </h2>
            <p className="lp-body">
              Every provider is called the same way, billed the same way and
              shows up in the same activity log.
            </p>
          </div>
          <ul className="lp-providers">
            {PROVIDERS.map((provider) => (
              <li key={provider.id} className="lp-provider">
                <span className="lp-provider-tile">
                  <img src={providerLogo(provider.id)} alt="" />
                </span>
                <div>
                  <h3 className="lp-subheading">{provider.name}</h3>
                  <p className="lp-maker">{provider.maker}</p>
                </div>
                <span
                  className={
                    provider.live ? 'lp-badge lp-badge-live' : 'lp-badge'
                  }
                >
                  {provider.live ? 'Live' : 'Coming soon'}
                </span>
                <p className="lp-provider-note">
                  {PROVIDER_NOTES[provider.id]}
                </p>
              </li>
            ))}
          </ul>
        </section>

        <section id="how" className="lp-section" aria-labelledby="lp-how">
          <div className="lp-section-head">
            <p className="lp-label">How it works</p>
            <h2 id="lp-how" className="lp-heading">
              Send <code>auto</code>. Vane picks a healthy model and tells you
              what it cost.
            </h2>
            <p className="lp-body">
              Name a model, or let Vane choose. It skips upstreams that are
              failing, retries, and reports the tokens and price of every reply.
            </p>
          </div>
          <Instrument />
        </section>

        <section className="lp-section" aria-labelledby="lp-switch">
          <div className="lp-section-head">
            <p className="lp-label">Integration</p>
            <h2 id="lp-switch" className="lp-heading">
              Change two lines. Keep the rest of your code.
            </h2>
            <p className="lp-body">
              Any OpenAI client works: set the base URL to Vane and use your
              Vane key.
            </p>
          </div>
          <figure className="lp-code">
            <figcaption>
              <span>example.py</span>
              <CopyButton text={python} />
            </figcaption>
            <pre>
              <code>
                {python.split('\n').map((line, index) => (
                  <span
                    key={index}
                    className={
                      line.includes('base_url') || line.includes('api_key')
                        ? 'lp-changed'
                        : undefined
                    }
                  >
                    {line}
                    {'\n'}
                  </span>
                ))}
              </code>
            </pre>
          </figure>
        </section>

        <section className="lp-section" aria-labelledby="lp-why">
          <div className="lp-section-head">
            <p className="lp-label">Why Vane</p>
            <h2 id="lp-why" className="lp-heading">
              Calling AI from a real product is more than one HTTP request.
            </h2>
          </div>
          <ol className="lp-compare">
            {COMPARE.map((row) => (
              <li key={row.title}>
                <p className="lp-without">
                  <span className="lp-label">Without Vane</span>
                  {row.without}
                </p>
                <div className="lp-with">
                  <h3 className="lp-subheading">{row.title}</h3>
                  <p>{row.with}</p>
                </div>
              </li>
            ))}
          </ol>
        </section>

        <section
          id="pricing"
          className="lp-section lp-ledger-section"
          aria-labelledby="lp-pricing"
        >
          <div className="lp-section-head">
            <p className="lp-label">Pricing</p>
            <h2 id="lp-pricing" className="lp-heading">
              Pay per token, and see where every cent went.
            </h2>
            <ul className="lp-points">
              <li>
                Each model has a published price per million input and output
                tokens, shown in the app before you send anything.
              </li>
              <li>
                Output includes any thinking tokens a model uses. Nothing else
                is added.
              </li>
              <li>Cache hits cost nothing.</li>
            </ul>
          </div>
          <figure className="lp-ledger">
            <figcaption>Your activity · example</figcaption>
            <table>
              <thead>
                <tr>
                  <th scope="col">Description</th>
                  <th scope="col" className="lp-num lp-hide-narrow">
                    Tokens in / out
                  </th>
                  <th scope="col" className="lp-num">
                    Amount
                  </th>
                  <th scope="col" className="lp-num">
                    Balance
                  </th>
                </tr>
              </thead>
              <tbody>
                {LEDGER.map((row) => (
                  <tr key={row.what + row.model}>
                    <td>
                      {row.what}
                      {row.model && (
                        <span className="lp-tokens">{row.model}</span>
                      )}
                      {row.tokens && (
                        <span className="lp-show-narrow lp-tokens">
                          {row.tokens} tokens
                        </span>
                      )}
                    </td>
                    <td className="lp-num lp-hide-narrow">{row.tokens}</td>
                    <td
                      className={`lp-num ${row.delta > 0 ? 'lp-credit' : ''}`}
                    >
                      {row.delta > 0 ? '+' : ''}
                      {usd(row.delta)}
                    </td>
                    <td className="lp-num">{usd(row.balance)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </figure>
        </section>

        <section className="lp-close" aria-labelledby="lp-start">
          <div className="lp-close-inner">
            <ProviderRow small />
            <h2 id="lp-start" className="lp-heading">
              Your first request is a minute away.
            </h2>
            <ol className="lp-steps">
              <li>
                <span className="lp-step">1</span>Sign up with an email and
                password. Your $1.00 of credit is waiting.
              </li>
              <li>
                <span className="lp-step">2</span>Create an API key. It is shown
                once and stored only as a hash.
              </li>
              <li>
                <span className="lp-step">3</span>Call the API from your code,
                or try a model in the playground first.
              </li>
            </ol>
            <div className="lp-actions">{cta}</div>
          </div>
        </section>
      </main>

      <footer className="lp-footer">
        <span className="lp-wordmark">
          <Logo />
        </span>
        <span>One API for every AI model, billed per token.</span>
        <nav aria-label="Footer">
          {signedIn ? (
            <Link to="/app/chat">Open app</Link>
          ) : (
            <>
              <Link to="/login">Log in</Link>
              <Link to="/signup">Sign up</Link>
            </>
          )}
        </nav>
      </footer>
    </div>
  );
}

/** A highlighted provider name with its logo, used inside the headline. */
function Pill({ id }: { id: ProviderId }) {
  const provider = PROVIDERS.find((p) => p.id === id)!;
  return (
    <span className="lp-pill">
      <img src={providerLogo(id)} alt="" className="lp-pill-logo" />
      {provider.name}
    </span>
  );
}

/**
 * The provider tiles with Vane's mark in the middle: many models, one key.
 * Decorative: the same names are in the headline and the Models section.
 */
function ProviderRow({ small = false }: { small?: boolean }) {
  const [left, right] = [PROVIDERS.slice(0, 2), PROVIDERS.slice(2)];
  const tile = (provider: (typeof PROVIDERS)[number]) => (
    <span
      key={provider.id}
      className="lp-tile"
      style={{ '--tilt': `${provider.tilt}deg` } as CSSProperties}
    >
      <img src={providerLogo(provider.id)} alt="" />
    </span>
  );
  return (
    <div
      className={small ? 'lp-tiles lp-tiles-small' : 'lp-tiles'}
      aria-hidden="true"
    >
      {left.map(tile)}
      <span className="lp-tile lp-tile-vane">
        {!small && (
          <span className="lp-annotation">
            one key
            <svg viewBox="0 0 60 40" width="44" height="30">
              <path
                d="M4 6c22-4 40 4 46 26"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
              />
              <path
                d="M42 26l8 8 5-10"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </span>
        )}
        <LogoMark size={small ? 40 : 60} />
      </span>
      {right.map(tile)}
    </div>
  );
}

/** Email first, password on the next page: the address is carried over. */
function SignupCapsule() {
  const [email, setEmail] = useState('');
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const value = email.trim();
    navigate(value ? `/signup?email=${encodeURIComponent(value)}` : '/signup');
  };
  return (
    <form className="lp-capsule" onSubmit={submit}>
      <label className="visually-hidden" htmlFor="lp-email">
        Email address
      </label>
      <input
        id="lp-email"
        type="email"
        autoComplete="email"
        placeholder="name@example.com"
        value={email}
        onChange={(event) => setEmail(event.target.value)}
      />
      <button type="submit" className="lp-cta">
        Get an API key
      </button>
    </form>
  );
}

function TagIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="16"
      height="16"
      aria-hidden="true"
      className="lp-tag"
    >
      <path
        d="M3 12.6V4.5A1.5 1.5 0 0 1 4.5 3h8.1a1.5 1.5 0 0 1 1 .44l7 7a1.5 1.5 0 0 1 0 2.12l-8.1 8.1a1.5 1.5 0 0 1-2.12 0l-7-7A1.5 1.5 0 0 1 3 12.6z"
        fill="#f0794a"
      />
      <circle cx="8" cy="8" r="1.7" fill="#fff" />
    </svg>
  );
}

const ROUTES = [
  { model: 'gemini-3.1-flash-lite', status: 'routed here', chosen: true },
  { model: 'deepseek-flash', status: 'healthy' },
  { model: 'gpt-6.2-sol', status: 'healthy' },
  { model: 'deepseek-v4-pro', status: 'healthy' },
];

/**
 * The hero's focal object: one request, the vane pointing at the model Vane
 * chose, and the reply's metered cost.
 */
function Instrument() {
  return (
    <figure className="lp-instrument" aria-labelledby="lp-instrument-caption">
      <figcaption id="lp-instrument-caption" className="lp-instrument-head">
        <span className="lp-label">Example request</span>
        <code>
          POST /v1/chat/completions <b>model: "auto"</b>
        </code>
      </figcaption>
      <div className="lp-instrument-body">
        <svg className="lp-dial" viewBox="-60 -60 120 120" aria-hidden="true">
          <circle r="54" className="lp-dial-ring" />
          <circle r="44" className="lp-dial-ring lp-dial-inner" />
          {Array.from({ length: 24 }, (_, i) => (
            <line
              key={i}
              y1={-54}
              y2={i % 6 === 0 ? -46 : -50}
              transform={`rotate(${i * 15})`}
              className="lp-dial-tick"
            />
          ))}
          {(
            [
              ['N', 0, -37],
              ['E', 37, 0],
              ['S', 0, 37],
              ['W', -37, 0],
            ] as const
          ).map(([letter, x, y]) => (
            <text key={letter} x={x} y={y} className="lp-dial-letter">
              {letter}
            </text>
          ))}
          <g className="lp-needle">
            <path d="M-24 0H18" className="lp-needle-shaft" />
            <path d="M29 0L16 -6.5V6.5Z" className="lp-needle-head" />
            <path
              d="M-24 0l-5 -6M-24 0l-5 6M-18 0l-5 -6M-18 0l-5 6"
              className="lp-needle-tail"
            />
          </g>
          <circle r="3.5" className="lp-needle-pivot" />
        </svg>
        <ul className="lp-routes">
          {ROUTES.map((route) => (
            <li
              key={route.model}
              className={route.chosen ? 'lp-route lp-chosen' : 'lp-route'}
            >
              <span className="lp-dot" aria-hidden="true" />
              <span className="lp-model">{route.model}</span>
              <span className="lp-status">{route.status}</span>
            </li>
          ))}
        </ul>
      </div>
      <div className="lp-readout">
        <span>
          <span className="lp-label">Reply</span> 200 OK, streamed
        </span>
        <span>
          {EXAMPLE.input} in · {EXAMPLE.output} out tokens
        </span>
        <strong>{usd(exampleCost)}</strong>
      </div>
    </figure>
  );
}
