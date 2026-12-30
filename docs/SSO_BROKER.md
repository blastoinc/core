# Blasto single sign-on

This opt-in integration connects Blasto Core on a customer domain to the identity broker at `https://auth.blasto.dev`. The separate connector service at `oauth.blasto.dev` has no role in authentication. This change does not provision infrastructure, DNS, provider applications or credentials.

## Operator checklist

1. Obtain deployment and provider registration approval. Review the [OIDC contract](../spec/sso-broker.blasto.blastospec) and Core's `core.sso.v1` endpoints. Keep preview URLs disabled. Route the approved hostname only to the separate SSO Worker.
2. Prepare the `BROKER` Durable Object namespace and the v1 SQLite migration in the broker Wrangler configuration. Use a random, high-entropy Worker secret for `ADMIN_TOKEN`. Restrict management paths to operators. Configure rate limits for public starts, callbacks and token requests. Optional Turnstile uses `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY`; leave both unset to disable the email-form widget. Partial config fails closed. Suppress query strings, cookies, authorization headers, form bodies and token responses in request logs.
3. Register shared apps from the table below. Store the JSON object keyed by provider ID in the Worker secret `APPS`. Each entry needs `client_id` and `client_secret` unless specified otherwise. Use distinct production and test credentials. Confirm issuer, scopes, redirect, consent, privacy disclosures, revocation and app review for each provider before enabling it.
4. For SAML, prepare the private verification companion described below. Leave SAML disabled until the binding and certificate checks work. Exercise signed fixtures, expired assertions, changed audience, duplicate assertions, rollover and logout against a staging IdP.
5. Assign the organization and instance IDs after confirming customer ownership. Never accept a customer's assertion that it belongs to another organization. Use a different confidential client for each app. Protect the broker database, Core state and backups as secrets.

| Provider ID | Registration checklist |
| --- | --- |
| `google` | Web client, OpenID profile and email consent, Workspace hosted domain, Google app verification |
| `microsoft` | Entra web app, common or explicit `tenant`, admin consent, email, groups and `xms_edov` optional claims |
| `apple` | Services ID as client ID, web domain, `form_post`, `team_id`, `key_id` and PKCS#8 PEM `private_key`. The broker mints a ten-minute ES256 client secret. Register relay email senders and offer Apple where required on iOS. |
| `github` | OAuth app, read user and email access, private email handling |
| `facebook` | Facebook Login web app, public profile and optional email permission, app review |
| `gitlab` | GitLab.com OpenID app. Use a custom OIDC connection for self-managed GitLab. |
| `linkedin`, `slack` | Enable each provider's OpenID sign-in product with profile and email access |
| `bitbucket`, `discord` | Account and email scopes on the OAuth consumer, or identify and email on Discord |
| `x`, `instagram`, `tiktok` | Confidential web client with PKCE on X, Instagram business basic access, TikTok Login Kit basic user info. All three require an explicit link. |
| `oidc`, `oidc-<name>` | HTTPS issuer, client ID and secret, space-delimited `scopes` including openid. Set `auth_method` to `client_secret_basic` when required. Verify S256 support. |
| `saml`, `saml-<name>` | Import SP metadata per connection and require signed assertions over HTTP POST |
| `origin` | Unsupported for identity. Its API key integration remains separate. |

Use the exact return URL `https://auth.blasto.dev/callback/<provider-id>` for OAuth and OIDC apps. The provider ID includes any custom connection suffix. Apple posts to this URL. SAML has a separate ACS.

## Register a customer instance

The broker operator accepts the customer's exact origins and sends JSON to `POST /admin/register` with the operator bearer credential. For example, a request for one deployment looks like this.

```json
{
  "org_id": "customer",
  "instance_id": "customer-core",
  "origin": "https://core.customer.example",
  "redirect_uris": ["https://core.customer.example/api/auth/sso/callback"],
  "logout_uri": "https://core.customer.example/api/auth/sso/backchannel-logout"
}
```

Deliver the returned `client_id`, one-time display of `client_secret` and `verification` through a secure channel. The customer publishes the challenge as plain text at `/.well-known/blasto-sso-verification` on that exact HTTPS origin, for example through their reverse proxy. Send the client ID and secret in a JSON POST to `/verify`. Redirects remain disabled until the broker fetches a matching challenge without following redirects. No subdomain wildcards, query strings or fragments are accepted. The only allowed port pattern is `http://127.0.0.1:*/auth/callback`. Core itself always uses its HTTPS callback.

## Configure Blasto Core

