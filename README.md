# Inference Gateway

Single-instance OpenAI-compatible inference gateway in TypeScript. The design is in [docs/SPEC.md](docs/SPEC.md); the delivery checklist is in [docs/IMPLEMENTATION.md](docs/IMPLEMENTATION.md).

The repository provides an OpenAI-compatible gateway with pooled mock workers, official-SDK-verified JSON/SSE chat and model listing, task analysis with explicit-model capability checks, baseline routing, bounded retries, per-worker circuit breakers and a bounded per-model dispatch queue. Authentication, caching, the admin plane and adaptive routing remain later phases; use it locally until those protections land.

## Requirements and installation

Use Node.js 22 and pnpm 10.14.0. With nvm installed:

```sh
nvm install
nvm use
corepack enable
corepack prepare pnpm@10.14.0 --activate
pnpm install --frozen-lockfile
```

## Development

From the repository root:

```sh
pnpm dev
```

This builds the shared package first, then watches the gateway and mock worker. Rebuild shared with `pnpm --filter @gateway/shared build` after changing its exports.

Default ports:

| Service     | Port | Endpoint                                         |
| ----------- | ---- | ------------------------------------------------ |
| Gateway     | 8080 | `/healthz`, `/v1/models`, `/v1/chat/completions` |
| Mock worker | 8081 | `/health`, `/v1/models`, `/v1/chat/completions`  |

The current mock port will need to change when a separate gateway admin listener is added.

## Compiled startup

```sh
pnpm build
```

Start these in separate terminals:

```sh
pnpm start:mock
```

```sh
pnpm start:gateway
```

Build order follows workspace dependencies. Each package emits JavaScript and declarations into its own `dist/`. Shared exports resolve to compiled ESM and declarations; production startup uses Node directly.

## Configuration

`config/gateway.yaml` supplies the gateway settings, model registry and worker definitions. Its default path resolves relative to the gateway module and works for both source and compiled startup. Keep the `config/` directory alongside `apps/` when deploying this scaffold.

| Variable         | Purpose                                                              | Default                          |
| ---------------- | -------------------------------------------------------------------- | -------------------------------- |
| `GATEWAY_CONFIG` | YAML path; relative paths resolve from the process working directory | Repository `config/gateway.yaml` |
| `PORT`           | Mock worker listening port                                           | `8081`                           |

The local configuration needs no secrets. `config/deployment.example.yaml` demonstrates the full schema, including canonical model mappings and placeholder quality scores. Loading that example requires `KEY_TEAM_A_SHA256`, `KEY_BENCH_SHA256` (64 hexadecimal SHA-256 characters each), and `VLLM_API_KEY`. Its vLLM backend remains a deployment proposal: the running gateway accepts `backend: mock` and `backend: gemini` workers and rejects other backends at startup. Authentication and adaptive routing remain pending.

Configuration is validated before listening. Unknown fields, duplicate IDs or aliases, invalid references, nonpositive capacities/timeouts and selector weights that do not sum to one fail with field paths. Defaults are defined in `packages/shared/src/config.ts`. Worker credentials use `apiKeyEnv`; literal secrets and URL credentials are rejected. Missing required environment secrets fail startup. Do not commit `.env` files.

A config may list files under `include` (paths relative to that config). Their `models` and `workers` lists are appended to its own before validation; included files may contain only those two sections and do not nest. Reloads re-read them. Workers may override `health.probeIntervalMs`, `probeTimeoutMs` and `degradedLatencyMs`; an unhealthy worker is still re-probed at the global interval.

The loader separates YAML reading, schema validation and secret resolution. Call `redactConfig` before serializing a resolved configuration; it replaces API key hashes and worker credentials with `[REDACTED]`. Never log the raw resolved object.

## Gemini models

The gateway can serve every stable Gemini chat model your Google AI Studio key can use, named `gemini/<google name>` (for example `gemini/gemini-3.5-flash`).

