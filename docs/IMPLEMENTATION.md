# Inference Gateway implementation plan

Status: execution in progress; **Phases 1–17 are complete**. Source of truth: [SPEC.md](SPEC.md), Draft v0.1. See [ARCHITECTURE.md](ARCHITECTURE.md) for proposed ownership, correctness and benchmark refinements mapped to these phases.

This plan divides the specification into small deliverables that can be reviewed and verified independently. A phase is complete only when its exit checks pass. Phases 1–5 deliver the usable P0 path. Keep later functionality out of earlier phases unless required to make that phase work.

## Current baseline

Present: pnpm workspace, strict TypeScript base configuration, shared chat interfaces, a JSON/SSE gateway proxy, a reproducible mock worker, example configuration and a lockfile.

Phases 1–17 deliver the compiled workspace, schema-derived configuration, HTTP request lifecycle, JSON and SSE proxying, mock workers, health probes, baseline routing, bounded retries, circuit breakers, dispatch queue, task analysis, automatic model selection, API-key authentication, admission control, the exact response cache, request coalescing, the admin plane, configuration reload, Prometheus metrics, OpenTelemetry tracing, event-loop shedding, graceful drain and a Docker Compose stack. Readiness requires an eligible worker serving a configured model. Adaptive routing is pending.

## Execution rules

- Use Node.js 22, TypeScript ESM and compiled builds for production and benchmarks.
- Prefer one reviewable change per numbered step below. Keep every merged phase runnable.
- Implement interfaces at their first real use; avoid empty implementations that imply support.
- Add unit checks for decision logic and integration checks at HTTP boundaries. Use fake clocks and seeded randomness where appropriate.
- Carry abort signals and deadlines through every asynchronous operation.
- Maintain one finalization owner for request counters, telemetry and cleanup.
- Do not claim performance or quality improvements until measured.
- Update this document with completion evidence, commands and remaining limitations as phases land.

## Decisions to settle before their dependent phase

| Decision                 | Proposed starting point                                                                                 | Needed before |
| ------------------------ | ------------------------------------------------------------------------------------------------------- | ------------- |
| Local real workers       | Mock workers first; real backend validation when hardware is available                                  | Phase 22      |
| Quality evaluation       | Mark all initial scores as placeholders; record dataset and evaluation version later                    | Phase 13      |
| Latency units            | Convert output-token duration to milliseconds before adding TTFT                                        | Phase 13      |
| Analyzer precedence      | Hints choose task; independently collect every hard capability requirement                              | Phase 12      |
| Health eligibility       | Include degraded workers; exclude unhealthy and draining workers                                        | Phase 7       |
| Adaptive load expression | Use `(inFlight + (queueDepth ?? 0)) / maxConcurrency`                                                   | Phase 18      |
| Example inconsistency    | Worker `ollama-1` references unregistered `gemma`; remove it or register it in valid example config     | Phase 2       |
| Live model latency       | Track throughput as well as latency; define aggregation and sample threshold                            | Phase 13      |
| Reload scope             | Build and validate replacement resources before swapping; retire old pools after active requests finish | Phase 16      |
| Missing SSE completion   | Treat EOF without a valid terminal marker as interruption, never cache it                               | Phase 5       |

These clarify implementation ambiguities; changes to public behavior should be reflected in SPEC.md when agreed.

## Phase 1 — Make the workspace reproducible

**Depends on:** existing scaffold. **Spec:** sections 3, 10, 12; P0.

**Status:** complete; the remaining Node 22 checks passed during Phase 4 verification.

1. Set Node 22 and pnpm versions in repository metadata; format package manifests and pin dependencies in the lockfile.
2. Define shared TypeScript configuration and package build order. Export compiled JavaScript and declarations from shared.
3. Add root scripts for development, build, lint, typecheck and tests. Add development tooling and Node types.
4. Make configuration paths independent of whether code runs through tsx or from dist.
5. Document clean setup, ports, environment variables and compiled startup in README.md.

**Exit:** frozen-lockfile installation and all workspace builds succeed on Node 22; a fresh checkout has documented commands to start both services.

## Phase 2 — Shared contracts and configuration

**Depends on:** 1. **Spec:** sections 5, 8.

1. Add Priority, Task, Capability, ModelSpec, WorkerConfig, WorkerState, GatewayRequest, RouteContext, RoutingStrategy and DecisionRecord.
2. Add zod schemas for gateway configuration and request extensions; infer types rather than duplicating schemas.
3. Separate file loading, environment secret resolution and validation. Fail startup on missing required secrets.
4. Validate duplicate IDs, alias collisions, worker model references, positive capacities, timeouts and selector weights.
5. Provide a valid local mock configuration and a separate deployment example. Redact resolved secrets before serialization.

**Exit:** invalid files fail with actionable field paths; example config is valid; secrets never appear in effective config output.

## Phase 3 — HTTP request lifecycle

**Depends on:** 2. **Spec:** sections 6, 7.1, 9.4.

**Status:** complete; see the Phase 3 completion record for verification and scope.

1. Separate app construction from process startup so integration checks can create and close a service.
2. Implement chat body validation with unknown OpenAI fields preserved, body/message/header limits and safe request IDs.
3. Normalize header/body extensions with header precedence and reject invalid extension values.
4. Create request context with deadline, disconnect cancellation and exactly-once finalization.
5. Centralize OpenAI-shaped errors and response headers, including errors before dispatch.

**Exit:** invalid input has stable status/code; disconnect aborts context; finalization runs once on success, rejection and abort.

## Phase 4 — One-worker adapter and JSON proxy

**Depends on:** 3. **Spec:** sections 7.12; P0.

**Status:** complete; see the Phase 4 completion record for verification and scope.

1. Define adapter request/response and normalized UpstreamError contracts.
2. Implement an undici Pool for the mock worker, canonical model mapping and upstream header allowlist.
3. Strip gateway-only payload fields; preserve output-affecting OpenAI fields.
4. Handle non-streaming chat, model listing and health probes. Never forward client Authorization.
5. Close pools during service shutdown and propagate cancellation to upstream I/O.

**Exit:** official OpenAI client completes JSON chat and model listing against the gateway; unknown models return clear errors.

## Phase 5 — Streaming proxy

**Status:** complete; see the Phase 5 completion record below.

**Depends on:** 4. **Spec:** sections 6.5, 7.11.

1. Implement mock SSE role/content/usage chunks and terminal `[DONE]`.
2. Delay client headers until the first upstream body chunk; use bounded buffering and backpressure.
3. Detect SSE boundaries across arbitrary byte splits, including UTF-8 boundaries, without parsing every event.
4. Extract usage and TTFT; wire first-byte, idle, total and client-stall timers with cleanup.
5. Emit heartbeats only after headers. On post-start failure, write one error event and close without retry.

**Exit:** SDK streaming works; slow clients do not cause unbounded buffers; mid-stream faults and disconnects release all resources. Phases 1–5 complete the usable P0 path.

## Phase 6 — Reproducible mock worker

**Status:** complete; see the Phase 6 completion record below.

**Depends on:** 5. **Spec:** section 7.16.

1. Add seeded per-request output/timing draws, model profiles, TTFT, token rate and output distributions.
2. Add capacity slowdown and optional internal queue behavior; expose running/waiting metrics.
3. Implement embeddings, model listing and validated `/__control` settings.
4. Add hangs, error probabilities, degradation windows, health failures and process crash controls.
5. Support deterministic reset between benchmark runs and prompt identity independent of strategy execution order.

**Exit:** a recorded seed/control sequence reproduces draws; hanging work can be aborted; control APIs remain local to development/benchmark environments.

## Phase 7 — Worker registry and health

**Status:** complete; see the Phase 7 completion record below.

**Depends on:** 4, 6. **Spec:** section 7.8; P1.

1. Store configured workers separately from mutable runtime state; start unavailable until probing succeeds.
2. Probe health and loaded models with jitter, timeout and no overlapping probes per worker.
3. Implement health transitions, passive outcome windows, EWMA latency/TTFT and optional metric scraping.
4. Add dispatch/release ownership so inFlight changes exactly once, including aborts.
5. Make readiness depend on actual available workers and shutdown state.

