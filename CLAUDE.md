# Blasto Core

@AGENTS.md

Read [`spec/service.blastospec`](spec/service.blastospec) before making any change; it is the service and cross-repo contract.

Tenancy, bot scope, email and guided setup changes must keep the [product invariants](AGENTS.md#product-invariants).

For both runtimes and the OAuth broker, follow the [connector rules](AGENTS.md#connectors) and [Blasto v5 connector contract](spec/connectors.blasto.blastospec).

## Tenant isolation

Blasto Core binds private data to the authenticated user in both runtimes. Only service or installation API bearers may delegate with a validated `X-Blasto-User-Id`. Personal tokens and sessions retain their own identity. Legacy records belong only to `owner`.

Keep connectors, custom connections, OAuth state and tokens, Apple snapshots, vaults, 1Password, Workers AI, provider keys and configurations, model and voice defaults, preferences, workspaces and sessions private. Only platform OAuth app configuration and public health and capability metadata are shared. Enforce explicit project grants and RBAC on jobs. Resolve credentials from the live job owner even for shared projects. Limit browser view tokens to their session stream.

## Blasto localization

- Follow `spec/i18n.blastospec` on every PR. Put all user-visible copy, including validation and notifications, in both `agent_foreman/locales/{en,es}.json` catalogs with identical keys and placeholders.
- Honor the saved preference, then Accept-Language or device locale, then English. Keep API fields additive. Edit the dashboard and sign-in page only in `blasto_node/dashboard.js` and `blasto_node/login.js`, which both runtimes serve. Keep other Python and Worker templates synchronized.
- Use `agent_foreman.i18n` or the Worker date/time helpers and locale-aware Intl formatting. Never display raw ISO timestamps or hardcode English month names, clocks or locales in UI code.
- Run `python -m unittest discover -s tests` and `cd cloudflare && npm run check:i18n`. Both must pass.

## Blasto SSO

Keep [the broker contract](spec/sso-broker.blasto.blastospec), [operator guide](docs/SSO_BROKER.md) and both Core relying parties synchronized. Keep authentication on `auth.blasto.dev` separate from connector OAuth. Preserve disabled defaults, verified redirects, PKCE, local RBAC and explicit identity links. Never log credentials or raw grants. The broker uses the parent Cloudflare toolchain and has no npm dependencies. CI checks both runtimes and both language catalogs.

## Core as identity provider

Core is also the OpenID Connect provider of its own stack. Keep `cloudflare/src/idp.ts` and `blasto_node/idp.py` in sync, and `spec/sso-broker.blastospec` identical to `spec/sso-broker.blasto.blastospec`.

- Resolve the live session, active user, MFA policy and app role on every token, userinfo and introspection request. Never trust a token's role alone.
- Redirect only to registered URIs. Require S256 and single-use codes. Allow the password grant only to confidential clients.
- Keep the eight built-in public clients for the desktop and mobile apps identical in both runtimes and the spec. `SSO_APP_CLIENTS` replaces a built-in client with the same ID, and a client saved in Core replaces both.
- Keep `core_role` and `vibe_role` in sync with `apps.core` and `apps.vibe`. The `admin` app stays operator-only: owners have it, and nobody else without an explicit grant from an owner.
- End sessions through `endSessions` or `end_sessions`, so that codes, refresh tokens and back-channel logout follow.
- Never return or log passwords, salts, the signing key, client secrets or tokens. Show a new client secret once.

## Help & Docs

Follow [the help rules](AGENTS.md#help--docs). Update the frozen English and Spanish guides with product changes. Cover both the authenticated provider path and the offline excerpt path in Python and Worker tests.

Follow [Self-hosting](docs/self-hosting.md) for commercial deployments. Keep
the installer, Compose profiles, Cloudflare settings and license tests aligned.
Every deployment enforces signed entitlements and payment status.

## Compiled-only distribution

Follow [the distribution rules](AGENTS.md#compiled-only-distribution). Customer packages and images contain only compiled or minified output, never source, source maps, tests or specs. Keep `scripts/verify_compiled_distribution.mjs` and its CI steps in force.

## Context window ceiling

Follow [the ceiling rules](AGENTS.md#context-window-ceiling) in both runtimes. Clients such as Blasto Bots manage their own conversation context, while Core rejects prompts above the model ceiling with HTTP 413 `CONTEXT_LIMIT_EXCEEDED`. Keep job attachments optional and bounded.

## Scheduled tasks

Follow the [Blasto v5 schedules contract](spec/schedules.blasto.blastospec) in both runtimes. Keep deadlines and history atomic with ordinary task submission under the authenticated schedule owner. Preserve component expiry and backups on the shared alarm.

## Worker auto-updates

Follow [the worker update rules](AGENTS.md#worker-auto-updates) in both runtimes. Keep the worker ID hash, policy defaults, pause and circuit breaker identical, and keep every policy field additive.

## Trust & Guardrails

Read [the v5 trust contract](spec/trust-guardrails.blasto.blastospec) and follow [the trust rules](AGENTS.md#trust--guardrails) in both runtimes. Cover risk tiers and hard approvals, daily and monthly caps, append-only audit and undo, scoped connector leases and secret redaction, emergency stops, and dry runs with automatic circuit breakers. Keep authenticated identity, CarPlay restrictions, queue state and usage reservations under server control. Add tests for live dispatch as well as the policy API.

## Invite-only signup

Follow the [invite-only signup rules](AGENTS.md#invite-only-signup) and the BlastoSpec v5 onboarding contract. Keep both invite field names, Admin error codes and bilingual setup screens synchronized. The waitlist belongs to Blasto Admin and never to Core. Never retry a redemption automatically, since each success consumes one use.

Send BLASTO_INVITE_SERVICE_SECRET only to Admin invite redemption as X-Blasto-Service-Secret. Omit browser Origin and Sec-Fetch-Mode. Missing credentials or Admin 401/503 must return 503 INVITE_SERVICE_UNAVAILABLE. Preserve 429 RATE_LIMITED. Warn once per process or isolate when using BLASTO_INVITE_CODES for offline tests or CI.

## Language Requirement (Blasto Only)
All Cloudflare Worker business logic MUST stay in the **Blasto programming language**: `.blasto` source compiled to `program.wasm`, with its SHA-256 recorded in `SHA256SUMS`. This covers the main Worker (`cloudflare/`) and all three sub-workers (`cloudflare/oauth-broker`, `cloudflare/sso-broker` and `cloudflare/telemetry-tail`). It MUST NOT regress to TypeScript or JavaScript.

- Write every new or changed rule in the Worker's `blasto/` directory: validation, routing and dispatch, authorization, limits, state transitions and protocol checks.
- Keep TypeScript and JavaScript as the thin runtime bridge: Cloudflare and Durable Object bindings, storage and network I/O, WebCrypto, HTML and UI rendering, build scripts and tests.
- Some older rules are still in TypeScript, such as model routing, worker selection and help retrieval. Move them to Blasto when you change them, and never add to them.
- Send a policy only the evidence it needs, normally through `blasto-policy.ts`. Send the length or presence of a password, key or token, never its value.
- Fail closed. A Blasto runtime failure must never allow a request. Report it as 503.
- Give every operation a `test(...)` in `blasto/main.blasto`. The Node tests replay those against the committed `program.wasm`, and fail when an operation has none.
- After a change, run `npm run test:blasto` and `npm run build:blasto` in that Worker and commit `program.wasm` and `SHA256SUMS` with the source. A program can use at most 32 `.blasto` files, and the main Worker already has 32.
- The main Worker has a second program in `cloudflare/blasto/services/`. It makes the calls to mail providers, Turnstile and the Blasto Admin license check-in, and `src/services.ts` runs it. Pass a password, key or token to it only in `env`, where the compiled host adds it to the connection. Give every call a `test(...)` in `blasto/services/main.blasto` and commit `generated/blasto/services/` too. The SSO broker has its own in `sso-broker/blasto/services/`. Keep `answers.blasto` and `turnstile.blasto` identical in both.
- Keep `sso-broker/blasto/facts.blasto` identical to `blasto/facts.blasto`.

The Python runtime keeps files and MySQL records through `blasto-storage`, compiled from `blasto_node/blasto/storage/main.blasto` in `docker/core.Dockerfile`. Python checks the settings and names first and passes keys only in the helper's environment. Pin the compiler by commit in that Dockerfile. Keep the Python packages as the fallback for `BLASTO_NATIVE_STORAGE=0`, and never repeat a failed write with them.