1. Put `GEMINI_API_KEY`, `MONGODB_URI` and the operator key (`GATEWAY_ADMIN_KEY` and its SHA-256 in `KEY_ADMIN_SHA256`) in `.env` (see `.env.example`).
2. `pnpm models:sync gemini` writes `config/models/gemini.yaml`. It lists Google's models, keeps chat models that are not preview, experimental or `-latest` aliases (a preview named under `include` in the overrides is kept; `gemini-3.1-pro-preview` is), and checks each with one tiny chat call. Models the key cannot call (retired, no access) are removed; a transient failure (429, 5xx, network) keeps the previous entry. Use `--dry-run` to preview and `--reload` to reload a running gateway. Do not edit the generated file; put exclusions, quality scores, prices, extra capabilities and worker settings in `config/models/gemini.overrides.yaml`.
3. `pnpm build && pnpm start:gemini` (or `pnpm dev:gemini`) starts the gateway with `config/gateway.gemini.yaml`, loading `.env`.

The `gemini` backend talks to Google's OpenAI-compatible endpoint with the key as a bearer token, requires HTTPS outside loopback, uses one `/models` call as its health probe (once a minute while serving) and asks for stream usage so token quotas use real counts. Generated specs carry placeholder quality, so `auto` mostly chooses on latency and cost until overrides add real scores. Gemini models advertise chat, streaming, vision, tools and JSON mode; Gemma models chat and streaming only, and include their reasoning inline in the reply.

## DeepSeek models

The same gateway also serves DeepSeek's two chat models, `deepseek/deepseek-flash` (DeepSeek-V4.1-Flash, accepts images) and `deepseek/deepseek-v4-pro` (DeepSeek-V4-Pro, text only), from the hand-maintained `config/models/deepseek.yaml`. Put `DEEPSEEK_API_KEY` in `.env`; `config/gateway.gemini.yaml` includes the catalog, so `pnpm start:gemini` serves Gemini and DeepSeek together.

The `deepseek` backend talks to `https://api.deepseek.com` with the key as a bearer token, requires HTTPS outside loopback, probes with one `/models` call a minute and asks for stream usage. Both models think by default and return the thinking as `reasoning_content`; thinking tokens are counted in `completion_tokens` and billed as output. Accounts pay DeepSeek's peak price plus the markup at every hour (DeepSeek charges half off-peak), and cached input at the full input price.

## OpenAI models

The same gateway serves 24 OpenAI chat models from the hand-maintained `config/models/openai.yaml`: the GPT-6 family (`openai/gpt-6.2-astra`, `-6.2-sol`, `-6.1-sol`, `-6.1-terra`, `-6-astra`, `-6-sol`, `-6-luna`), GPT-5.6 (`sol`, `terra`, `luna`), `gpt-5.5`, `gpt-5.4` and its mini and nano, `gpt-5.2`, `gpt-5.1`, `gpt-5` and its mini and nano, `gpt-4.1` and its mini, `gpt-4o` and its mini, and `o3`, all with vision, tools and JSON mode. The pro and codex models are left out: OpenAI serves them only through its Responses API. Put `OPENAI_API_KEY` in `.env`; `config/gateway.gemini.yaml` includes the catalog.

The `openai` backend talks to `https://api.openai.com/v1`, requires HTTPS outside loopback, probes with one `/models` call a minute and asks for stream usage. It adapts requests to the newer models: `max_tokens` is sent as `max_completion_tokens` (GPT-5 and later refuse the old name), and for GPT-6 and o-series models, which reason before replying, it drops `temperature`, `top_p`, `presence_penalty` and `frequency_penalty`, which those models reject unless left at their defaults. `stop` and `logprobs` are passed through and fail on those models, since dropping them would change the reply.

Accounts pay OpenAI's Standard list price plus the markup, with cached input at the full input price. GPT-6 and GPT-5.x cost more above 272K input tokens, so their `contextWindow` stops at 272000 and longer prompts are refused rather than billed at the short-context price.

## Accounts and credits