**Exit:** unhealthy/draining/missing-model workers are excluded; counters return to zero on every outcome; timers stop on close.

## Phase 8 — Baseline worker routing

**Status:** complete; see the Phase 8 completion record below.

**Depends on:** 7. **Spec:** section 7.9; P1.

1. Centralize candidate filtering, including saturation, tried workers and breaker admission hooks.
2. Implement per-model round-robin, random-tie least-in-flight and power-of-two choices.
3. Inject randomness for repeatable routing checks and avoid duplicate sampling when two candidates exist.
4. Reserve worker capacity synchronously with selection to prevent oversubscription between concurrent requests.
5. Record chosen strategy and worker in the request decision.

**Exit:** traffic distributes as defined; property checks never select excluded workers; independent models do not corrupt round-robin cursors.

## Phase 9 — Timeouts and bounded retries

**Status:** complete; see the Phase 9 completion record below.

**Depends on:** 5, 8. **Spec:** section 7.10; P2.

1. Apply connect/first-byte/idle/deadline limits with normalized upstream failures.
2. Retry only eligible pre-response failures, always on a different worker, within maxAttempts and deadline.
3. Implement abortable full-jitter backoff and bounded Retry-After handling.
4. Add the rolling retry budget and a documented low-traffic allowance.
5. Keep worker error accounting separate from client aborts and non-failing upstream 4xx.

**Exit:** retryable pre-stream faults recover when capacity exists; no retry occurs after client bytes; exhausted failures map to documented errors.

## Phase 10 — Circuit breakers

**Status:** complete; see the Phase 10 completion record below.

**Depends on:** 9. **Spec:** section 7.10.

1. Implement consecutive-failure and rolling-error trip thresholds using an injected clock.
2. Add open backoff, half-open trial reservations and required consecutive recovery successes.
3. Release trial slots on every outcome and define cancellation without treating it as worker failure.
4. Integrate breaker admission into routing while retaining independent probe health.

**Exit:** fake-clock transition checks pass; trial concurrency is bounded; open workers receive no ordinary traffic.

## Phase 11 — Bounded dispatch queue

**Status:** complete; see the Phase 11 completion record below.

**Depends on:** 8–10. **Spec:** section 7.9.

1. Add per-model FIFO queues with capacity and wait timeout.
2. Wake waiters when worker capacity or availability changes; remove cancelled entries promptly.
3. Include queue time in total deadlines and distinguish overload from absent healthy capacity.
4. Bound timers/listeners and reject remaining waiters during shutdown.

**Exit:** queue order, full rejection, timeout and abort behavior are proven; no dispatch exceeds worker capacity.

## Phase 12 — Task analysis and model compatibility

**Depends on:** 2, 7. **Spec:** sections 7.5–7.6; P3.

1. Build model registry and canonical alias resolution with key permission inputs.
2. Collect endpoint, vision, tools, JSON and streaming requirements independently from task classification.
3. Implement bounded text rules and character-based prompt token estimates.
4. Validate explicit models for capability and context without substitution.
5. Distinguish incompatible models from compatible models with unavailable workers.

**Exit:** property checks never accept missing capabilities; explicit models stay explicit; hints cannot bypass payload requirements.

## Phase 13 — Automatic model selection

**Status:** complete. See the Phase 13 completion record below.

**Depends on:** 12. **Spec:** section 7.6.

1. Implement quality floor, normalized quality/latency/cost terms and deterministic tie-breaking.
2. Handle absent quality/cost and zero denominators explicitly; flag fallback quality and placeholders.
3. Estimate latency with consistent units, output limits, baseline stats and documented live aggregation.
4. Return the full ordered ranking; dispatch lower-ranked models only for auto when availability changes.
5. Set fallback/model headers and record scores and effective weights.

**Exit:** worked example winners and approximate scores match; all priorities have curated expected choices; explicit requests never fall back.

## Phase 14 — Authentication and admission

**Status:** complete. See the Phase 14 completion record below.

**Depends on:** 3, 13. **Spec:** sections 7.2–7.3; P4.

1. Hash bearer keys and resolve configured roles, allowed models, priority and limits.
2. Restrict routing overrides to bench keys and admin routes to admin keys.
3. Define RateLimitStore and implement atomic in-memory request/token buckets and concurrency limits.
4. Check concurrency then requests; reserve tokens after cache miss and reconcile actual usage once.
5. Add global in-flight shedding, rejection rollback and remaining/retry headers.

**Exit:** unauthorized calls do not reach workers; token refunds and rejection rollback are correct; cache hits will consume requests but no tokens.

## Phase 15 — Exact cache and coalescing

**Status:** complete. See the Phase 15 completion record below.

**Depends on:** 5, 13–14. **Spec:** sections 7.4, 7.7.

1. Define CacheStore and canonical keys covering all supported output-affecting fields, endpoint, priority and key namespace.
2. Implement LRU limits, TTL, deterministic eligibility, tools exclusion and bypass behavior.
3. Store only clean complete successes within size limits; synthesize streaming replay with usage.
4. Coalesce eligible non-streaming calls by cache key and resolved model using shared upstream ownership.
5. Reference-count waiters: leader cancellation preserves followers; last waiter cancellation aborts shared work.

**Exit:** cache hits skip dispatch; parameter/key differences cannot collide; truncated streams never cache; coalescing cancellation has no leaks.

## Phase 16 — Admin plane and config reload

**Status:** complete. See the Phase 16 completion record below.

**Depends on:** 7, 10, 13–15. **Spec:** section 7.14.

1. Open a separate admin listener with authentication and redacted configuration output.
2. Expose workers, models, bounded decision history and live stats schemas.
3. Implement atomic reload through POST and SIGHUP; validate/build replacements before activation.
4. Preserve active request resources until completion and close retired pools safely.
5. Reject invalid reloads without altering current state; document counter/cache behavior for changed keys and models.

**Exit:** secrets remain redacted; invalid reload preserves service; valid reload under traffic does not interrupt active work.

## Phase 17 — Observability and operational lifecycle

**Status:** complete. See the Phase 17 completion record below.

**Depends on:** 9–16. **Spec:** sections 7.13, 9.3, 10.

1. Emit the full metric inventory with bounded labels and one structured decision per request, including early errors and cache hits.
2. Add root/stage/attempt traces, traceparent propagation and OTLP shutdown flushing.
3. Track event-loop delay, process metrics and lag-based admission shedding with recovery behavior.
4. Implement graceful drain, public listener shutdown, forced stream errors after grace and cleanup of every timer/pool.
5. Add Compose services and provisioned Prometheus/Grafana/tracing configuration; keep Redis optional.

**Exit:** metrics and traces explain one request end to end; bodies are absent from default logs; graceful and forced shutdown release handles.

## Phase 18 — Adaptive routing

**Depends on:** 8, 17. **Spec:** section 7.9; P6.

1. Implement configurable load, latency, error and degraded terms with finite-value guards.
2. Use pool median for cold workers and normalized capacity for heterogeneous workers.
3. Add optional best-two random selection and recovery ramp-up capacity.
4. Log effective strategy parameters with benchmark metadata; keep shared filtering identical across strategies.

**Exit:** deterministic score examples pass; cold workers get traffic; ramp-up caps hold; all four strategies share identical eligibility rules.

## Phase 19 — Dashboard

**Depends on:** 16–18. **Spec:** section 7.15; P5.

1. Add React/Vite workspace and typed admin client with secure local admin credential handling.
2. Implement overview, worker cards/history, model distribution and decision search.
3. Poll every 1–2 seconds with cancellation, stale/error states and bounded history.
4. Add benchmark JSON loading and strategy/scenario comparison charts once phase 20 defines the artifact schema.

**Exit:** worker/queue/breaker changes appear live; no credentials enter public bundles; invalid/offline responses remain understandable.

## Phase 20 — Benchmark runner and artifacts

**Depends on:** 6, 17–18. **Spec:** section 7.17.

