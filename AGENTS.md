# Blasto Core: agent guide

Python runtime (`agent_foreman/`) plus Cloudflare Worker (`cloudflare/`). Applies to Claude Code, Codex and all coding agents.

## Rules

1. **Read `spec/service.blastospec` before any change.**
2. **Keep contracts backward compatible.** Preserve every `provides`/`consumes` entry. Add only optional or additive fields with sensible defaults. Never remove or break an endpoint or response shape: un-updated Flutter apps must keep working.
3. **Update the spec in the same PR** as any API, contract, capability, storage-rule or invariant change, then validate it (below). Endpoints noted `Planned:` do not exist yet; update the note when you ship one.
4. **Keep mobile in sync.** When features or APIs change, `blastoinc/vibe-mobile` and `blastoinc/bots-mobile` must match `blastoinc/vibe` and `blastoinc/bots`.
5. **Brand as Blasto:** Blasto, Blasto Core, Blasto Vibe, Blasto Bots, Blasto Inc, `blastoinc`, `blasto.dev`. Never personal GitHub handles or legacy foreman branding in user-facing surfaces, UIs, docs, specs or agent guides. Existing code identifiers (`agent_foreman`, `agent-foreman`, `FOREMAN_*`) are compatibility surface: do not rename them unasked.
6. **Standing rules:**
   - Write clean, minimal code; no bloat or unrequested refactoring.
   - Never commit secrets.
   - Never run Playwright or browser smoke tests locally; GitHub Actions CI runs them.
   - Work on a separate branch and open a ready-for-review PR. Never push to `main`.

## Product invariants

Contracts: `core.tenants.v1`, `core.email.v1`, `core.onboarding.v1` in `spec/service.blastospec`.

- **Tenant isolation:** every user gets their own tenant in Blasto Bots and Blasto Vibe. Cross-user access needs an explicit project share or space membership, enforced server-side by RBAC.
- **User identity** comes from authentication in both runtimes. Only service or installation API bearers can select a validated `X-Blasto-User-Id`. Ignore delegation on personal tokens and sessions. Legacy data belongs only to `owner`.
- **Private user data** includes connector accounts, custom connections, Apple snapshots, OAuth state, PKCE verifiers and tokens, AI keys, provider configurations, model and voice defaults, Workers AI, Core secrets, 1Password, preferences, workspaces and sessions. Start from clean defaults. Share only platform OAuth app configuration (including oauth.blasto.dev) and public health and capability metadata.
- **Job ownership** comes from the submitting identity. Apply RBAC and explicit project grants to job reads and actions. Never share credentials through a grant. Resolve worker secrets from the live lease owner. Browser view tokens permit streaming one session only.
- **Bot scope:** `system_wide` is an explicit, revocable opt-in, never a default.
- **Shared spaces:** humans and bots are clearly identified, each with scoped permissions.
- **Email:** Configurable delivery through Cloudflare Email Sending (`send_email` binding), Gmail, Microsoft 365, Apple iCloud SMTP, or custom SMTP, with a standalone fallback. Store provider credentials encrypted. Honor per-user preferences; verification and security/2FA email is always sent.
- **Guided setup:** keep the checklist and architecture walkthrough current when components change.

## Validate the spec

`$BLASTO` is a checkout of the Blasto repo that holds `spec/contracts.mjs` (Node 20+). Run after `git fetch origin`.

```sh
# Schema
node "$BLASTO/spec/contracts.mjs" check spec/service.blastospec

# Compatibility with main (exit 3 = breaking change); skip if main has no spec yet
base=$(mktemp) && git show origin/main:spec/service.blastospec > "$base" &&
  node "$BLASTO/spec/contracts.mjs" check spec/service.blastospec --against "$base"

# Cross-repo (exit 4 = mismatch); list the specs of the services that call or are called
node "$BLASTO/spec/contracts.mjs" check spec/service.blastospec ../vibe/spec/service.blastospec ../bots/spec/service.blastospec
```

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
- Keep the ten built-in public clients for the desktop and mobile apps identical in both runtimes and the spec. `SSO_APP_CLIENTS` replaces a built-in client with the same ID, and a client saved in Core replaces both.
- Keep `core_role` and `vibe_role` in sync with `apps.core` and `apps.vibe`. The `admin` app stays operator-only: owners have it, and nobody else without an explicit grant from an owner.
- End sessions through `endSessions` or `end_sessions`, so that codes, refresh tokens and back-channel logout follow.
- Never return or log passwords, salts, the signing key, client secrets or tokens. Show a new client secret once.