With `database` and `accounts` sections (as in `config/gateway.gemini.yaml`), people sign up with an email and password (while `accounts.signupOpen` is on; both shipped configs turn it off, so sign-up answers 403 `signup_invite_only`), get $1 of credit, create API keys and pay per token. Nothing is open: every API call needs an account key, a session cookie or a configured key. See [docs/ACCOUNTS_PLAN.md](docs/ACCOUNTS_PLAN.md) for the design.

```sh
# Sign up (the session cookie goes to the jar), then create a key; the full key is shown once.
curl -c jar -H 'content-type: application/json' \
  -d '{"email":"ada@example.com","password":"a-long-password"}' localhost:8080/account/signup
curl -b jar -H 'content-type: application/json' -d '{"name":"laptop"}' localhost:8080/account/keys

curl localhost:8080/v1/chat/completions -H "authorization: Bearer $VANE_KEY" \
  -H 'content-type: application/json' \
  -d '{"model":"gemini/gemini-3.5-flash-lite","messages":[{"role":"user","content":"Hello"}]}'
```

- **Pricing.** Accounts pay each model's `pricing` (USD per million input and output tokens, set in the overrides file) plus `billing.markup`. `GET /v1/models` shows the marked-up price. Models without a price are not offered to accounts.
- **Charging.** Before a request, the worst case (prompt plus `max_tokens`, or `billing.defaultOutputTokens`) is held from the balance in one atomic update; a balance that cannot cover it gets `402 insufficient_credits`. When the request ends, actual usage is charged (thinking tokens included) and the rest returned. A stream cut short without usage is charged at about four characters per token. Cache hits, coalesced duplicates and failures before any output cost nothing. Usage above the hold can leave a small negative balance, which blocks further requests.
- **Account API** (public port; cookie sessions, JSON bodies): `POST /account/signup`, `/login`, `/logout`; `GET /account/me` (balance in micro-dollars, 1,000,000 = $1); `GET/POST /account/keys`, `PATCH/DELETE /account/keys/:id`; `GET /account/usage` (ledger, newest first, `?limit&before`). Playground conversations live in the `chats` collection: `GET /account/chats` (summaries, most recent first), `GET/PUT/DELETE /account/chats/:id` (the web app picks the id; `PUT` creates or replaces, up to 500 messages and a 4 MiB body). Each account keeps its 100 most recently updated conversations; they are reachable only with a session cookie, never with an API key.
- **Administration** (admin port, operator key): `GET /admin/users` (`?email&limit&before`), `GET /admin/users/:id`, `POST /admin/users/:id/credits` (`{"amountUsd": 5, "note": "…"}`, negative to deduct), `/disable`, `/enable`, `/password`.
- **Limits.** Per account (`accounts.limits`), shared by its keys and session; sign-up and login attempts per address and email (`accounts.attempts`, kept in memory per instance). Behind a reverse proxy set `server.trustProxy: true`, and keep `accounts.session.secureCookie` on with HTTPS.
- **Tests.** `MONGODB_TEST_URI=… pnpm test` also runs the store and end-to-end tests against a real MongoDB, each in a throwaway `vane_test_*` database.

### Web app

`pnpm dashboard` starts the web app on `http://127.0.0.1:5173` (run the gateway with `pnpm dev:gemini` alongside). Its pages:

| Route        | Page                                                        |
| ------------ | ----------------------------------------------------------- |
| `/`          | Landing page                                                |
| `/signup`    | Create an account                                           |
| `/login`     | Log in                                                      |
| `/app/chat`  | Playground: streamed replies, a stop button, cost per reply |
| `/app/keys`  | Create, rename and revoke API keys; quick-start snippets    |
| `/app/usage` | Balance, every charge and credit, and model prices          |
| `/ops`       | Operations dashboard (admin API)                            |

The browser only talks to its own origin, so the session cookie stays first-party. The Vite server proxies `/account` and `/v1` to `GATEWAY_URL` (default `http://127.0.0.1:8080`) and `/admin` to `GATEWAY_ADMIN_URL`, adding `GATEWAY_ADMIN_KEY` on the server side. A production deployment needs a reverse proxy that serves the built app and routes the same paths. Playground history is kept in the browser's `localStorage`, per account.

## HTTP request lifecycle

