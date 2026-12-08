# Accounts, credits and playground plan

This plan turns Vane from a self-hosted gateway into a service people can sign
up for. A visitor creates an account with email and password and gets $1 of
free credit. They can then create API keys for their own code, or chat in the
browser playground. Both use the synced Gemini models and draw on the same
credit balance.

## Decisions

| Topic              | Decision                                                             |
| ------------------ | -------------------------------------------------------------------- |
| Name               | Vane                                                                 |
| Sign-up            | Email and password only. No OAuth, OTP or email provider for now.    |
| Starting credit    | $1.00 per new account                                                |
| Pricing            | Google's list price per model plus a 10% markup                      |
| Upstream cost      | Paid from the operator's prepaid Google credits                      |
| Buying credits     | Not in scope. No payment provider; an admin can add credits by hand. |
| Ops dashboard      | Kept as it is, moved to `/admin` behind the admin key                |
| Playground history | Kept in the browser only, not stored on the server                   |

## User journey

```
Landing page (/)  ──►  Sign up (email + password)  ──►  account gets $1.00
                                     │
                    ┌────────────────┴────────────────┐
                    ▼                                 ▼
        A) API keys (/app/keys)            B) Playground (/app/chat)
        create a key, shown once           pick a Gemini model and chat
        use it with any OpenAI SDK         streamed, charged to the balance
                    │                                 │
                    └──────► Usage and credits ◄──────┘
                      (/app/usage: balance, history, cost per request)
```

Both paths go through the same gateway, the same models and the same billing.
The only difference is how the caller logs in: API clients send
`Authorization: Bearer <key>`, and the playground uses a session cookie, so
raw API keys never live in the browser.

## Design

### Accounts

- Passwords are hashed with Node's built-in `scrypt` (random salt per user,
  compared in constant time). The minimum length is 10 characters.
- Logging in creates a random session token. The browser gets it as an
  `httpOnly`, `Secure`, `SameSite=Lax` cookie; MongoDB stores only its
  SHA-256 hash. Sessions expire after 7 days via a TTL index.
- Requests that change state with a cookie must send
  `Content-Type: application/json`, which blocks plain cross-site form posts.
- Sign-up and login are rate-limited by IP and by email, to slow down password
  guessing and mass account creation.
- With no email provider there is no address verification and no
  self-service password reset. An admin can reset a password for now.

### API keys

- Format: `vane_sk_` followed by 32 random bytes in base62. The full key is
  shown once when it is created.
- MongoDB stores the SHA-256 hash, a display prefix (`vane_sk_ab12…`), a name,
  `createdAt`, `lastUsedAt` and `revokedAt`.
- Users can create, list, rename and revoke keys, up to 10 active keys each.
- The gateway's `Authenticator` checks the YAML-configured keys first, then
  MongoDB. Database lookups are cached for 30 seconds; revoking a key clears
  its cache entry on that instance.
- If MongoDB is unreachable, database keys are refused rather than allowed
  through. Keys from the YAML config, admin keys included, keep working.
- User keys get the `client` role, access to every synced model, and default
  limits of 60 requests and 100k tokens per minute and 4 concurrent requests.

### Credits and pricing

- Balances are whole numbers of micro-dollars (1 credit = $0.000001), so the
  $1.00 grant is 1,000,000 credits. Whole numbers avoid floating-point
  rounding. The UI shows dollars.
- Each model has a Google list price for input and output tokens, kept in
  `config/models/gemini.overrides.yaml` so `models:sync` never loses it.
  A global `billing.markup: 0.10` setting is applied on top:

  ```
  charge = ceil((inTokens × inPrice + outTokens × outPrice) × 1.10)
  ```

- A model with no price is not offered to user keys, so nothing is ever
  served for free by accident.
- Every request is charged in two steps:
  1. **Hold.** Before calling Gemini, estimate the worst case: the prompt
     tokens plus `max_tokens` (or `billing.defaultOutputTokens`, 8192), at the
     model's price (for `auto`, the highest price it could pick). One atomic
     update on the user document checks the balance, subtracts the amount and
     records the hold:
     `updateOne({_id, status: 'active', balance: {$gte: n}}, {$inc: {balance: -n}, $push: {holds: …}})`.
     If it fails, the caller gets `402 insufficient_credits`.
  2. **Settle.** When the response ends, compute the real charge from the
     reported usage (output includes thinking tokens, which only
     `total_tokens` counts) and return the rest of the hold, again in one
     update that also removes the hold, so a retried settlement never charges
     twice. A stream that ends without usage (for example one the client
     stops) is charged at about four characters per token for the text it
     delivered. A request that fails before any output, a cache hit and a
     coalesced duplicate cost nothing.
- Usage above the hold is still charged and can leave a small negative
  balance; the next request is then refused.
- Every charge, grant and admin adjustment is also written to a `ledger`
  collection with a reason (`signup_grant`, `request`, `admin_adjustment`),
  the request ID, the model and the token counts. The ledger is the audit
  trail and the source of the usage page.
