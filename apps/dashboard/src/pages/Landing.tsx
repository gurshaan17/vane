import { useSession } from '../account/session.js';
import { CopyButton } from '../components/CopyButton.js';
import { Link } from '../Link.js';
import { costMicros, usd } from '../money.js';

/**
 * The example in the hero is a real exchange: an `auto` request that Vane
 * routed to gemini-3.1-flash-lite, 12 tokens in and 20 out, at that model's
 * account price ($0.275 in / $1.65 out per million tokens).
 */
const EXAMPLE_PRICE = { input_per_1m_usd: 0.275, output_per_1m_usd: 1.65 };
const EXAMPLE = { input: 12, output: 20 };
const exampleCost = costMicros(EXAMPLE_PRICE, EXAMPLE.input, EXAMPLE.output);

/**
 * Example activity, priced exactly as the ledger would charge it at the
 * account prices in config/models/gemini.overrides.yaml (list price + 10%).
 * Update these with the overrides.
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
      model: 'gemini-4-hydrogen',
      tokens: '1,204 / 356',
      delta: -costMicros(
        { input_per_1m_usd: 1.65, output_per_1m_usd: 8.25 },
        1204,
        356,
      ),
    },
    {
      what: 'Request',
      model: 'gemini-3.5-flash-lite',
      tokens: '86 / 412',
      delta: -costMicros(
        { input_per_1m_usd: 0.33, output_per_1m_usd: 2.75 },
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
      'Every provider ships its own SDK, request format and quirks. Trying another model means rewriting the call.',
    title: 'One request format',
    with: 'Vane speaks the OpenAI API. Point the client you already use at Vane, change two lines, and keep streaming as it is.',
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
          <VaneGlyph />
          Vane
        </Link>
        <nav aria-label="Main">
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
          <Isobars />
          <div className="lp-hero-copy">
            <p className="lp-label">OpenAI-compatible API for Gemini</p>
            <h1 id="lp-title" className="lp-display">
              Every Gemini model, one key, and the cost of every&nbsp;reply.
            </h1>
            <p className="lp-lede">
              Vane is a gateway in front of Google’s Gemini models. Send
              OpenAI-style requests; Vane routes each one to a healthy model and
              charges your balance for exactly the tokens it used.
            </p>
            <div className="lp-actions">
              {cta}
              {!signedIn && (
                <Link to="/login" className="lp-textlink">
                  Log in
                </Link>
              )}
            </div>
            <p className="lp-fine">
              $1.00 of free credit to start. No card needed.
            </p>
          </div>
          <Instrument />
        </section>

        <section id="how" className="lp-section" aria-labelledby="lp-how">
          <div className="lp-section-head">
            <p className="lp-label">01 · Switch</p>
            <h2 id="lp-how" className="lp-heading">
              Change two lines. Keep the rest of your code.
            </h2>
            <p className="lp-body">
              Any OpenAI client works: set the base URL to Vane and use your
              Vane key. Pick a model by name, or send <code>auto</code> and let
              Vane choose.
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
            <p className="lp-label">02 · Why</p>
            <h2 id="lp-why" className="lp-heading">
              Calling a model from a real product is more than one HTTP request.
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
            <p className="lp-label">03 · Pay</p>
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
            <figcaption className="lp-label">
              Your activity · example
            </figcaption>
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
                or try any model in the playground first.
              </li>
            </ol>
            <div className="lp-actions">{cta}</div>
          </div>
        </section>
      </main>

      <footer className="lp-footer">
        <span className="lp-wordmark">
          <VaneGlyph />
          Vane
        </span>
        <span>OpenAI-compatible access to Gemini, billed per token.</span>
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

/** The small weather-vane arrow used in the wordmark. */
function VaneGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
      <path
        d="M3 12h15"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
      <path d="M22 12l-6-4v8z" fill="var(--lp-needle)" />
      <path
        d="M3 12l-1.5-3.5M3 12l-1.5 3.5M6 12l-1.5-3.5M6 12l-1.5 3.5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** Faint pressure lines behind the instrument; decoration only. */
function Isobars() {
  return (
    <svg
      className="lp-isobars"
      viewBox="0 0 800 600"
      preserveAspectRatio="xMidYMid slice"
      aria-hidden="true"
    >
      {[0, 1, 2, 3, 4, 5, 6].map((i) => (
        <ellipse
          key={i}
          cx="560"
          cy="300"
          rx={90 + i * 62}
          ry={60 + i * 44}
          transform={`rotate(-14 560 300)`}
        />
      ))}
    </svg>
  );
}

const ROUTES = [
  { model: 'gemini-3.1-flash-lite', status: 'routed here', chosen: true },
  { model: 'gemini-3.5-flash-lite', status: 'healthy' },
  { model: 'gemini-3.6-flash', status: 'healthy' },
  { model: 'gemini-4-neon', status: 'healthy' },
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