1. Define versioned run manifests, raw result and aggregate schemas with machine/config/commit metadata.
2. Generate seeded request traces and schedule open-loop arrivals through k6 and a TypeScript orchestrator.
3. Run gateway, workers and generator in isolated processes/CPU allocations using compiled builds.
4. Reset worker state between strategies; use identical traces, warm-up, measurement and repetition settings.
5. Aggregate latency, TTFT, throughput, errors, retries, recovery, imbalance, CPU and loop lag with confidence intervals.

**Exit:** a short smoke run produces valid raw/aggregate artifacts; results report dropped arrivals and generator saturation rather than hiding overload.

## Phase 21 — Scenarios and research report

**Depends on:** 20. **Spec:** sections 7.17, 14.

1. Implement S1 homogeneous, S2 heterogeneous and S3 degradation scenarios.
2. Add S4 crash/recovery, S5 bursts, S6 heavy tails and S7 priority/model correctness.
3. Measure a direct-worker baseline and zero-latency gateway ceiling at stated rates.
4. Execute standard 30-second warm-up, 5-minute measurement and at least five repetitions for each strategy/scenario.
5. Generate Markdown findings with configuration, weights, uncertainty, placeholder quality caveats and unsupported hypotheses stated plainly.

**Exit:** report compares all four strategies across S1–S6, includes overhead evidence and states where adaptive routing offers no measured benefit.

## Phase 22 — Release acceptance

**Depends on:** 1–21. **Spec:** sections 12, 14.

1. Run official SDK compatibility for JSON chat, streaming and model listing; verify embeddings when configured.
2. Run capability, routing and admission properties; achieve 90% line coverage for selector/router/breaker/limiter.
3. Run at least 10,000 requests with random aborts/timeouts and verify zero in-flight counts, no leaked handles and stable heap behavior.
4. Exercise faults before/after first client bytes, retry limits, queues, reload and shutdown.
5. Add CI frozen install, lint, typecheck, tests, build, dependency audit and short benchmark smoke.
6. Validate real vLLM/Ollama where available; otherwise record this acceptance limitation explicitly.

**Exit:** each acceptance item in SPEC.md has linked evidence or an explicit unresolved limitation; no performance target is marked achieved without measurements.

## Deferred work

Classifier in a worker pool, Redis stores, runtime worker mutations, embedding micro-batching, semantic caching and multi-instance operation remain separate proposals. Each needs its own acceptance criteria and failure model. Legacy text completions are optional and should be added only when a client requires them.

## Completion record

For each completed phase, append: commit/PR, commands run, observed results, changed assumptions and remaining limitations. A pushed scaffold is not evidence that its runtime acceptance checks passed.

### Phase 1 progress

Implemented Node 22/pnpm 10.14.0 metadata, formatted manifests, exact dependency versions, shared compiled exports, package-local output directories, root development/build/lint/typecheck/test commands, ESLint/Prettier configuration, Node types declaration and setup/startup documentation. Gateway config paths support source and compiled module layouts with a GATEWAY_CONFIG override. Fixed the nonexistent Fastify request.signal reference while preparing compilation.

Validation after dependencies were installed in the normal terminal:

- Frozen offline install succeeded using the existing pnpm store; lockfile matches manifests.
- `pnpm typecheck`, `pnpm lint`, `pnpm format:check` and `pnpm build` passed on Node 26.7.0.
- `pnpm test` runs successfully with no test files; it establishes no behavioral coverage.
- Compiled startup reached the listen calls, but this sandbox denied binding ports 8080/8081 with EPERM. HTTP smoke checks could not run.
- Node 22 remains unavailable in this shell. Node 22 installation/build and compiled HTTP startup must still be checked in a normal terminal before marking Phase 1 complete.

### Phase 2 progress

- Added shared schema-derived model, worker, priority, task and capability contracts, runtime request/routing/decision interfaces and request extension validation.
- Added full configuration defaults, field-path diagnostics, duplicate/alias/reference checks, capacity/timeout/weight validation and strict unknown-field rejection.
- Separated YAML reading, validation and environment secret resolution. Startup rejects missing secrets; effective configuration serialization uses explicit redaction.
- Replaced the local scaffold config and added a separate deployment example without the unregistered gemma reference. The proxy still uses its first worker until routing phases.
- Added tests for examples, defaults, invalid configurations, extension values, missing secrets and redaction. Node 22 remains unavailable; validation was run on Node 26.
- Verification: 23 tests, workspace build, typecheck, lint and formatting passed. Compiled startup rejects missing secrets with field paths. Both compiled services started in an HTTP smoke check, but the existing chat proxy returned an empty body; end-to-end proxy correctness remains pending in its lifecycle/adapter phases.

### Phase 3 completion

Prerequisite Phase 2 changes were committed separately as `352c10c` (`feat: add shared contracts and configuration validation`). Phase 3 is recorded by the commit containing this completion entry.

- Split `createApp` from process startup. Tests construct/close the app, inject dispatch behavior and observe terminal outcomes without loading configuration or opening ports at import time.
- Added zod chat envelope/message validation with passthrough fields, including tool messages and multimodal parts. Malformed envelopes, invalid JSON and invalid effective extensions return 400 `invalid_request` before dispatch.
- Added validated `server.maxMessages` (1024), `server.maxHeaderBytes` (16384) and `server.maxHeaders` (100), alongside the existing 1 MiB body limit. Body/message overflows return 413; header count/byte overflows return 431, including parser-level overflow before Fastify creates a request.
- Normalize all five header/body extensions with per-field header precedence and strict positive safe-integer timeout values. Priority defaults to selector configuration until authenticated key defaults arrive in Phase 14. Routing/cache extensions are carried to dispatch but their later-phase behavior is not implemented.
- Accept safe inbound request IDs of 1–128 characters; generate UUID v7 IDs otherwise. Return the gateway ID on success, early rejection and errors; upstream IDs cannot overwrite it. Centralized OpenAI-shaped errors hide unexpected internal and upstream failure details.
- Start total deadlines before body parsing; apply header timeouts during upload and body timeouts relative to the original arrival time. Deadlines can only shorten. Pass one abort signal through upstream fetch and body reading; abort on unfinished response close or interrupted upload.
- A single guarded finalizer records completed/rejected/cancelled/timeout outcomes, removes listeners and clears its timer. Timeout finalization happens before sending the error response to avoid a synchronous response-finish race. A post-header timeout terminates the connection; SSE error framing remains Phase 5 work.
- Non-streaming upstream bodies are read as JSON instead of relaying fetch transport headers; this also resolves the empty-body proxy behavior observed after Phase 2. The full pool-based adapter, canonical model mapping and SDK acceptance remain Phase 4 work.

Verification on Node 22.19.0 with pnpm 10.14.0:

- `pnpm test`: **90 tests passed** (23 configuration/contract tests and 67 HTTP/lifecycle tests). Real loopback HTTP checks exercised disconnects, aborted uploads, configured/header deadlines during stalled uploads, parser header overflow, post-header cancellation, JSON proxying and fetch cancellation at a real worker connection. Local socket tests ran outside the filesystem sandbox because sandboxed port binding returns EPERM.
- `pnpm build`, `pnpm typecheck`, `pnpm lint` and `pnpm format:check`: passed.
- A temporary Node 22 smoke harness launched `apps/mock-worker/dist/server.js` and `apps/gateway/dist/server.js` on available local ports with an isolated configuration. Observed health success, chat HTTP 200 with the expected JSON content and `x-request-id: compiled-smoke`, and invalid-body HTTP 400 `invalid_request`. Both child processes were stopped after the check.
- No new dependencies. Health-aware readiness, authentication, model selection, retries, full decision telemetry and complete SSE behavior retain their planned owners in later phases.

### Phase 1 verification follow-up

During Phase 4 verification on Node 22.19.0 and pnpm 10.14.0, `pnpm --store-dir "$HOME/Library/pnpm/store" install --frozen-lockfile --offline` passed using the existing dependency store. Workspace builds passed, and `pnpm test:smoke` successfully started both compiled services and exercised HTTP with the official SDK. These checks close the Node 22 installation/build/startup limitations recorded in the historical Phase 1 progress entry above. Phase 1 is complete.