- A hold still open after 10 minutes (for example after a crash) is returned
  uncharged by a sweep that runs every minute.

### Playground

- Calls the same `/v1/chat/completions` endpoint with the session cookie.
  The gateway treats the user's session as their principal, so limits and
  billing behave exactly as for an API key.
- Model picker from `/v1/models`, streamed replies, a stop button, and the
  cost of each reply with the remaining balance.
- Conversations are kept in `localStorage`, not on the server.

### Frontend

The dashboard app gets a router and a sidebar:

| Route        | Page                             | Access    |
| ------------ | -------------------------------- | --------- |
| `/`          | Landing page                     | public    |
| `/signup`    | Sign up                          | public    |
| `/login`     | Log in                           | public    |
| `/app/keys`  | API keys                         | signed in |
| `/app/chat`  | Playground                       | signed in |
| `/app/usage` | Balance and usage history        | signed in |
| `/ops`       | Current ops dashboard, unchanged | admin key |

The ops page lives at `/ops` rather than `/admin`, because `/admin/*` is the
path the dev proxy forwards to the gateway's admin API.

The landing page explains what Vane is and what it solves: one
OpenAI-compatible endpoint for many models, with routing, failover, rate
limits and pay-as-you-go credits. It has a short code sample and a sign-up
button.

The cookie only works if the frontend and the API share one domain. Locally
the Vite dev server proxies `/v1` and `/account` to the gateway; in production
a reverse proxy does the same.

### MongoDB collections

| Collection | Fields                                                                          | Indexes                                |
| ---------- | ------------------------------------------------------------------------------- | -------------------------------------- |
| `users`    | email, passwordHash, balance, holds, status, createdAt                          | unique `email`, `holds.at`             |
| `sessions` | tokenHash, userId, createdAt, expiresAt                                         | unique `tokenHash`, TTL on `expiresAt` |
| `apiKeys`  | hash, prefix, userId, name, createdAt, lastUsedAt, revokedAt                    | unique `hash`, `userId` + `createdAt`  |
| `ledger`   | userId, delta, reason, at, balanceAfter, requestId, holdId, model, tokens, note | `userId` + `at`, unique `holdId`       |

Open holds live inside the user document, so the balance and its holds always
change together without a transaction.

Emails are stored lowercased and trimmed.

### New HTTP endpoints

On the public gateway port:

```
POST   /account/signup        { email, password }  → session cookie, $1 grant
POST   /account/login         { email, password }  → session cookie
POST   /account/logout
GET    /account/me            → email, balance
GET    /account/keys          → keys (prefix, name, dates; never the key)
POST   /account/keys          { name } → full key, shown once
PATCH  /account/keys/:id      { name }
DELETE /account/keys/:id      → revoke
GET    /account/usage         → ledger entries, paginated
```

On the admin port:

```
GET    /admin/users                     → list and search users
GET    /admin/users/:id                 → user, keys, recent usage
POST   /admin/users/:id/credits         { amountUsd, note }  (negative deducts)
POST   /admin/users/:id/disable
POST   /admin/users/:id/enable
POST   /admin/users/:id/password        { password }  (signs the user out)
```

## Build steps

Each step is a small commit pushed to `main` once tests, typecheck, lint and
prettier pass.

Steps 1–12 are done; each landed as its own commit. Step 13 is left to the
operator.

1. **Database setup.** MongoDB client module, `database` config section,
   index creation at startup, and the database in `/readyz`.
2. **Accounts API.** Sign-up, login, logout and `me`, with password hashing,
   sessions and rate limits.
3. **API keys API.** Create, list, rename, revoke; the `Authenticator` also
   checks MongoDB keys and session cookies.
4. **Pricing.** Input and output prices in the overrides file, the 10%
   markup setting, and the price shown in `/v1/models`.
5. **Credits.** Balances, the ledger and the $1 sign-up grant.
6. **Charging.** Hold and settle on every chat request, streaming
   included, `402 insufficient_credits`, and the sweep for abandoned holds.
7. **Admin endpoints.** List users, add credits, disable, reset password.
8. **Frontend structure.** Router, sidebar, session handling, sign-up and
   login pages; the ops dashboard moves to `/ops`.
9. **API keys page.**
10. **Playground.**
11. **Usage and credits page.**
12. **Landing page.**
13. **Deployment.** Same-domain reverse proxy, HTTPS, secrets, and a MongoDB
    user with `readWrite` on `vane` only.

Steps 1–7 are backend only and can be tested with `curl`. Steps 8–12 are the
user-facing part.

## Risks and limits

- **Free-credit abuse.** Without email verification, one person can make
  many accounts to collect the $1 grant. Sign-up rate limits slow this down;
  a captcha or email verification can come later.
- **No password reset** until an email provider is added.
- **Google credits run out.** The gateway pays Google from the operator's
  prepaid credits. When they run out, Google returns errors and every user's
  requests fail. Watch the balance in the Google Cloud console.
- **Atlas network access.** Atlas only accepts connections from IP addresses
  on its allowlist. Development machines with changing addresses lose access
  until the allowlist is updated.