`createApp(config)` in `apps/gateway/src/app.ts` constructs the gateway without opening a port; `server.ts` loads configuration and starts the listener. Integration tests can inject requests, supply a dispatch function and observe finalization without starting a process.

Chat requests require a nonempty model, a nonempty messages array and an optional boolean `stream`. Validation preserves additional OpenAI fields, tool messages and multimodal content parts. The gateway applies these configurable limits under `server`:

| Setting            | Default | Rejection               |
| ------------------ | ------- | ----------------------- |
| `bodyLimitBytes`   | 1048576 | 413 `request_too_large` |
| `maxMessages`      | 1024    | 413 `request_too_large` |
| `maxHeaderBytes`   | 16384   | 431 `invalid_request`   |
| `maxHeaders`       | 100     | 431 `invalid_request`   |
| `defaultTimeoutMs` | 120000  | 504 `upstream_timeout`  |

Optional extensions use `gateway: { priority, task, cache, timeoutMs, routing }` in the body, or the `x-gateway-*` headers defined in [SPEC.md](docs/SPEC.md#62-gateway-extensions). Each header overrides its corresponding body field. Invalid effective extension values return 400. Priority, task and routing enter the request context; task hints feed the analyzer below, and routing overrides select a baseline strategy. Cache bypass is validated for the later caching phase. Bench role enforcement arrives with authentication in Phase 14.

The deadline starts before body parsing. A timeout extension can shorten it but cannot extend it; timeout headers also cover stalled uploads. The same abort signal reaches upstream I/O and response reads. Disconnects abort outstanding work. One finalizer clears the deadline timer and disconnect/finish listeners, logs the terminal outcome and calls the optional completion observer once.

Every parsed HTTP request returns `x-request-id`. Inbound IDs must match `[A-Za-z0-9][A-Za-z0-9._-]{0,127}`; other values are replaced with a UUID v7. Errors contain `error: { message, type, code, request_id }`, including JSON parsing and limit failures. HTTP parser failures before Fastify creates a request also receive an error envelope and a generated ID. Admission and cache response headers arrive with their owning phases. The mock adapter supports `stream: true` with SSE role/content chunks and `[DONE]`; set `stream_options.include_usage` to request a usage chunk.

## One-worker JSON adapter

`MockWorkerAdapter` owns an Undici keep-alive inference pool with `maxConcurrency` connections and no HTTP pipelining, plus a separate two-connection probe pool. It supports JSON/SSE chat, model and health probes, and optional mock metrics. Active requests carry an abort signal through connection setup, pool waits and JSON reads; response bodies are limited to 16 MiB. HTTP error bodies are discarded without exposing worker messages. Normalized failures carry a kind (`connect`, `timeout`, `http`, `stream`), upstream HTTP status when present and retry eligibility and bounded retry handling.

Explicit model IDs and aliases resolve to a canonical ID, then to the worker-specific name from `workers[].models`. JSON responses and the `x-gateway-model` header report the canonical ID. Successful chat also returns `x-gateway-worker`, `x-gateway-attempts` (actual attempt count) and `x-gateway-fallback`, which is `true` when `auto` dispatches a lower-ranked model. Unknown models return 404 `model_not_found`. Registered models without an eligible worker return 503 `no_healthy_worker`. Model listing exposes the virtual `auto` ID and registered canonical IDs with at least one eligible worker advertising the mapped model.

The adapter removes the `gateway` body field and preserves other inference fields. It constructs upstream headers from an allowlist: JSON content headers, the safe request ID, valid or generated `traceparent`, and the worker's own configured bearer key. Client authorization, cookies and SDK metadata are never forwarded. Upstream transport headers, cookies and request IDs cannot overwrite gateway headers. Redirects are not followed.

`app.close()` closes the owned pool after active work finishes. The compiled server handles SIGINT/SIGTERM by closing the app; bounded draining and forced shutdown remain Phase 17 work. `/readyz` returns 200 only when at least one healthy or degraded worker advertises a configured model; otherwise it returns 503. `/healthz` remains process liveness.

## Workspace commands

| Command                   | Purpose                                              |
| ------------------------- | ---------------------------------------------------- |
| `pnpm build`              | Build packages in dependency order                   |
| `pnpm typecheck`          | Check TypeScript without emitting output             |
| `pnpm lint`               | Run ESLint with TypeScript rules                     |
| `pnpm format`             | Format supported repository files                    |
| `pnpm format:check`       | Check formatting                                     |
| `pnpm test`               | Run configuration and HTTP lifecycle tests           |
| `pnpm test:smoke`         | Build and test compiled services with the OpenAI SDK |
| `pnpm models:sync gemini` | Regenerate the Gemini model catalog                  |
| `pnpm start:gemini`       | Start the compiled gateway serving Gemini models     |
| `pnpm dev:gemini`         | Watch the gateway serving Gemini models              |

The current tests cover configuration, lifecycle behavior, SDK JSON compatibility, model mapping, safe forwarding, error classification, keep-alive reuse and cancellation/cleanup. HTTP tests bind temporary loopback ports. `pnpm test:smoke` starts both compiled services on available local ports with temporary configuration, checks SDK chat/model listing and unknown-model errors, then verifies gateway SIGTERM shutdown and removes its temporary files. Streaming tests cover split UTF-8/SSE boundaries, bounded inspection, missing terminal markers, cancellation, backpressure and timeouts. The compiled smoke check also verifies SDK streaming and usage.

Example JSON request:

```sh
curl http://localhost:8080/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"mock-model","messages":[{"role":"user","content":"Hello"}]}'
```

Architecture review and optional feature proposals: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Reproducible mock worker

The default worker preserves the single-chunk echo behavior. Use a preset (`fast-small`, `slow-large`, or `flaky`) or a JSON settings file for simulations:

```sh
MOCK_PROFILE=fast-small pnpm start:mock
MOCK_CONFIG=config/mock-worker.json MOCK_ENABLE_CONTROL=1 pnpm start:mock
```

Settings from `MOCK_CONFIG` override the preset. The worker binds to `127.0.0.1` by default; set `MOCK_HOST` for container networking. `PORT` defaults to 8081. Controls are disabled unless `MOCK_ENABLE_CONTROL=1`, and both control methods require a loopback peer even when another host is configured.

`GET /__control` returns effective settings, running/waiting counts, request/completion/cancellation counts and time since reset. `POST /__control` accepts a strict command:

```json
{
  "reset": true,
  "profile": "fast-small",
  "settings": {
    "seed": "benchmark-1",
    "capacity": 4,
    "loadMode": "queue",
    "maxQueue": 100
  }
}
```

Settings updates merge at the top level; `models` replaces the whole model map. Invalid updates leave settings unchanged. Reset restores startup settings, clears counters and restarts the degradation clock, then applies the supplied preset/settings. Reset returns 409 while requests are running or queued. Existing requests retain their captured settings; capacity updates affect queue admission immediately.

Per-model settings are `ttftMs`, `tokensPerSecond`, `jitter` (log-normal timing spread), `outputTokens`, `outputDistribution` (`fixed`, `lognormal`, `heavy-tail`), `errorRate` and `hangRate`. Output lengths are capped at 16,384 simulated tokens and respect `max_tokens`/`max_completion_tokens`. The first simulated token echoes the last message and subsequent tokens are numbered. Usage is synthetic, with approximate prompt counts. JSON and SSE responses produce matching text and usage.

Seeded draws depend on canonical request content, not arrival order, request IDs or gateway hints. Chat streaming options do not change draws. Seeds reproduce base timing, output length and fault decisions; wall-clock scheduling, concurrency slowdown and degradation windows still affect observed latency. For comparable runs, reset to the same seed and replay the same arrival trace.

`loadMode: slowdown` applies `1 + slowdownK * max(0, running - capacity) / capacity`, captured at admission. `loadMode: queue` admits up to capacity, queues up to `maxQueue`, then returns 429. `GET /metrics` exports Prometheus `mock_running_requests`, `mock_waiting_requests`, and request/completed/cancelled totals. Counts remain occupied until the response finishes or the client disconnects. Shutdown aborts running and queued work.

Fault settings include `healthFailure` (503 health probes while inference still works), `refuseConnections` (close inference sockets while controls remain reachable), `crashAfterRequests` (exit code 1 on the Nth accepted inference request), and `degradation: [{ "startMs": 60000, "durationMs": 30000, "multiplier": 5 }]`. Degradation windows are relative to startup/reset and apply at admission. Error/hang probabilities are per model; hangs continue until cancellation or shutdown. These controls are intended for local development and benchmarks.

`POST /v1/embeddings` accepts string or string-array input, `dimensions` (1–4096), and `encoding_format` (`float` or `base64`). It returns stable normalized synthetic vectors and shares capacity, timing and fault behavior with chat. `/v1/models` lists the current model map.

## Worker registry and health

Each configured mock worker has separate runtime state: health, loaded upstream model names, in-flight requests, optional queue depth, EWMA latency/TTFT and a recent error rate. Workers start unavailable. Startup waits for one bounded probe pass; the first successful probe admits a worker as degraded. Probes run without overlap at `health.probeIntervalMs` (default 5000), with ±10% jitter. Their shared deadline is `health.probeTimeoutMs` (default 1000). Optional `/metrics` failures do not invalidate successful health/model probes. Dedicated probe connections keep busy inference sockets from starving health checks.

Failed probes degrade an eligible worker; `health.unhealthyAfterFailures` consecutive failures (default 3) mark it unhealthy and clear its loaded models. An unhealthy worker needs `health.recoverAfterSuccesses` successful probes (default 2) to return as degraded, then a further normal probe can restore healthy status. Slow health probes above `health.degradedLatencyMs` (default 1000) and error rates above `health.degradedErrorRate` (default 0.2) retain degraded status. Degraded workers stay eligible; unhealthy, draining and missing-model workers are excluded. Dispatch uses the configured baseline routing strategy among eligible workers with available capacity.

Dispatch reserves one in-flight count. The request lifecycle releases it once on response completion, failure, deadline or client disconnect, including SSE completion/failure. Client cancellations do not enter worker latency/error samples; upstream 4xx responses do not count as worker failures. Other upstream failures and timeouts update the passive error window immediately. Error rate uses the newest 50 outcomes within 60 seconds. EWMA uses `health.ewmaAlpha` (default 0.2); TTFT is recorded from streaming events. These observations feed circuit breakers; adaptive routing and admin views remain later work.

Shutdown immediately marks workers draining and stops probes, then closes both pool types after active inference finishes. `/v1/models` uses the latest registry snapshot, so changes appear after probing. Bounded shutdown deadlines and a public drain endpoint remain later-phase work.

## Baseline worker routing

`routing.strategy` selects `round_robin`, `least_in_flight` (the interim default), or `power_of_two`. Round-robin keeps an independent cursor per canonical model. Least-in-flight chooses the smallest count with random ties. Power-of-two samples distinct workers and chooses the lower count, also breaking ties randomly. Aliases share their canonical model's cursor.

All strategies exclude unhealthy/draining workers, absent or unloaded models, previously tried workers, workers whose breaker refuses admission, and workers at `maxConcurrency`. Open breakers receive no ordinary traffic; an open breaker becomes half-open lazily when its backoff expires, and at most `resilience.breaker.halfOpenMax` trial requests reserve seats. Selection and in-flight reservation happen synchronously, so concurrent requests cannot reserve the same final capacity slot or exceed the trial limit. The existing lifecycle releases capacity once after JSON/SSE completion, failure or cancellation.

Chat responses include `x-gateway-routing` with the selected strategy. Finalization logs and the `onFinalize` callback include a `decision` containing the requested/canonical model, chosen worker, strategy, attempt count, status and timing. Requests rejected before selection have no chosen worker and zero attempts. Public decision history/admin endpoints remain later-phase work.

For local benchmark development, `x-gateway-routing` or the existing `gateway.routing` body extension can override the strategy (header takes precedence). The gateway remains unauthenticated; bench-role enforcement arrives with Phase 14 authentication. Explicit `adaptive` selection returns 400 until Phase 18, including startup validation when configured as the default. The deployment example describes the eventual full feature set.

When all otherwise eligible workers for a model are saturated, the request waits in that model's bounded FIFO queue (`routing.maxQueue`, default 200) for at most `routing.queueTimeoutMs` (default 2000) or the remaining request deadline, whichever is shorter. Only the head waiter is woken per capacity or availability change, and waking re-runs selection so capacity is reserved atomically; requests are never dispatched beyond `maxConcurrency`. A full queue or an expired wait returns 503 `gateway_overloaded`; if workers become unavailable while waiting, the timeout returns 503 `no_healthy_worker`. When no eligible worker exists at selection time, the request fails immediately with 503 `no_healthy_worker` without queueing. Client aborts and shutdown remove waiters immediately, including their timers and listeners. Queue time counts against the total request deadline, and retry dispatch supplies tried-worker sets so each attempt selects a different worker.

## Task analysis and model compatibility

Every chat request is analyzed once before dispatch. An explicit `x-gateway-task` or `gateway.task` hint sets the task; otherwise bounded text rules classify code, reasoning, summarization (long input with summarize/TL;DR) and extraction prompts, with ambiguous prompts defaulting to `chat`. Required capabilities always come from the endpoint and payload independently: image content requires `vision`, non-empty `tools` requires the tools capability, JSON `response_format` requires `json_mode`, and `stream: true` requires `streaming`. A hint can never remove those requirements. The analyzer estimates prompt tokens at four characters per token and never fails a request. Finalized decision records include the resulting task and whether it came from a hint, rule or default.

Explicit models, including aliases, resolve to their canonical record and are used exactly as requested. Unknown names return 404 `model_not_found`. Once `auth.keys` are configured, a key whose `allowedModels` excludes the model receives 403 `model_not_permitted` before capability details are revealed. Missing capabilities, or a context window that is not strictly larger than estimated prompt tokens plus the output budget, return 422 `no_compatible_model`. A compatible model with no eligible, loaded worker returns 503 `no_healthy_worker`.

### Automatic model selection

Send `model: auto` with `x-gateway-priority` or `gateway.priority` set to `low_latency`, `balanced`, or `high_quality`. The selector ranks permitted, compatible models served by an eligible worker using the configured quality, latency and cost weights. `low_latency` also applies `selector.minQuality`. When `selector.preferredModel` is set (as `config/gateway.gemini.yaml` sets it to `gemini/gemini-3.1-flash-lite`), that model leads the ranking whenever it is permitted, compatible and has a healthy worker; the scored ranking follows it as fallbacks. The gateway tries lower-ranked models when it can no longer acquire a worker for the current model. Existing queue, deadline and retry limits apply across the request. Decision records include the ordered scores, effective weights, quality provenance and fallback status. See [the selector specification](docs/SPEC.md#76-model-registry-and-model-selector) for the scoring and live-sampling rules.

## Timeouts and retries

`resilience.maxAttempts` defaults to 2, including the original dispatch. Connect timeout bounds opening a connection; `firstByteTimeoutMs` bounds each attempt from dispatch until its first upstream body bytes, including header and pool waits. Streaming waits for and preserves the first chunk before exposing the response to the proxy. After that, the proxy owns stream-idle/client-stall timers, heartbeats and error framing; it never retries. JSON body completion remains bounded by the request's total deadline. Caller deadlines and disconnects cover attempts and backoff.

Before a response starts, retryable transport failures, connect/first-byte timeouts and upstream 429/502/503/504 may retry on a different eligible worker. Non-retryable HTTP statuses, malformed responses, client cancellation and started SSE responses never retry. If workers or attempts are exhausted, the last upstream error remains 502 `upstream_error` or 504 `upstream_timeout`.

An upstream 429 pauses only that model on that worker, for the provider's delay (Retry-After, or Google's `RetryInfo.retryDelay`) or `resilience.upstreamRateLimit.defaultCooldownMs` (15000), capped by `maxCooldownMs` (900000). The worker's other models keep serving, `auto` fails over to the next ranked model immediately, and while every worker for a model is paused the gateway answers 429 `upstream_rate_limited` with `retry-after` without calling upstream. Active pauses appear as `rateLimitedModels` in `/admin/workers`. Each failed attempt releases its reservation and records its own outcome before another starts. Upstream 4xx does not count as a worker failure, even when 429 is retryable; client cancellation is excluded from worker error statistics.

Backoff uses full jitter with a 50ms exponential base and a 500ms cap. Valid Retry-After seconds or HTTP dates set a minimum wait; values requiring over 500ms cause the gateway to return the upstream failure instead of retrying early (429s instead pause the model, as above). Invalid/past values are ignored. Backoff is abortable, and a retry that cannot fit within the remaining deadline is skipped.

One process-wide budget per gateway dispatch instance limits retries over `resilience.retryBudget.windowMs` (default 10000). It allows `max(minRetries, floor(originalRequests * ratio))` retries in that window, with `ratio: 0.1` and `minRetries: 1` by default. The one-retry minimum supports low-traffic recovery. Set `minRetries: 0` for strict proportional budgeting, or both ratio and minimum to zero to disable retries. Budget is consumed only after reserving an eligible retry worker and immediately before dispatch; concurrent retry attempts share the same allowance. `x-gateway-attempts` and finalized decision records report actual upstream attempts.

## Circuit breakers

Each worker has an independent breaker, fed by the same release outcome that updates in-flight counts. It opens after `resilience.breaker.consecutiveFailures` consecutive failures (default 5) or an error rate of at least `resilience.breaker.errorRate` (default 0.5) over at least `minRequests` (default 20) outcomes within `windowMs` (default 30000). Upstream 4xx and client cancellations do not count as failures; cancellations also release half-open trial seats without recording an outcome.

Open workers receive no traffic for `openMs` (default 10000). Repeated trips double that window up to `maxOpenMs` (default 60000), and a successful recovery resets it. Once the window expires, the breaker becomes half-open and admits at most `halfOpenMax` trials at a time (default 2). Two consecutive trial successes close it; any failure reopens it and ignores outcomes from trials that overlapped the reopen. Probe health stays independent: a breaker never changes worker health, and routing excludes a worker when either health or the breaker refuses it.

## Observability and operations

- **Metrics:** Prometheus text at `GET /metrics` on the admin listener (`server.adminPort`, bound to `server.adminHost`, default `127.0.0.1`). It needs an admin key unless the gateway runs open. Labels are bounded: no request IDs, key IDs or request text, and unknown model names are reported as `other`.
- **Traces:** set `observability.otlpEndpoint` to an OTLP/HTTP collector base URL (for example `http://localhost:4318`). Each API request gets a root span with `auth`, `ratelimit`, `cache`, `analyze`, `select_model`, `route` and one `upstream` span per attempt. Inbound `traceparent` is continued and propagated to workers.
- **Logs:** one structured JSON line per request (`request finalized`) carrying the decision record. Bodies are logged only when `logging.logBodies` is true.
- **Load shedding:** when event-loop delay p99 exceeds `limits.maxEventLoopLagMs`, new requests get 503 `gateway_overloaded` until it falls below half the threshold.
- **Shutdown:** SIGTERM or SIGINT turns `/readyz` unready and closes the public listener to new connections. In-flight requests get `server.shutdownGraceMs` to finish. After that, streams receive an SSE error event and other requests a 503 `shutting_down`. Pools close and buffered spans are flushed before the process exits.

### Local stack (Docker Compose)

```sh
docker compose up --build            # gateway, three mock workers, Prometheus, Grafana, Jaeger
docker compose --profile redis up    # also start the optional Redis
```

The gateway listens on `http://localhost:8080`, the admin plane on `http://127.0.0.1:8082`, Grafana (with a provisioned gateway dashboard) on `http://127.0.0.1:3000`, Prometheus on `:9090` and Jaeger on `:16686`. The stack uses `config/gateway.compose.yaml`, which runs open (no API keys) for local use only.