Set the Python deployment's existing public URL setting to the external HTTPS origin. Complete local owner setup first. Open **Auth & Security** at `/security`. The owner can also use GET and PUT on `/api/admin/sso/config`. Cookie-authenticated writes require a same-origin request. Supply the registration identifiers and secret, select providers and enable `sso_broker_enabled`. An enabled save synchronizes policy through the authenticated broker endpoint `POST /policy`. An empty client secret leaves its stored value unchanged. The read response omits the secret.

The following policy illustrates the supported fields. Supply credentials separately through the protected settings form.

```json
{
  "sso_broker_enabled": true,
  "org_id": "customer",
  "instance_id": "customer-core",
  "providers": ["google", "oidc-work"],
  "domains": ["customer.example"],
  "matching": "verified_email"
}
```

Configure identical provider IDs and trust settings across one organization's apps for session reuse. Domain lists require a verified address. Core's local MFA and project permissions still apply. Password sign-in stays available.

First link the owner while signed in. **Link my Blasto identity** sends an authenticated POST to `/api/auth/sso/link/confirm`, then opens the returned URL in the same browser. An individual RBAC token can initiate the same flow. The owner service token cannot link.

Matching uses verified, authoritative addresses from Google, Microsoft or Apple and refuses implicit owner linking. Other providers require explicit linking to existing users. Each issuer and subject maps to one active local user. Email collisions or a second implicit link fail closed. A new local ID is created only for a pending project invitation, with the viewer role. Existing accounts keep their roles. No connectors, AI settings or user state move between accounts.

## Protocol and failure handling

- GET `/api/auth/sso/providers` advertises instance availability. GET `/api/auth/sso/start` starts a top-level authorization request. Use `?prompt=none` for silent SSO or open Core with `?sso=silent`. A missing session returns `error=login_required` with the original state. The normal login page remains available. Use `prompt=login` to bypass broker session reuse.
- The broker requires `response_type=code`, `scope=openid profile email` from Core, state, nonce and S256. Browser state lives for ten minutes. Core exchanges the one-use 60-second grant by form POST with client ID, secret, exact redirect URI and verifier. The broker signs ID tokens with RS256 for five minutes. Core pins the issuer and discovery URLs, selects by key ID and accepts RS256 or EdDSA only. It checks audience, authorized party, instance, organization, time, nonce and identity claims.
- The broker uses a host-only, Secure, HttpOnly, SameSite=Lax cookie. The transient upstream binding uses SameSite=None for cross-site form posts. Core stores opaque session digests for 24 hours. Existing local sessions do not call the broker. A failed discovery or exchange returns to login. If the person cancels Google, Microsoft, GitHub, SAML or another provider, or the provider returns an error, the broker redirects to Core with `error` and the original `state`. Core then returns to the originating login page with `sso=denied`, `sso=login_required` or `sso=error` so the red sign-in banner can explain what happened. Missing or expired state falls back to `/?sso=error`. Turning off the feature locally clears SSO grants and sessions without contacting the broker.
- Native clients open the start URL in the system browser with `native_redirect`, `native_state` and `native_challenge` (base64url SHA-256 of a fresh verifier). Use a loopback port or `blasto-*://auth/callback` app scheme, or the customer HTTPS path `/auth/callback` with OS app links. Only a code and state return to the app. Check state and POST JSON containing `code`, `state` and `verifier` to `/api/auth/sso/handoff` within 60 seconds. The response contains `token` and `expires_in` for local bearer use. App manifests and desktop integrations live in their own repositories.
- The broker also issues an opaque five-minute access token for `/userinfo`. Clients can authenticate at `/introspect` or `/revoke`. A broker policy with `refresh=true` enables rotating refresh grants limited by the original session. Core uses local sessions.
- Local sign-out is independent. POST `/api/auth/sso/logout` also returns the optional broker logout URL. A same-origin confirmation at the broker clears its session and sends signed, five-minute `logout+jwt` tokens by form POST to the registered logout endpoints. Core validates the logout event and session ID, rejects ID tokens there and invalidates matching sessions and pending handoffs. Delivery failures are audited. A disconnected instance may retain sessions until local logout or expiry.
- The Durable Object publishes the current and next public keys and retains the previous public key for overlap. Rotation occurs on first use after 30 days or on an operator-authenticated POST to `/admin/rotate`. For compromise send `{"emergency":true}` to drop the old public key and clear RP caches. Core caches JWKS for ten minutes and throttles unknown-key refresh to once per ten seconds. Broker audit entries expire after 90 days. Inspect failed delivery events and Core's bounded denial log without logging tokens or assertions.

## Core as the identity provider for your apps