### Phase 4 completion

Recorded by the commit containing this entry.

- Added gateway-local `WorkerAdapter`, `UpstreamRequest`, `UpstreamResponse` and `UpstreamError` contracts. Failures distinguish connection, timeout, HTTP and response-body errors, preserve upstream HTTP status and expose retry eligibility without performing retries. Client cancellation preserves its original reason.
- Added `MockWorkerAdapter` with a worker-owned Undici pool: `maxConcurrency` connections, pipelining depth 1, keep-alive, configured connect/header timeouts and abortable I/O. JSON bodies have a 16 MiB bound; HTTP error bodies are destroyed promptly, including bodies that never finish. Redirects are not followed.
- Resolve registered canonical IDs and aliases before sending the mapped worker model name. Return canonical IDs in chat output and gateway headers; reject unknown models before worker I/O. A registered model absent from the first worker returns 503. Automatic selection and streaming return explicit 400 errors until their owning phases implement support.
- Strip `gateway` from upstream JSON while preserving remaining inference fields, including unknown output options. Construct an upstream header allowlist with JSON headers, request ID, trace context and worker-configured credentials. Never forward client bearer keys, cookies, gateway headers or SDK metadata. Upstream headers cannot replace gateway IDs or inject cookies.
- Query the worker's model list and expose only registered canonical IDs with loaded mappings. Implement on-demand JSON health probes returning success and measured latency; readiness integration remains Phase 7 work.
- Close the pool through the app's close hook. SIGINT/SIGTERM invoke app shutdown; active pool work finishes before connections retire. Bounded/forced drain behavior remains Phase 17 work.
- Added pinned production dependency `undici@7.30.2`, dev-only `openai@7.57.0`, and a reusable `pnpm test:smoke` command that builds and starts both compiled services with isolated temporary configuration.

Verification on Node 22.19.0 with pnpm 10.14.0:

- Offline frozen-lockfile install passed using the existing pnpm store; manifest and lockfile versions match.
- `pnpm test`: **125 tests passed** (23 configuration, 67 lifecycle and 35 adapter/SDK tests). Evidence covers official SDK chat/listing/404 errors, aliases and model mapping, payload preservation, request/response header isolation, health probes, HTTP retry classification, malformed/oversized/interrupted bodies, header timeout, aborts before dispatch and during body reads, socket reuse, pool concurrency and close behavior.
- `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm format:check` and `git diff --check`: passed.
- `pnpm test:smoke`: compiled SDK chat, model listing, unknown-model rejection and gateway SIGTERM shutdown all passed. Both child processes were stopped and temporary configuration was removed. HTTP tests and the smoke harness run outside the filesystem sandbox because local port binding is denied inside it.
- Remaining scope: only the first configured mock worker is supported. Real vLLM/Ollama adapters, SSE, health-aware readiness, worker routing, automatic model selection, authentication, retry execution, full tracing and bounded shutdown retain their planned owners.

## Phase 5 completion record

Implemented mock SSE role/content/finish/optional usage events and terminal `[DONE]`, plus the adapter streaming contract and gateway forwarding path. Headers wait for the first upstream body bytes. Forwarded bytes are unchanged; incremental UTF-8 inspection recognizes split SSE boundaries, captures usage/TTFT, requires `[DONE]`, and caps incomplete events at 1 MiB. JSON responses retain their independent 16 MiB limit; streaming has no total response-size cap.

The proxy uses async iteration and explicit write/drain handling for backpressure. First-body-byte, idle and client-stall timers complement the existing total deadline and disconnect signal. Heartbeats start after headers and respect pending backpressure. Post-start errors emit one SSE error event without `[DONE]` or retries; stalled/disconnected sockets close immediately. Every exit destroys the upstream body and clears proxy timers/listeners; the request lifecycle remains the single finalization owner, with usage and TTFT in its completion record.

Verification: workspace typecheck, lint, build, full Vitest suite and compiled `pnpm test:smoke` (including official SDK streaming and usage). Tests exercise byte splits, UTF-8, bounded events, missing `[DONE]`, pre-start timeout, idle timeout, stalled clients and disconnects. HTTP checks require loopback binding outside the restricted sandbox. This phase was verified on Node 26.7.0; a Node 22 rerun remains a runtime compatibility check. Multi-worker retries, deterministic mock timing and live worker metrics remain in their planned later phases.

## Phase 6 completion record

The mock worker now separates app construction, simulation contracts/draws and process startup. Validated startup JSON and optional presets configure per-model TTFT, throughput, log-normal jitter, fixed/log-normal/heavy-tail output lengths and seeded error/hang decisions. Canonical request identities exclude transport IDs and gateway hints; draw order does not depend on arrival order. Requests capture settings before queueing. Simulation timing is bounded, output respects token limits, and JSON/SSE text and usage match.

Implemented slowdown and bounded FIFO queue modes, Prometheus running/waiting metrics, deterministic float/base64 embeddings, model listing, opt-in loopback-only GET/POST controls, atomic validation and idle-only reset to startup settings. Faults cover errors, abortable hangs, independent health failures, admission-time degradation windows, inference socket refusal and process exit after N inference requests. Disconnect and shutdown abort timers and queued work; response completion releases capacity exactly once. README documents the settings, presets, reset semantics and synthetic-output limitations; `config/mock-worker.json` provides a runnable example.

Verification includes draw replay/order independence, JSON/SSE parity, strict/atomic controls, preset startup, reset, embeddings, queue saturation, slowdown/degradation, faults, shutdown, real hanging/queued client disconnects, socket refusal and seed snapshots across reconfiguration. All 146 workspace tests, typecheck, lint, formatting, builds and compiled SDK smoke checks passed on Node 26.7.0; Node 22 compatibility remains unverified in this environment. Seeded base draws are reproducible; OS scheduling and load-dependent effects require a matching arrival trace. Process crash invocation is unit-checked through the injected exit callback.

## Phase 7 completion record

Implemented a registry with per-worker configuration, adapters and mutable WorkerState, initially unavailable. Startup performs a bounded health/model probe pass. Subsequent probes have jitter, per-worker non-overlap, a shared abort deadline, optional queue-depth scraping and explicit failure/recovery transitions. Separate probe pools prevent inference saturation from starving health monitoring. Loaded-model eligibility excludes unhealthy/draining workers; degraded workers remain eligible. Until Phase 8, chat uses the first eligible configured worker. Model listing uses the registry snapshot; readiness returns 503 when no configured loaded model is available or shutdown has begun.

A guarded dispatch reservation is released by the existing request finalization owner through JSON/SSE completion, error, deadline and disconnect. Pre-response adapter failures also release through the same guard. Outcomes update a bounded 50-request/60-second error window and configurable-alpha latency/TTFT EWMAs; client cancellation is excluded and upstream 4xx is non-failing. Raw stream interruptions normalize to upstream errors for passive accounting. Shutdown drains all workers, cancels and joins probe work, stops timers and closes inference/probe pools after active work.

Added unit checks for initial availability, transitions, slow probes, optional metrics, model removal, independent workers, EWMA/window expiry, exactly-once release, jitter, overlapping/hanging probes and cleanup. HTTP checks cover readiness, unavailable dispatch, streaming completion and disconnect release. Updated prior proxy fixtures to advertise health/models and changed unavailable-worker expectations to 503. A pre-existing mock queue test exposed a short wall-clock race under suite load; its simulated work now lasts long enough for asynchronous admission assertions.

Verification: full workspace tests, typecheck, lint, formatting, build and compiled SDK smoke checks. Runtime: Node 26.7.0; Node 22 remains unverified. Non-mock backend adapters, routing algorithms, breakers, public drain/admin endpoints and forced shutdown remain in their assigned later phases.

## Phase 8 completion record

Implemented RoutingStrategy-compatible round-robin (independent canonical-model cursors), least-in-flight with random ties, and power-of-two with distinct sampling and random ties. WorkerRouter centralizes health/loaded-model eligibility, tried-worker exclusion, open/half-open breaker admission hooks and saturation filtering. It selects, reserves breaker admission and increments in-flight synchronously; the Phase 7 finalizer remains the release owner. Saturation yields 503 gateway_overloaded; no eligible worker yields 503 no_healthy_worker.