## Connectors

Use [the Blasto v5 connector contract](spec/connectors.blasto.blastospec) and the shared catalog for both runtimes and the broker. Use Blasto, Blasto Core, blasto.dev and oauth.blasto.dev in new copy. Keep legacy routes and catalog projections compatible. Extend versioned JSON responses additively.

Encrypt credentials, redact errors and responses, validate destinations at configuration and dispatch, and require literal boolean send confirmation. Keep OAuth verifier and token exchange in Core. Run Python discovery and both Cloudflare packages' checks and tests before delivery.

## Help & Docs

Keep the six article IDs and both translations in the shared catalogs in sync with the shipped features. Match the Worker help version to the Python package on release. Keep retrieval, validation and dashboard behavior aligned. Use only the authenticated help scope for provider lookup and session history. Never mix product corpora or fall back to fleet credentials.

## Free and private

Blasto Core is free. Never add a license key, plan, trial, plan cap, check-in, analytics or tracking to either runtime, and never contact a server that Blasto runs, except the hosted OAuth or SSO broker when the operator turns it on. Settings from earlier versions (`BLASTO_LICENSE_KEY`, `LICENSE_*`, `BLASTO_ADMIN_URL`, `ADMIN_*` and `BLASTO_INVITE_*`) are ignored and never cause an error. Leave stored license records alone.

- Keep `/api/license/status`, `/api/license/activate` and `/api/license/redeem` as one constant answer for older apps in both runtimes. Never read, store or log the request body.
- Never collect anything that identifies a computer. Ignore a `machine_hash` from an older worker.
- Keep the rate limits, the usage budgets an owner sets, Trust & Guardrails and context limits.
- Read [Self-hosting](docs/self-hosting.md) before changing packaging or worker pairing. Compose must start with no settings except the secret key that `install.sh` creates. Keep worker credentials out of task processes.
- Publish `ghcr.io/blastoinc/core` and `ghcr.io/blastoinc/core-worker` only with the manual `release-image.yml` workflow. Downloads and new versions come from GitHub. Bugs and feature requests go to https://github.com/blastoinc/bugs.
- Say "free" in copy. The code uses the MIT license in [LICENSE](LICENSE). Where cost comes up, say once that model providers, Cloudflare or a MySQL host may still charge.

## Compiled-only distribution

Ship only compiled or minified production output in customer packages and images. Never include Blasto source, source maps, tests or specs.

- Build Python images in stages. Compile into `/opt/blasto`, delete the `.py`, `.pyi` and `.pyx` files, and copy only `/opt/blasto/` into the runtime stage.
- Keep `"minify": true` and `"upload_source_maps": false` in every `wrangler.jsonc` and `--minify` in every deploy script.
- Keep `scripts/verify_compiled_distribution.mjs` passing in CI. It covers every tracked Dockerfile and Wrangler configuration.

## Context window ceiling

Keep `blasto_node/context_limit.py` and `cloudflare/src/context_limit.ts` in sync with each other and with the windows and token estimate in Blasto Bots.

- Clients such as Blasto Bots manage their own conversation context. Core enforces the model ceiling when a job is submitted.
- Reserve the reply budget, then reject a longer prompt with HTTP 413 `CONTEXT_LIMIT_EXCEEDED` and its limits. Never shorten or drop prompt text, and queue nothing from a rejected request.
- Let a provider's `options.context_window` or `options.max_context_tokens` override the built-in window.
- Keep `attachments` optional, bounded metadata on the job and its lease. Report left out items in `attachments_omitted`. Never store inline file data.

## Scheduled tasks

Follow the [Blasto v5 schedules contract](spec/schedules.blasto.blastospec) in both runtimes. Keep deadlines and history atomic with ordinary task submission under the authenticated schedule owner. Preserve component expiry and backups on the shared alarm.

## Worker auto-updates

Keep `blasto_node/worker_updates.py` and `cloudflare/src/worker_updates.ts` behaviorally identical, including the worker ID hash and policy defaults.

- Add policy fields as optional with defaults that keep saved policies working. Reject unknown fields.
- Pause and the circuit breaker stop new updates and the wave clock. Never block or delay a rollback, and never close the breaker without an operator.
- Treat the heartbeat `check_in` as a hint. Workers cap it at a third of the lease TTL and ignore it while busy or updating.

## Trust & Guardrails

