# Blasto Core

@AGENTS.md

Read [`spec/service.json`](spec/service.json) before making any change; it is the service and cross-repo contract.

Tenancy, bot scope, email and guided setup changes must keep the [product invariants](AGENTS.md#product-invariants).

For both runtimes and the OAuth broker, follow the [connector rules](AGENTS.md#connectors) and [Blasto v5 connector contract](spec/connectors.blasto.json).

## Blasto localization

- Follow `spec/i18n.json` on every PR. Put all user-visible copy, including validation and notifications, in both `agent_foreman/locales/{en,es}.json` catalogs with identical keys and placeholders.
- Honor the saved preference, then Accept-Language or device locale, then English. Keep API fields additive. Keep Python and Worker templates synchronized.
- Use `agent_foreman.i18n` or the Worker date/time helpers and locale-aware Intl formatting. Never display raw ISO timestamps or hardcode English month names, clocks or locales in UI code.
- Run `python -m unittest discover -s tests` and `cd cloudflare && npm run check:i18n`. Both must pass.

## Blasto SSO

Keep [the broker contract](spec/sso-broker.blasto.json), [operator guide](docs/SSO_BROKER.md) and both Core relying parties synchronized. Keep authentication on `auth.blasto.dev` separate from connector OAuth. Preserve disabled defaults, verified redirects, PKCE, local RBAC and explicit identity links. Never log credentials or raw grants. The broker uses the parent Cloudflare toolchain and has no npm dependencies. CI checks both runtimes and both language catalogs.

## Help & Docs

Follow [the help rules](AGENTS.md#help--docs). Update the frozen English and Spanish guides with product changes. Cover both the authenticated provider path and the offline excerpt path in Python and Worker tests.