Dispatch uses the configured strategy or normalized request override, reports x-gateway-routing, and attaches canonical model/worker/strategy to the request DecisionRecord. Finalization records status, attempts, latency, TTFT and usage. Rejected selections retain zero attempts and no chosen worker. The provisional default is least_in_flight; explicit adaptive remains unsupported until Phase 18. Request overrides are available in the existing unauthenticated development gateway; Phase 14 will enforce bench-role permissions. Queueing and retry behavior remain in Phases 11 and 9 respectively.

Verification: 164 tests pass, including per-model cursor isolation, injected random tie resolution, distinct two-worker sampling, shared exclusions across every strategy, synchronous capacity reservation, guarded release, breaker trial rejection, cancellation and 200 reproducible generated worker-state cases. A two-worker HTTP test verifies round-robin distribution, alias canonicalization, request overrides, decision records, concurrent saturation and drained-worker exclusion. Workspace typecheck, lint, formatting, builds and compiled SDK smoke checks pass on Node 26.7.0; Node 22 remains unverified in this environment.

## Phase 9 completion record

Implemented per-attempt first-body-byte deadlines in the adapter, alongside existing connect, stream-idle and total request limits. Streaming attempts prime one body chunk before returning, preserving bytes and backpressure while allowing silent-body failures to retry before client headers. Stream destruction immediately destroys upstream I/O, including when a read is pending. JSON first-byte waits use the same timer; subsequent body completion remains bounded by the total request deadline.

Dispatch retries eligible normalized failures within maxAttempts, always excluding tried workers. Each attempt has a guarded release and independent worker outcome; client cancellations and upstream 4xx remain non-failing for worker statistics. Actual attempt counts and final worker selection reach response headers and DecisionRecord. Exhaustion returns the last upstream failure, not a misleading new routing error. No retry path exists after streaming begins.

Added abortable exponential full-jitter backoff (50ms base, 500ms cap), seconds/date Retry-After handling and deadline checks. Retry-After waits over 500ms skip retry rather than retrying early. A rolling shared retry budget allows max(minRetries, floor(originalRequests \* ratio)) attempts beyond originals per window; the documented default minimum is one retry per 10-second window at low traffic. Reservation and budget consumption happen synchronously before actual retry dispatch.

Verification covers budget/window expiry, jitter bounds, Retry-After parsing/wait bounds, backoff cancellation, retryable status/transport failures, silent JSON/SSE body timeouts, non-retryable HTTP statuses, maxAttempts, total deadlines, stream-start safety, per-attempt worker accounting and cleanup. Full workspace tests, typecheck, lint, formatting, builds and compiled SDK smoke checks pass on Node 26.7.0; Node 22 remains unverified. Breakers and bounded dispatch waiting remain Phases 10 and 11.

### Phase 10 completion

Added a per-worker circuit breaker with an injected clock. It opens after the configured consecutive-failure count or when the rolling failure rate reaches the threshold over the configured minimum sample count and window. Non-failing outcomes reset the consecutive streak; cancellations are excluded entirely. Open windows start at openMs, double on each repeated trip, cap at maxOpenMs and reset after a successful close. Expired-open admission transitions lazily to half_open; admit() synchronously reserves one of halfOpenMax trial seats, and every release (success, failure or cancellation) frees its seat. Two consecutive trial successes close the breaker; any failure reopens it, and outcomes from trials that overlapped a reopen are ignored.

The registry now owns one breaker per worker and records every reserve() release, so retries and finalizers share the same outcome path. The router admits through registry.breakerAdmission and no longer applies a state-only open filter, allowing expired open workers to reach the breaker. Probe health remains independent: breaker transitions only update WorkerState.breaker.

Tests cover fake-clock consecutive and rolling trips, window expiry, 4xx/cancellation exclusion, open backoff doubling and cap, close reset, bounded half-open concurrency, seat release on cancellation, reopen on failure, stale trial outcomes, exclusion of open workers from routing, and recovery after half-open successes. Verification: pnpm test (10 files, 189 tests), pnpm typecheck, pnpm lint and pnpm build pass on Node 24.15.0; Node 22 remains unverified. Two platform fixes were needed: config tests now use fileURLToPath for Windows, and the retry fixture's first-byte timeout was raised from 60 ms to 500 ms because that override also bounded health probes and made the suite flaky under parallel load. The workspace Prettier check still reports CRLF differences across pre-existing Windows files; the new files are formatted. Bounded dispatch waiting remains Phase 11.

### Phase 11 completion

Added a per-model bounded FIFO queue in `queue.ts`. Each model channel holds waiting tickets and a bounded count of capacity signals. A notification wakes only the head, and each wake consumes one signal, so freed capacity cannot be claimed out of arrival order; an empty channel is removed immediately. Enqueue rejects with 503 `gateway_overloaded` when the queue is full (including `maxQueue: 0`) and with 503 `no_healthy_worker` once shutdown begins. Each ticket has one unref'd timer bounded by `min(now + routing.queueTimeoutMs, request deadline)` and one abort listener removed on wake, timeout, abort or close. Shutdown rejects every remaining waiter and clears the channels.

The registry now publishes capacity and availability changes through `subscribe()`: after a reservation release decrements in-flight, after each probe completes (health and loaded-model changes), and on drain/stop. Dispatch wires these to per-model notifications, or to queue shutdown when the registry stops, and unsubscribes on close. Selection still reserves capacity synchronously. When selection reports 503 `gateway_overloaded` with time and attempts remaining, the request waits once per attempt and then re-runs selection, so capacity is reserved atomically after waking; it is never dispatched beyond `maxConcurrency`. Queue timeout maps to 504 `upstream_timeout` when the request deadline is the binding limit, otherwise to 503 `gateway_overloaded` while workers remain saturated or 503 `no_healthy_worker` if capacity disappeared. Absent healthy candidates fail immediately without queueing. Retries re-enter the same queue path after backoff instead of discarding a request when every candidate is momentarily full.

Tests prove FIFO order with head-only wakes, capacity-signal consumption, queue and deadline timeouts, prompt removal of aborted waiters, full/disabled queue rejection, shutdown rejection, non-buffered notifications, subscriber delivery, and HTTP dispatch that queues saturated requests in order without exceeding `maxConcurrency`. Integration tests also cover overload timeouts, capacity disappearing during the wait, client abort without capacity consumption, shutdown, and deadline-bounded waits. Verification: pnpm test (12 files, 205 tests), pnpm typecheck, pnpm lint and pnpm build pass on Node 24.15.0; Node 22 remains unverified. The existing routing integration test now sets a short queue timeout. The workspace Prettier check still reports CRLF differences across pre-existing Windows files; the new files are formatted.

### Phase 12 completion

Added `analyzer.ts`, which produces `{ task, requiredCapabilities, estimatedPromptTokens, confidence, source }` with precedence hint, text rule, default. Explicit `x-gateway-task` hints set only the task; endpoint and payload requirements (chat/completion/embedding, image parts, non-empty tools, `response_format` JSON variants, streaming) are always collected independently, so a hint cannot remove or substitute a hard requirement. Rules match code fences/language names/coding phrases, math and proof phrases, long-summarize and extract/parse/JSON-field phrases in a fixed order inside a 20,000-character window. Prompt text extraction is bounded to 1024 messages and includes message text, tool-call arguments, `prompt` and `input`; images contribute no characters. Rule matching uses only the first 20,000 characters, and the token estimate is `ceil(chars / 4)`. Analysis never throws: malformed or unreadable bodies fall back to default chat with the endpoint/streaming requirements. `max_completion_tokens` takes precedence over `max_tokens` for the output budget.