Core signs people in to the rest of the stack: Vibe, Bots, Pulse, Command Center, Admin and their desktop and mobile apps. They sign in once with Core and open every app they have a role in. This works with or without the broker described above. With the broker enabled, the Core sign-in page also links to it. The contract is `identity_provider` in [sso-broker.blastospec](../spec/sso-broker.blastospec), with an identical copy in `sso-broker.blasto.blastospec`.

### Register an app

An owner or administrator sends JSON to `POST /api/admin/sso/clients`.

```json
{
  "client_id": "vibe-web",
  "app": "vibe",
  "name": "Blasto Vibe",
  "redirect_uris": ["https://vibe.customer.example/auth/callback"],
  "post_logout_redirect_uris": ["https://vibe.customer.example/"],
  "backchannel_logout_uri": "https://vibe.customer.example/auth/backchannel-logout"
}
```

Core returns `client_secret` once and stores only its digest. Send the same `client_id` again to change the client, with `"rotate_secret": true` for a new secret. Desktop and mobile apps set `"public": true`, have no secret and can register `http://127.0.0.1:*/auth/callback`, `http://localhost:*/auth/callback` or `blasto-<name>://auth/callback`. All other redirect addresses must match exactly. Deployments can also supply clients as a JSON array in the secret `SSO_APP_CLIENTS`, with `client_secret` or a hex SHA-256 `secret_hash`. A client saved in Core replaces one with the same ID there. On Python set `BLASTO_PUBLIC_URL`, because its origin is the token issuer.

### Built-in desktop and mobile clients

Every Core already has the public clients of the Blasto desktop and mobile apps. There is nothing to register.

| Client ID | App | Redirect addresses |
| --- | --- | --- |
| `vibe-desktop` | `vibe` | `http://127.0.0.1:*/auth/callback`, `blasto-vibe://auth/callback` |
| `vibe-mobile` | `vibe` | `blasto-vibe://auth/callback` |
| `bots-desktop` | `bots` | `http://127.0.0.1:*/auth/callback`, `blasto-bots://auth/callback` |
| `bots-mobile` | `bots` | `blasto-bots://auth/callback` |
| `pulse-desktop` | `pulse` | `http://127.0.0.1:*/auth/callback`, `blasto-pulse://auth/callback` |
| `pulse-mobile` | `pulse` | `blasto-pulse://auth/callback` |
| `command-center-desktop` | `command_center` | `http://127.0.0.1:*/auth/callback` |
| `command-center-mobile` | `command_center` | `blasto-command-center://auth/callback` |
| `quick-desktop` (Forge) | `core` | `http://127.0.0.1:*/auth/callback` |
| `node-desktop` | `core` | `blasto-node://auth/callback` |

Forge can also use its access token to send work to Core as the person who signed in. It can list AI models, submit a task, read a job or add instructions to it, and list or create GitHub repositories. Anyone signed in can read the public ID of Core's GitHub app with `GET /api/github/app`, which Forge uses to sign in to GitHub on the computer. Core never returns the app's secret. An owner can also start a GitHub connection. Finishing a connection in Core still needs a browser session. The person's Core role and permissions still apply. Core refuses that token everywhere else except when creating or approving a QR sign-in, and refuses the other apps' tokens on these requests.

Blasto Vibe's server can also ask Core for the person who is signed in to Vibe, so its Coding page needs no personal token. It sends its client ID and secret with HTTP Basic and the person's Core session ID in `X-Blasto-Session`. Core accepts this only from a client of the `vibe` app that has a secret, and only on the requests the Coding page makes, such as listing projects and submitting tasks. The person's Core role, projects and permissions still apply. Access ends as soon as they sign out or lose their role in Vibe.

Blasto Node signs in as `node-desktop` with the same steps, but its code exchange returns a `blasto_core` session cookie and no tokens, because Core does not let an app token register a node. The session is separate from the browser's and lasts as long as one from a QR sign-in. If the browser signed in through the broker, Blasto Node's session ends with that broker sign-in, and signing out of either ends both. If the browser passed a second factor, Blasto Node also gets a `blasto_core_mfa` cookie for a copy of that second-factor session, ending at the same time, at most 12 hours after the factor was checked. Where your policy requires a second factor, sign in again after that to make account changes from Blasto Node. A replacement for this client gets ordinary tokens, which Blasto Node cannot use.

Mobile clients also return to their address after sign-out. These clients have no secret, need PKCE with S256 and cannot use the password grant. People still need a role in the app.

