# Blasto Core specs

`service.blastospec` is the overall service and cross-repo contract. Each major module also has its own BlastoSpec file. Existing detailed contracts stay in place.

| File | Module |
| --- | --- |
| `service.blastospec` | Overall Core service |
| `jobs.blastospec` | Job engine, review and routing |
| `help.blastospec` | In-app docs and help assistant |
| `access.blastospec` | Sign-in, users, RBAC, MFA and Turnstile |
| `licensing.blastospec` | Commercial licenses |
| `workers.blastospec` | Worker fleet, model servers and Workers AI |
| `workspaces.blastospec` | Isolated workspaces and toolchains |
| `secrets.blastospec` | Vault, connections and 1Password |
| `remote.blastospec` | Browser sessions and remote desktop |
| `updates.blastospec` | Rolling updates and recovery |
| `storage.blastospec` | Durable and blob storage |
| `database.blasto.blastospec` | Shared database choices |
| `context.blastospec` | System learned context |
| `tenants.blastospec` | Tenant isolation and sharing |
| `email.blastospec` | Email delivery and preferences |
| `onboarding.blastospec` | Invite-only setup and waitlist |
| `sso.blastospec` | SSO relying party and Core identity provider |
| `sso-broker.blastospec` | Broker and identity-provider contract |
| `sso-broker.blasto.blastospec` | Identical copy of the broker contract |
| `voice.blastospec` | Voice model settings |
| `trust.blastospec` | Trust and guardrails APIs |
| `trust-guardrails.blasto.blastospec` | Detailed trust contract |
| `schedules.blastospec` | Scheduled task APIs |
| `schedules.blasto.blastospec` | Detailed schedules contract |
| `connectors.blastospec` | Connector APIs |
| `connectors.blasto.blastospec` | Detailed connector contract |
| `safety.blastospec` | Core safety APIs |
| `core-safety.blasto.json` | Detailed attestation and bundle contract |
| `localization.blastospec` | Language preference APIs |
| `i18n.blastospec` | Detailed localization contract |
| `reply-budget.blastospec` | Context reply-budget rule |
| `token-estimate.blastospec` | Prompt token estimate rule |
| `invite-status.blastospec` | Invite redemption HTTP outcomes |

Keep `blastospec.enforcement.json` in the repository root. Version 5 service files are checked with `node spec/contracts.mjs`. Operation files are checked with `blasto spec check`.