Added `models.ts` `ModelRegistry`, which maps canonical IDs and aliases to `ModelSpec` records and derives key permission sets from `allowedModels` (aliases resolve to canonical IDs; `*` or no configured keys means unrestricted; an unknown key is denied). Explicit requests resolve the alias, check permission with 403 `model_not_permitted` before any capability detail, then check compatibility with 422 `no_compatible_model` for missing capabilities or when prompt tokens plus the output budget are not strictly below `contextWindow`. The resolved model is returned unchanged and is never substituted or reranked. Dispatch analyzes the request once (or consumes `request.analysis`), rejects `auto` as before and resolves the explicit model through the registry before capacity selection. A compatible model with no eligible worker still fails later with 503 `no_healthy_worker`, keeping incompatibility and unavailability distinct. App-level decisions record the analyzed task and `taskSource`. `config/gateway.yaml` now declares the mock model as `chat, streaming`.

Tests cover hint precedence, payload requirements with a conflicting hint, rule ordering and the bounded window, default fallback, hostile-body safety, token and output-budget estimates, alias canonicalization, 404/403 ordering, `*`/unknown-key permissions, missing-capability and strict context-window 422s, and an HTTP integration case proving 422 compatibility rejection before worker I/O, hints that cannot bypass vision, a 200 for the vision model, 503 for an unserved compatible model and a 422 for an oversized context. Verification: pnpm test (15 files, 238 tests), pnpm typecheck, pnpm lint and pnpm build pass on Node 24.15.0; Node 22 remains unverified. The workspace Prettier check still reports CRLF differences across pre-existing Windows files; the new files are formatted. Automatic model ranking remains Phase 13.

### Phase 13 completion

`model: auto` ranks permitted, compatible models with eligible workers by normalized quality, latency and cost. Low-latency mode applies the configured quality floor. Ties resolve by effective cost and canonical model ID. The ranking records task-quality fallback and marks placeholder quality. Model listing includes the virtual `auto` ID.

Dispatch can advance through the original ranking for `auto` when the current model has no eligible worker for the request. Existing queue, attempt and deadline limits apply. Explicit requests stay pinned to their canonical model. The selected model and fallback status are returned in headers. Finalized decisions record the full ranking and effective weights.

