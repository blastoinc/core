# Blasto Core

@AGENTS.md

Read [`spec/service.json`](spec/service.json) before making any change; it is the service and cross-repo contract.

Tenancy, bot scope, email and guided setup changes must keep the [product invariants](AGENTS.md#product-invariants).

Use [the Blasto v5 connector contract](spec/connectors.blasto.json) and the shared catalog for both runtimes and the broker. Use Blasto, Blasto Core, blasto.dev and oauth.blasto.dev in new copy. Keep legacy routes and catalog projections compatible. Extend versioned JSON responses additively.

Encrypt credentials, redact errors and responses, validate destinations at configuration and dispatch, and require literal boolean send confirmation. Keep OAuth verifier and token exchange in Core. Run Python discovery and both Cloudflare packages' checks and tests before delivery.

## Blasto localization

- Follow `spec/i18n.json` on every PR. Put all user-visible copy, including validation and notifications, in both `agent_foreman/locales/{en,es}.json` catalogs with identical keys and placeholders.
- Honor the saved preference, then Accept-Language or device locale, then English. Keep API fields additive. Keep Python and Worker templates synchronized.
- Use `agent_foreman.i18n` or the Worker date/time helpers and locale-aware Intl formatting. Never display raw ISO timestamps or hardcode English month names, clocks or locales in UI code.
- Run `python -m unittest discover -s tests` and `cd cloudflare && npm run check:i18n`. Both must pass.