A client with the same ID in `SSO_APP_CLIENTS` replaces a built-in one, and a client saved in Core replaces both. Send every field, including `"public": true`, because nothing is copied from the built-in client. `GET /api/admin/sso/clients` marks a built-in client with `"builtin": true` until it is replaced. Deleting one returns 409. Deleting a saved replacement restores the client it replaced.

### Sign in

1. Send the browser to `/authorize` with `response_type=code`, `client_id`, `redirect_uri`, `state`, `code_challenge` and `code_challenge_method=S256`. Add `prompt=none` for a silent check.
2. Exchange the code at `/token` within 60 seconds with `code_verifier` and the client secret, if the app has one. ID and access tokens last five minutes. Each refresh returns a new refresh token, valid for seven days.
3. Call `/introspect` or `/userinfo` when an app needs the current role. Both check the session, the user, the 2FA policy and the app role again. A role that was removed stops working there at once and in unexpired tokens within five minutes.

A confidential server app can use `grant_type=password` for its own sign-in form. It returns 403 `mfa_required` when the 2FA policy needs an `mfa_code`.

### Roles by app

Open **Team & Permissions**, expand **Advanced** and find **App Access**. Give each person a password and a role for each app. Extra permissions can be allowed or denied, and any app ID that matches `^[a-z][a-z0-9_-]{0,31}$` works for your own apps.

Core owners have every Blasto app. Fresh setup stores the first owner with those roles, and an existing owner missing an app entry is backfilled. Secondary Core owners receive those defaults as derived grants. Demoting a Core owner withdraws the derived grants immediately, including Admin, Command Center and Bots, unless that app was granted explicitly. Everyone else has only the apps they have a role in. **Admin is for operators**: only owners have it, and only an owner can grant it. Managers cannot grant Core permissions they do not have.

Under **New people** in **Team & Permissions**, an owner chooses the project roles that everyone added later starts with, and whether people who join through Blasto single sign-on become a `viewer` or a `member` in Core. A member can also use Blasto Vibe as a developer. Until an owner saves a choice, new people have no project roles and join as viewers. People who already have an account do not change. The same settings are at GET and PUT `/api/rbac/defaults`.

For Command Center, set `tenant_id`, `store_ids`, `team_ids`, `product_scopes`, `surface` or `manifest` in the `scopes` of `apps.command_center` through the users API. Its `manager` role is sent as `store_manager`. Command Center currently refuses `*` as a store or team ID, so list the IDs for managers, operators and viewers. Owners and administrators need none.

### Session length

A Core session lasts one day. Opening an app through `/authorize`, silently or after
sign-in, extends it to seven days and sends the `blasto_core` cookie again with
`Max-Age=604800`, so the browser stays signed in for the same seven days. App
servers that call `/token` also extend the session, but never receive the cookie.
Sessions from the sign-in broker still end after 24 hours.

### Sign out everywhere

`/logout` ends the Core session and every app session that came from it. `/revoke` does the same for a token or session ID. Core then posts a signed `logout+jwt` to each registered `backchannel_logout_uri`. Delivery is best effort, so apps must also check sessions with Core. Changing a password, deactivating or deleting a user, or revoking a session under **Active sessions** has the same effect.

## SAML verification companion

The Worker handles metadata, ACS routing, one-use RelayState, browser binding and OIDC issuance. Configure the optional private `SAML` service binding to an internal HTTP service running the WSGI `application` in `cloudflare/sso-broker/saml/companion.py` with Python 3.11+, maintained SignXML 4.x and lxml. Provision this separately only for SAML. Keep the companion inaccessible from the public network and disable request logging. Without the binding the ACS rejects all assertions.

Set `metadata_url` or `metadata_xml` for a single IdP entity, or set `entity_id`, HTTPS `sso_url`, optional `slo_url` and a `certs` array of signing certificates. Use trusted metadata and overlap old and new signing certificates during rollover. The SP entity ID and metadata URL are `https://auth.blasto.dev/saml/<client_id>.<connection>/metadata`. Replace `metadata` with `acs` for the assertion consumer. Configure HTTP POST, persistent NameID, signed assertions, email and groups attributes. The verifier reads only the signed assertion and checks issuer, audience, recipient, request binding and validity with 60 seconds of skew. Optional logout initiates a POST LogoutRequest. IdPs requiring signed requests or encrypted assertions need additional integration.

## Verification

GitHub Actions runs Python discovery, the parent Cloudflare TypeScript and localization checks, broker JSON and TypeScript checks, and both SSO Node suites. The broker has no npm dependencies or separate lockfile. Tests use isolated stores, generated keys and simulated upstream responses. Provider approval, domain verification and staging tests remain operational prerequisites.