Follow [the v5 trust contract](spec/trust-guardrails.blasto.blastospec) and keep the shared action registry, both runtimes, discovery and integration tests synchronized.

- Classify risk on the server. Bind each high-risk approval to the exact action and inputs. Preserve CarPlay restrictions on the credential, request, lease and approval.
- Reserve daily and monthly usage under the fleet lock or Durable Object transaction before dispatch. Reject unpriced AI work under a configured cap unless the deployment supplies a provider-enforced upper bound.
- Append redacted audit events. Register only server-defined, idempotent undo operations.
- Scope connector leases to the authenticated tenant, bot, task and exact permissions. Store only the token digest. Never send the lease to the upstream service.
- Apply emergency stops at admission and claim time. Revoke grants and live claims, including on automatic stops.
- Keep previews free of side effects. Process Pulse and Blasto Vibe signals in rolling windows. Require breaker reset and explicit resume before admitting new work.

## Setup code

Creating the first owner needs the operator's `CORE_API_TOKEN` or `BLASTO_SETUP_CODE`, except on a loopback host with `BLASTO_LOCAL_MODE=true` and no code set. Never weaken this. Keep `/auth/setup` and the password route without an owner synchronized across runtimes, with their origin checks and the limit of 10 attempts in 15 minutes.

- Without a configured code, answer 503 `SETUP_CODE_NOT_CONFIGURED`. A wrong or missing code is 403 `SETUP_CODE_INVALID`. Localize both.
- Accept `setup_code`, and `setup_token`, `invite_code` and `inviteCode` from older apps. Compare in constant time. Never log, store or return the code, and pass only facts about it to the Blasto program.
- Keep `invite_only_signup`, `invite_codes`, `waitlist` and `waitlist_enabled` false in discovery, and `setup_code_required` a boolean.
- Core has no other registration and no waitlist. Never add waitlist routes, storage, pages or emails. Installs from earlier versions may still hold a `waitlist` record in Core state. Leave it in place until the owner decides to remove it.

## Language Requirement (Blasto Only)
All Cloudflare Worker business logic MUST stay in the **Blasto programming language**: `.blasto` source compiled to `program.wasm`, with its SHA-256 recorded in `SHA256SUMS`. This covers the main Worker (`cloudflare/`) and all three sub-workers (`cloudflare/oauth-broker`, `cloudflare/sso-broker` and `cloudflare/telemetry-tail`). It MUST NOT regress to TypeScript or JavaScript.

- Write every new or changed rule in the Worker's `blasto/` directory: validation, routing and dispatch, authorization, limits, state transitions and protocol checks.
- Keep TypeScript and JavaScript as the thin runtime bridge: Cloudflare and Durable Object bindings, storage and network I/O, WebCrypto, HTML and UI rendering, build scripts and tests.
- Some older rules are still in TypeScript, such as model routing, worker selection and help retrieval. Move them to Blasto when you change them, and never add to them.
- Send a policy only the evidence it needs, normally through `blasto-policy.ts`. Send the length or presence of a password, key or token, never its value.
- Fail closed. A Blasto runtime failure must never allow a request. Report it as 503.
- Give every operation a `test(...)` in `blasto/main.blasto`. The Node tests replay those against the committed `program.wasm`, and fail when an operation has none.
- After a change, run `npm run test:blasto` and `npm run build:blasto` in that Worker and commit `program.wasm` and `SHA256SUMS` with the source. A program can use at most 32 `.blasto` files, and the main Worker already has 30.
- The main Worker has a second program in `cloudflare/blasto/services/`. It makes the calls to mail providers and Turnstile, and `src/services.ts` runs it. Pass a password, key or token to it only in `env`, where the compiled host adds it to the connection. Give every call a `test(...)` in `blasto/services/main.blasto` and commit `generated/blasto/services/` too. The SSO broker has its own in `sso-broker/blasto/services/`. Keep `answers.blasto` and `turnstile.blasto` identical in both.
- Keep `sso-broker/blasto/facts.blasto` identical to `blasto/facts.blasto`.

The Python runtime keeps files and MySQL records through `blasto-storage`, compiled from `blasto_node/blasto/storage/main.blasto` in `docker/core.Dockerfile`. Python checks the settings and names first and passes keys only in the helper's environment. Pin the compiler by commit in that Dockerfile. Keep the Python packages as the fallback for `BLASTO_NATIVE_STORAGE=0`, and never repeat a failed write with them.