Latency starts from the configured baseline. The selector switches to sample-weighted per-model EWMAs when eligible workers contribute at least 20 successful streams with usable generation timing and token counts. The selector specification documents task caps, sample eligibility and missing-value handling. [Model selector specification](SPEC.md#76-model-registry-and-model-selector)

On Node 22.19.0 with pnpm 10.14.0, all 248 tests, type checking, lint, formatting and compiled SDK smoke checks passed. Tests reproduce the worked example for each priority and cover model fallback, explicit-model pinning and live aggregation. The cancellation test uses a single-use client connection to fix a teardown timeout reproduced on the Phase 12 baseline.

### Phase 14 completion

Recorded by the commit containing this entry.

**Authentication.** `auth.ts` hashes `Authorization: Bearer <key>` with SHA-256 and looks the digest up in a map built from the configured hashes. Raw keys are never stored, compared or logged. Startup rejects two key records with the same hash, ignoring case. Authentication runs in `onRequest` for `/v1/*` and `/admin*` paths, before the body is parsed. Missing, malformed or unknown keys get 401 `invalid_api_key` with `www-authenticate: Bearer`, and no worker I/O happens. `/healthz` and `/readyz` stay unauthenticated.

**Key policy.** The resolved key ID feeds model permissions, so `/v1/models` now lists only the models a key may use, plus `auto`. Priority resolves in this order: the request extension, then the key's `defaultPriority`, then `selector.defaultPriority`. The key schema no longer defaults `defaultPriority`, so the selector default can take effect. A `routing` override, from either the header or the body, is honored only for keys with the `bench` role; other keys silently get the configured strategy. `/admin*` paths require the `admin` role: other keys get 403 `permission_denied`. The admin routes themselves and their separate listener arrive in Phase 16, so an admin key currently reaches a 404.

**Open mode.** When `auth.keys` is empty, the gateway runs open and logs a startup warning. Requests use an anonymous principal with `client` and `bench` roles, no per-key limits, and global shedding still applies. The local `config/gateway.yaml` uses open mode. The compiled smoke test configures a key.

**Admission.** `ratelimit.ts` defines a synchronous `RateLimitStore` (`take`, `adjust`, `acquire`, `release`). `MemoryRateLimitStore` implements per-minute token buckets with continuous refill on a monotonic clock, plus per-key concurrency counters. `Admission.admit` checks the global in-flight cap first, then key concurrency, then the request bucket. The global check returns 503 `gateway_overloaded` with `retry-after: 1` and touches no key quota. Tokens are reserved separately through `ticket.reserveTokens`, at the point where the Phase 15 cache lookup will sit. The reservation is the prompt estimate (`ceil(chars / 4)`) plus `max_completion_tokens`/`max_tokens`. When neither is set, it falls back to the new `rateLimit.defaultMaxTokens` (512).

**Rejections and rollback.** A rejected reservation undoes the request, concurrency and global slots already taken. If the estimate exceeds the key's whole TPM capacity, the request gets 413 `request_too_large` instead of a 429 with a refill time it could never meet. A 429 carries `retry-after`, computed from the bucket refill time (1 s for concurrency), and the `x-ratelimit-remaining-*` headers. Successful JSON and SSE responses carry those headers too.

**Settlement.** Settlement runs exactly once from the lifecycle finalizer:

- Reported usage (`total_tokens`, or prompt plus completion) settles the reservation to actual use. Unused tokens are refunded; excess becomes debt, a negative bucket balance that refill pays off.
- Unknown usage after a worker was engaged keeps the conservative estimate.
- Requests that never reached a worker (404, 403, 422 or 503 before dispatch) get the tokens back but still spend their request.
- A ticket that never reserved tokens, such as a future cache hit, spends one request and no tokens.

**Other changes.** `GatewayError` can now carry response headers. Every 429 and 503 response now has `retry-after`, defaulting to 1 s. Startup refuses `rateLimit.store: redis` instead of silently using memory.

**Tests:**

- Store refill, cap, infinite wait and debt.
- Concurrency-then-requests ordering, with no residue after rejection.
- Full rollback when tokens are rejected, and the 413 for impossible reservations.
- Exactly-once refund and debt.
- Keeping vs. refunding the estimate when usage is unknown.
- Cache-hit accounting.
- Global shedding before key quotas.
- Bearer parsing and roles.

HTTP integration tests cover:

- 401 before body parsing and with zero worker calls.
- No forwarding of the client credential.
- Permission-filtered model listing and key priority defaults.
- Bench-only routing overrides through both header and body.
- Admin role gating.
- RPM 429 with retry-after and refill recovery.
- TPM reservation headers and reconciliation to reported usage.
- 413 rollback, refunds on pre-dispatch rejection, key concurrency 429, and global 503 shedding. After the held requests finish, global in-flight drops back to 0.

The compiled smoke test now authenticates the OpenAI SDK, checks that a wrong key gets 401, and checks the remaining-request headers on JSON and streaming responses.

**Verification:** `pnpm test` (19 files, 277 tests), `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm build` and `pnpm test:smoke` pass on Node 26.7.0. Node 22 is not installed on this machine, so Node 22 remains unverified for this phase.

**Limitations:**

- Redis-backed limits and `rateLimit.failMode` are deferred; the store interface is synchronous and would need an asynchronous variant for Redis.
- Upstream work from failed retry attempts is not charged separately.
- Event-loop-lag shedding remains Phase 17 work.
- Key revocation through reload is Phase 16 work.

### Phase 15 completion

Recorded by the commit containing this entry.

**Reuse key.** `cache.ts` derives one SHA-256 key from canonical JSON (keys sorted recursively) of: schema version, endpoint, key ID namespace, a model-catalogue revision, effective priority, task hint, and the complete request body minus `gateway`, `stream` and `stream_options`. Unknown OpenAI fields stay in the key, so a new output-affecting parameter cannot produce a collision. Streaming and JSON requests share entries. Values that canonical JSON cannot represent bypass reuse.

**Eligibility.** A request bypasses reuse when it sends `x-gateway-cache: bypass` (header or body), uses a bench routing override, defines tools or functions or carries tool messages, asks for `n > 1`, or (with `requireDeterministic`) has neither `temperature: 0` nor an integer `seed`. Temperature 0 and a seed are an eligibility policy, not a guarantee that different backends produce identical output. Every chat response carries `x-gateway-cache: hit | miss | bypass`, and the decision records the same value.

**Store.** `MemoryCacheStore` is a synchronous LRU bounded by `maxEntries` and the new `cache.maxTotalBytes` (64 MiB default, validated to be at least `maxEntryBytes`), with a fixed TTL on a monotonic clock. Entries above `maxEntryBytes` are refused. Startup refuses `cache.store: redis`, as it does for rate limits.

**What is stored.** Only HTTP 200 completions whose every choice finished with `stop` or `length`. Errors, `tool_calls`, `content_filter` and unfinished choices are not stored. A streaming miss is captured while it is forwarded and stored only after it ended with `[DONE]` and every byte reached the client; truncated, interrupted or cancelled streams are discarded. Stream reconstruction accepts one text choice; tool deltas, extra choices, logprobs or malformed chunks abandon capture.

**Hits.** The lookup sits after admission and before the token reservation, so a hit costs one request and no tokens; it now still reports `x-ratelimit-remaining-tokens`. Before serving, current policy is re-applied: an explicit model re-runs its permission and compatibility checks (returning the same 403/404/422 a miss would), and an `auto` hit is served only if the cached model is still permitted and compatible for the key, otherwise it falls through to a normal miss. A hit returns `x-gateway-model`, `x-gateway-attempts: 0` and no worker header. Streaming clients get a synthesized SSE replay (role chunk, content chunk, finish chunk, a usage chunk when `include_usage` was requested, then `[DONE]`), written through the normal stream proxy. An entry that cannot be replayed losslessly, or that lacks usage the client asked for, is treated as a miss.

**Coalescing.** `coalescer.ts` shares one upstream execution between identical non-streaming requests that are eligible for reuse. The key is the reuse key plus the top-ranked resolved model and routing strategy. It also runs when `cache.enabled` is false; it is controlled separately by the new `coalescer.enabled` (default true). The shared execution has its own abort controller and a lifetime bounded by the starting request's deadline; later followers never extend it. Waiters are reference counted: a waiter that disconnects or reaches its own deadline leaves alone, and the upstream call is aborted only when the last waiter is gone. The execution releases its worker lease itself when the upstream call ends, independent of any client. Route details are published to every waiter, including late joiners. Each caller keeps its own decision record (`coalesced: true` for followers) and is charged its own logical token usage. Gateway shutdown aborts shared executions with 503.

**Tests:**

- Canonical key ordering, transport-field exclusion, distinct keys for every output-affecting field, namespace and policy input, and all eligibility rules.
- Completion storability, replay round trip through the SSE inspector, lossy-replay refusal and stream reconstruction failures.
- LRU eviction by count and bytes, oversized entries, byte accounting on replacement and TTL expiry.
- Coalescer sharing, late route publication, leader departure, last-waiter abort, failure delivery, the deadline bound under fake timers, listener cleanup and pre-aborted waiters.

HTTP and dispatch integration tests cover:

- Hits that skip dispatch, with the expected headers and decision.
- Seven parameter, priority, task and key variants that each miss and then hit independently.
- Six bypass cases, and failures that are never stored.
- Hit accounting: one request, no tokens.
- Cache disabled.
- Streaming store and replay with usage, JSON-to-stream and stream-to-JSON reuse, truncated and tool streams never stored, usage-less entries missing for `include_usage` clients, and `replayStreaming: false`.
- Three concurrent requests sharing one upstream call.
- Coalescing with the cache disabled, with streaming and bypass excluded.
- Cancellation at the dispatch level: leader cancellation with the follower still served, last-waiter abort reaching the worker with capacity released and the breaker still closed, follower deadline expiry, the shared deadline bound, and shutdown.

**Verification:** `pnpm test` (22 files, 314 tests), `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm build` and `pnpm test:smoke` pass on Node 26.7.0. Node 22 is not installed on this machine, so Node 22 remains unverified for this phase.

**Limitations:**

- Redis cache storage is deferred; like the rate-limit store, the interface is synchronous.
- The catalogue revision changes the key when models change, but entries are not invalidated on key-permission changes beyond the re-check at hit time. Phase 16 adds explicit invalidation on reload.
- Streaming followers (a replay buffer) and embedding micro-batching are not implemented.
- If every waiter leaves a shared execution, its result is discarded and not stored.
- The gateway does not inject `stream_options.include_usage` upstream, so streamed entries carry usage only when the original client asked for it.
- Cache and coalescing metrics arrive with Phase 17.

### Phase 16 completion

Recorded by the commit containing this entry.

**Admin listener.** `admin.ts` serves the admin plane as its own Fastify instance on `server.adminPort`. It binds to the new `server.adminHost`, which defaults to `127.0.0.1`. Every route requires a key with the `admin` role: 401 without a valid key, 403 for other keys. In open mode the listener is unauthenticated, like the public API, and a startup warning says so. The public listener no longer exposes any admin route; an admin key gets 404 there. Startup opens the admin listener, runs the first probe round, then opens the public listener.

**Endpoints.** The response shapes are shared DTOs in `packages/shared/src/admin.ts`, for the Phase 19 dashboard.

- `GET /admin/workers`: health, breaker, in-flight and capacity, loaded models, EWMA latency and TTFT, error rate and last probe time per worker. Credentials are never included.
- `GET /admin/models`: the catalogue with baseline, live latency estimate (null until enough samples) and eligible workers.
- `GET /admin/decisions?limit=N`: newest-first decisions from a ring buffer bounded by `observability.decisionBuffer`. Default 100; invalid limits get 400.
- `GET /admin/stats`: a 60-second window (rate, 5xx error rate, cancellations, latency and TTFT p50/p95/p99, cache hit rate over cache-eligible requests, coalesced count, per-model counts), cumulative totals, cache size, worker snapshots and event-loop delay sampled every 5 s. The window is capped at 50,000 samples.
- `GET /admin/config`: the effective configuration with key hashes and worker API keys redacted, plus its version and load time.
- `POST /admin/config/reload`: see below.

**Generations.** `runtime.ts` holds the configuration as numbered generations. Each generation is one validated config plus what is built from it: authenticator, worker registry and pools, router, queue, model selector, coalescer and cache revision. Each request leases the generation current when it arrives and uses it for authentication, policy, dispatch and streaming settings until its lifecycle finalizes. Admission counters, quota buckets, the response cache, decision history and statistics live outside generations and survive reloads.

**Reload.** `POST /admin/config/reload` and SIGHUP both call `Runtime.reload()`. It works in this order:

1. Re-read and validate the source, including secret resolution.
2. Refuse changes to restart-only settings: `server`, `logging`, `observability`, `rateLimit.store`, `rateLimit.failMode`, `cache.store`.
3. Build the replacement and run its first probe round.
4. Swap in one synchronous step.

Any failure returns 400 `invalid_config` with the message, closes the partly built replacement and leaves the active generation untouched. A second reload while one is running gets 409. A gateway without a configuration source gets 501. The response lists the new and previous versions and the changed top-level sections.

**Retirement.** The previous generation closes as soon as it has no leases. Otherwise, after `server.shutdownGraceMs` it stops probing and admitting new attempts, and its pools close once in-flight upstream calls finish, which request deadlines bound.

**State after a reload.**

- `limits.maxGlobalInFlight` applies immediately.
- Quota buckets are keyed by key ID, so spent quota carries over and new limits apply on the next request.
- A revoked key is rejected from its next request on.
- A change to `models` or `auth` clears the response cache.
- A change to the cache size limits rebuilds the store.
- Worker health, breakers and latency history start fresh in the new generation.

These rules are also in SPEC.md section 7.14.

**Tests:**

- Ring-buffer ordering and capacity, and nearest-rank percentiles.
- Window expiry, error and cache rates, and cumulative totals.

Admin integration tests cover:

- 401 and 403 on every route, open mode, and no admin routes on the public listener.
- Redaction checked against every raw secret and hash.
- Worker, model, decision and stats contents after real traffic, including a cache hit and a 404, and limit validation.

Reload integration tests cover:

- Key rotation and revocation, and the global cap.
- Five invalid configurations that each leave version 1 serving.
- YAML errors from a real file, followed by a valid reload.
- 409 for concurrent reloads and 501 without a source.
- An active request held across a reload: it finishes on the old generation while new requests use the new alias, and the old generation then closes.
- Bounded retirement.
- Cache invalidation and store rebuild.
- Quota carry-over.

The compiled smoke test now checks the admin listener (403 for a client key, stats, redaction) and SIGHUP: an invalid file is rejected and the old configuration stays, then a valid file reloads to version 2.

**Verification:** `pnpm test` (24 files, 330 tests), `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm build` and `pnpm test:smoke` pass on Node 26.7.0. Node 22 remains unverified on this machine. The existing queue FIFO and retry-deadline integration tests occasionally time out under full-suite load. The queue test fails the same way on the Phase 15 baseline (1 in 8 runs).

**Limitations:**

- While an old generation still has requests in flight, a worker's concurrency can briefly exceed `maxConcurrency`, because each generation counts in-flight requests separately.
- Breaker and health state are not carried across reloads.
- Draining, adding or removing workers at runtime, and managing API keys, remain stretch items.
- Event-loop delay is reported but not yet used for shedding (Phase 17). Prometheus metrics are Phase 17.

### Phase 17 completion

Recorded by the commit containing this entry.

**Dependencies.** Added exact pins: `prom-client` 15.1.3 and OpenTelemetry `api` 1.10.0, `core`, `resources` and `sdk-trace` 3.1.2, and `exporter-trace-otlp-http` 0.302.0. These form one compatible 3.x line, with no peer warnings. Auto-instrumentation packages were not added.

**Metrics.** `metrics.ts` registers the full SPEC 7.13 inventory on its own registry, plus prom-client default process metrics (including `nodejs_eventloop_lag_seconds`). The metrics are served at `GET /metrics` on the admin listener, behind admin authentication. Labels are bounded:

- No request ID, key ID or request text becomes a label.
- Model labels outside the configured catalogue become `other`.
- Routes outside the API become `other`.
- Fields not yet known on early rejections become `none`.

Per-worker in-flight, health and circuit state, plus per-model queue depth, are read at scrape time from the current generation. Two additions beyond SPEC 7.13: `gateway_rate_limited_total` also counts `global` and `event_loop` shedding, and a new `gateway_event_loop_delay_seconds` gauge exports the shedding signal. Token counters count physical upstream tokens, so cache hits and coalesced followers are not counted twice.

**Overhead stages.** Overhead histograms time auth, ratelimit (admission and token reservation), analyze, select (model ranking) and route (each worker selection). Queue wait has its own histogram. Retries are counted by failure kind. Failovers are counted for a retry on another worker and for an `auto` fallback to a lower-ranked model. Interrupted streams are counted per worker.

**Decision records and logs.** Every `/v1/*` request finalizes with a decision record carrying route, outcome and configuration version. Authentication, schema and admission failures, which have no task or model yet, are included. `DecisionRecord` now makes the task, model, priority and strategy fields optional. Fastify's per-request log lines are disabled, so each request produces exactly one `request finalized` line with its decision. Bodies appear in that line only when `logging.logBodies` is true.

**Tracing.** `tracing.ts` builds a dedicated `TracerProvider`. It uses a `BatchSpanProcessor` and an OTLP/HTTP exporter when `observability.otlpEndpoint` is set; `/v1/traces` is appended to the base URL. Otherwise it uses the no-op tracer. Each API request gets:

- a `gateway.request` server span that continues an inbound W3C `traceparent`;
- child spans `auth`, `ratelimit`, `ratelimit.tokens`, `cache`, `analyze`, `select_model` and `route`;
- one `upstream` client span per attempt, with `worker.id`, `model`, `retry.attempt`, `ttft_ms` and error status. The attempt span is the parent in the `traceparent` sent to the worker.

The root span records status, outcome, model, worker, cache, coalescing and attempts. Closing the app flushes the batch processor, bounded to 5 s. Coalesced followers have their own root spans, while the shared upstream spans belong to the trace that started the execution.

**Event-loop shedding.** `loop.ts` samples `monitorEventLoopDelay` every 500 ms. Admission sheds new requests with 503 `gateway_overloaded` and `retry-after: 1` once the interval p99 exceeds `limits.maxEventLoopLagMs`. Shedding stops only when the p99 falls below half that threshold. A threshold of 0 disables shedding, and reload updates the threshold. Health endpoints and the admin listener are never shed. The admin stats `eventLoopDelayMs` now come from the same monitor.

**Shutdown.** `app.shutdown(graceMs)` runs on SIGTERM and SIGINT:

1. Readiness turns false.
2. Fastify closes the listener to new connections, and responses carry `connection: close`.
3. In-flight requests get `server.shutdownGraceMs` to finish.
4. After that, every remaining request is aborted with `shutting_down`. Streams already sending receive an SSE error event and no `[DONE]`; other requests get 503. A 1 s backstop closes any remaining sockets.
5. Idle keep-alive sockets are swept so the listener can close.
6. `onClose` stops and closes every generation's registry and pools, the loop monitor, and the tracer (flushing spans).

The admin listener closes last. `server.ts` adds the crash policy: an uncaught exception or unhandled rejection is logged as fatal and the process exits with status 1.

**Compose.** Added:

- a `Dockerfile`: Node 22.19.0 Alpine, pnpm 10.14.0, a frozen install, and one image for the gateway and the mock worker;
- `.dockerignore`;
- `docker-compose.yml`: the gateway, three mock workers (`fast-small`, `slow-large`, `flaky`) with health checks, Prometheus 3.5.0, Grafana 12.1.0 and Jaeger 2.9.0, plus Redis 7.4 behind an optional `redis` profile;
- `config/gateway.compose.yaml`: open mode, admin bound inside the container network and published on 127.0.0.1, OTLP to Jaeger;
- `observability/prometheus.yml`;
- Grafana datasources and a provisioned 14-panel gateway dashboard.

The gateway's `stop_grace_period` (40 s) is longer than its shutdown grace.

**Tests:** 13 observability integration tests cover:

- The metric inventory, with bounded labels, admin authentication, the 404-to-`other` label, cache and rate-limit events, all five overhead stages, the token counts and the process metrics.
- Retry and failover counters, and the `auto` selection counter.
- Decision records for 401, 400, a miss and a hit, with no record for `/healthz`.
- One log line per request with no prompt, response or key, and bodies present only with `logBodies`.
- A full trace with inbound `traceparent` continuation, every child span parented to the root, two attempt spans with distinct workers and an error status on the first, and each worker call carrying its attempt span as parent.
- Streaming `ttft_ms`, and a root span for an early 401.
- Spans flushed to a fake OTLP collector only at close.
- Event-loop shedding with hysteresis, recovery and counters.
- Graceful drain: new connections refused, the held request finishing with 200, and no generations or admission slots left.
- Forced termination after a 100 ms grace: an SSE error event without `[DONE]`, a 503 for the JSON request, and everything released.

A unit test covers `LoopMonitor` hysteresis. The configuration test now loads the Compose config. The compiled smoke test now checks `/metrics` (403 for a client key, the request counters, the event-loop metric), and the process still exits on its own after SIGTERM.

**Verification:** `pnpm test` (25 files, 344 tests; four consecutive full runs passed), `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm build`, `pnpm test:smoke` and `docker compose config` pass on Node 26.7.0. Node 22 remains unverified on this machine.

**Limitations:**

- The Docker daemon was not running, so the image build and the Compose stack were not started. Image tags were not pulled, and the Grafana dashboard has not been viewed.
- Fastify and undici are not auto-instrumented. Spans cover the gateway pipeline only.
- Event-loop shedding applies at admission. Work already admitted continues.
- The crash policy is not covered by an automated test.
- Prometheus scraping with API keys configured needs the admin key supplied as a credentials file; the Compose stack runs open.
