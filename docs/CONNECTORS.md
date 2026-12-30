# Blasto Core connectors

Open **Connections & Secrets**. Search for a service, choose **Connect** to sign in or **Connect with Key** to paste a key, token or app password, give the account a distinct label, and select **Test Connection**. **Connect** appears only when OAuth is configured for that service. The dialog asks for the details that service needs and says where to find them. **Edit** changes the label, the key or any other detail. **Disconnect** removes the local account. Use the revoke endpoint first if remote revocation is needed. The [v5 contract](../spec/connectors.blasto.blastospec) describes the JSON routes.

Core owners, admins and members can add connections. Each person has a private hub vault, so nobody uses the connections of someone else unless an owner [shares an action](#share-one-action). Viewers cannot add any. The installation bearer uses the vault of the sign-in owner. Use separate deployments for isolated tenants. **Saved Keys**, at the bottom of the same page, are stored separately so adding a mailbox never grants a coding worker access to it. GitHub is the one exception: a job that names a repository also receives the owner's connected GitHub account when it has no saved GitHub key.

A GitHub account connected here also appears in `GET /api/connections` with `source: "connectors"`, and works for repository lists, repository creation and pull requests under `/api/github/`. Core renews an expiring GitHub sign-in before those requests. Workers never receive it, except that a job that names a repository, runs outside a bot chat, requests no specific keys and has no saved GitHub key receives its owner's account as `GITHUB_TOKEN`. No other connected service reaches a job.

## Share one action

1. In **Team & Permissions**, create the recipient as an individual Core user. Use their own Core identity for Vibe. Sharing a Core token between people gives everyone the same permissions.
2. In **Connections & Secrets → Share a connection**, choose the team member, connection and action. Review the action carefully. Reading account details can return business data such as a Stripe balance. Mail, calendar, file and task actions cover the connected account.
3. For GitHub, enter a single repository such as `company/site`. Grant each action separately. **Read repository contents** lists a directory or reads one file on the default branch. **Create a branch** needs a branch name and a commit SHA. **Open a pull request** needs a title and two branches in that repository. Merge, push, administration and account-wide repository listing are unavailable through a share.
4. For REST or MCP, enter the exact configured operation or tool name. The recipient can supply its inputs. A webhook grant allows sending a payload to the configured destination. Give these permissions only for operations whose inputs you trust the recipient to control.
5. The recipient opens **Connections & Secrets → Shared with me**, enters the sharing owner's Core ID if different from `owner`, and loads the connections. Listing requires `tasks:read` and invoking requires `tasks:write`. Sending email requires confirmation.

Use **Revoke access** to stop future calls. **Recent activity** shows the last 200 events in the owner's encrypted connector store. Calls already dispatched can finish. Account edits can invalidate a grant. Remove it and grant access again after checking the updated connection.

Core brokers these actions. A grant never adds the connection to the recipient's personal vault, GitHub picker or job environment. Built-in providers use the actions in [the action registry](../blasto_node/share_actions.json). Availability depends on the provider's API permissions and sign-in method. For Saved Keys, only compatible accounts that apply to all projects are candidates. Core uses the [field mapping](../blasto_node/share_fields.json) for multi-field accounts. Use the provider connection form when additional settings such as a mail server are required. Project-specific secrets, raw custom secrets and password vault entries stay private.

The dashboard embeds the [provider artwork](../blasto_node/provider_logos.json) locally. Brand marks come from [SVG Logos](https://github.com/gilbarbara/logos) and [Simple Icons](https://simpleicons.org/) via Iconify (`@iconify-json/logos` 1.2.21 and `@iconify-json/simple-icons` 1.2.107, CC0). Trademarks belong to their respective owners. Generic connection types and Origin use local symbols.

## Configure Core

1. Set `BLASTO_PUBLIC_URL` to the externally visible HTTPS origin. Set a random, persistent `BLASTO_CONNECTOR_KEY` of at least 32 random bytes in the process secret manager or run `npx wrangler secret put BLASTO_CONNECTOR_KEY` from the Core Worker package. Keep the key separate from backups. Changing it without migrating data prevents access.
2. Leave `BLASTO_OAUTH_MODE` unset or set it to `direct`. Use `broker` only with a [broker you have deployed](#deploy-oauthblastodev). Set `BLASTO_OAUTH_GOOGLE_CLIENT_ID` and, for confidential clients, `BLASTO_OAUTH_GOOGLE_CLIENT_SECRET` on Core. Replace GOOGLE with the uppercase provider slug for each additional app. Direct mode expects both values. Use server secrets for each confidential value. Restart or redeploy Core.
3. Register the exact redirect URI for each app. Direct mode uses `https://core.example.org/api/connectors/oauth/google/callback`. Register the separate `/api/connections/oauth/google/callback` if using the legacy picker. Broker mode uses `https://oauth.blasto.dev/callback/google`. Core must have the same client ID used at the broker. Public clients must permit PKCE without a secret. Never distribute a confidential app secret to independently operated installs.
4. Check `GET /api/connectors/providers` with an authenticated session. Availability indicates local configuration. Verify the provider accepts the requested scopes, S256 and the selected client type before rollout. Some providers require app review, partner approval or additional account-specific setup. Use the manual fallback where needed.

Python encrypts the hub with Fernet. Without an explicit key it can use the existing deployment secret or a local mode-0600 key. The Worker requires the hub key and uses AES-GCM. Existing connection documents remain readable and encrypt on subsequent saves. Legacy fallback keys can reside next to the data in local storage or SQLite. Protect the entire state directory and database because those backups can contain the decryption key.

## Deploy oauth.blasto.dev

This broker is optional and is not running today: `oauth.blasto.dev` has no DNS record. Use `BLASTO_OAUTH_MODE=direct`, or leave the mode unset, and sign-in returns straight to your Core address. Choose `broker` only after you complete the steps below, or every new sign-in fails.

1. Use an active Cloudflare zone for **blasto.dev** in the account that will own the Worker. Check DNS for an existing `oauth` record and confirm ownership before retiring a conflicting CNAME or transferring existing traffic.
2. Register each OAuth app with its broker callback. Set `BLASTO_OAUTH_BROKER_URL=https://oauth.blasto.dev` on Core. The broker receives client IDs only. Keep token endpoint credentials in Core.
3. Run the following commands from the repository root. Generate a unique signing secret with a password manager and enter it at the Wrangler prompt. Repeat the client ID step for each provider.

```sh
cd cloudflare/oauth-broker
npm ci
npm run check && npm test
npx wrangler login
npx wrangler whoami
npx wrangler deploy
npx wrangler secret put BROKER_STATE_SECRET
npx wrangler secret put BLASTO_OAUTH_GOOGLE_CLIENT_ID
npx wrangler secret put BLASTO_OAUTH_MICROSOFT_CLIENT_ID
curl -fsS https://oauth.blasto.dev/health
curl -fsS https://oauth.blasto.dev/providers
```

4. The checked-in custom domain route provisions DNS and TLS. Verify the hostname in Workers & Pages → blasto-oauth-broker → Settings → Domains & Routes and confirm the managed record in DNS. See [Cloudflare custom domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/).
5. The broker accepts HTTP loopback origins on localhost and 127.0.0.1, and HTTPS subdomains of blasto.dev. Add approved external HTTPS origins as comma-separated `ALLOWED_RETURN_ORIGINS` with `npx wrangler secret put ALLOWED_RETURN_ORIGINS`. Use exact origins without paths or trailing slashes. Only allow trusted deployments. Keep request query strings out of logs.
6. Start OAuth from Core. The broker redirects with a signed ten-minute envelope, validates the signature, provider, expiry and return origin, and returns the authorization code and original state. Core consumes its encrypted pending verifier once. The broker has no user token store. Visit Connections & Secrets again after the callback returns account metadata.

## Email and productivity

* **Google Workspace** - Create a Google Cloud project. Enable Gmail, Calendar, Drive, Docs, Sheets and People APIs. Configure the consent screen, audience, test users and scopes listed by the registry. Create a Web application OAuth client with the exact redirect URI. Configure Core and authorize a test user. Verify a list request and a draft. Review [Google web-server authorization](https://developers.google.com/identity/protocols/oauth2/web-server) before publishing.
* **Microsoft 365** - In Entra ID → App registrations create a multitenant app, selecting personal accounts too if needed. Add a Web redirect, create a client secret, and copy its value to Core. Add delegated Microsoft Graph permissions for the operations in the registry and obtain tenant consent. Use separate slugs for Teams and Azure. Test with the intended tenant through the common endpoint. See [Microsoft authorization flows](https://learn.microsoft.com/entra/identity-platform/msal-authentication-flows).
* **Apple iCloud** - Enable two-factor authentication and generate an app-specific password under Apple Account → Sign-In and Security. Enter the iCloud mailbox and this password. Python uses TLS IMAP at imap.mail.me.com on 993 and STARTTLS SMTP at smtp.mail.me.com on 587. Use the full account collection URLs under caldav.icloud.com and contacts.icloud.com in `caldav` and `carddav` for DAV. Calendar events use VEVENT and reminders use VTODO. Collection discovery and conflict resolution are the caller's responsibility.
* **Generic mail** - Choose Fastmail, Yahoo, Zoho, Proton Bridge or custom. Review the returned preset hosts and ports. For custom connections provide `imap` and `smtp` as host and port strings. Use `tls: "starttls"` for explicit IMAP TLS. SMTP requires STARTTLS. Proton Bridge needs a trusted certificate and local access. Set `BLASTO_ALLOW_LOCAL_CONNECTORS=1` only on an isolated development instance.
* **Worker mail** - Bind a private trusted service named `MAIL_ADAPTER` for socket mail and DAV. It receives a POST to `/mail` containing `account` with credentials, `route`, `method` and `input`. Implement it using the Python mail adapter or equivalent, validate resolved addresses, disable logging, enforce send consent and return JSON. Without this binding these operations fail closed, and the error says that mail is not turned on for the server. Google, Graph and the iOS snapshot use HTTP directly.
* **Blasto iOS** - Request device permission for EventKit calendars and reminders and for Contacts. Obtain the supported collections from `GET /api/connectors/apple/device-bridge`. POST a complete `{"snapshot":{"events":[],"reminders":[],"contacts":[],"notes":[]}}` with authorized records only. Include notes only when explicitly shared. The snapshot replaces the previous workspace snapshot. Add an Apple account with `auth_mode` set to `device_bridge` to read events, reminders and contacts. This server contract does not install a Flutter client.

Use `account_id` in query parameters for reads and JSON for writes. Repeat requests per account. Use `q` for provider-specific searches. A draft takes `to`, `subject` and `body`. Sending requires a separate POST to `/api/connectors/mail/send` with the literal JSON boolean `confirm_send: true`. Always review recipients and content first.

## Work apps

1. Create an app in the provider's developer console. Choose a server OAuth application where available and register the callback above using the exact provider slug. Read `required_scopes` in discovery and grant only the operations needed. Empty scopes can indicate app-level permissions.
2. Configure client credentials in Core, install the app in the target workspace and connect the account. For Shopify and Zendesk sign-in, set `BLASTO_OAUTH_SHOPIFY_TENANT` or `BLASTO_OAUTH_ZENDESK_TENANT` to the subdomain label on Core and the broker. A store or Zendesk address saved on a connection wins over this value for its requests. A connection saved without one can be edited without entering it, and keeps using this value.
3. Check the account and invoke an advertised action with `{"account_id":"…","action":"profile"}`. The profile check varies by provider. Plan restrictions and permissions can limit live operations. See [Service details](#service-details) for accounts that need more than one value. The registry lists configured adapters.

| Category | Setup and verification |
|---|---|
| Chat & Messaging | Install Slack, Discord, Teams or Zoom in the target organization. Try Slack channels or Teams teams with the necessary read permissions. |
| Projects & Docs | Share Notion pages with the integration. For tasks supply the team, board or list as `list_id` for Linear, Monday.com, ClickUp and Trello. Use `project_id` for Asana, and the project key in `project_id` for Jira. Jira sign-in also needs `cloud_id`, and an API token uses the saved site instead. Trello uses manual credentials. |
| Code & Ops | Authorize GitHub, GitLab, Bitbucket, Sentry, Datadog or PagerDuty. Verify organization access. GitHub supports the repos action. |
| Business & Billing | Start with a sandbox for HubSpot, Salesforce, Zendesk, Intercom, Stripe Connect, QuickBooks or Shopify. QuickBooks sign-in saves the company ID. A pasted token needs `realm_id`. Square, WooCommerce, Shippo, EasyPost and Freshdesk take a pasted key. A WooCommerce store must use HTTPS and can be in a folder of a site. |
| Files & Design | Grant file metadata access to Dropbox and Box. Verify Figma using the profile action. Calendly and Airtable, listed under their own categories, use the same action. Cloudinary and Mux take a key and its secret. |
| Hosting & Cloud | Register the matching Cloudflare, Vercel, Azure, Google Cloud, DigitalOcean, Netlify or Supabase app and verify resource visibility. bunny.net takes the API key of the account, not the password of a storage zone. Databases take the connection address. See [Databases](#databases). |

These services also have a sign-in page:

| Service | Before people can sign in |
|---|---|
| X | Turn on OAuth 2.0 user authentication for the app. |
| Meta | Add Facebook Login. Meta gives no refresh token, so people sign in again when the access ends. |
| LinkedIn | Add **Sign In with LinkedIn using OpenID Connect**. Most apps get no refresh token. |
| TikTok | Add Login Kit for the web. TikTok calls the client ID a client key. Save it as `BLASTO_OAUTH_TIKTOK_CLIENT_ID`. |
| Reddit | Create an app of the type web app. |
| Spotify | Create an app that uses the Web API. |
| YouTube | Turn on the YouTube Data API. Use the slug `youtube`, apart from `google`. Core asks only to read the channel. |
| DocuSign | Move the app to production. Demo accounts do not work. |
| Xero | Create a web app. |
| Coinbase | Coinbase gives sign-in apps only to approved partners. |

Core asks for the smallest useful access. Most of these sign-ins only read a profile. DocuSign has no read-only choice: its `signature` scope also lets an app send documents.

### Service details

`GET /api/connectors/providers` lists the `fields` of each service that needs more than one value, with `secret`, `optional`, `alternative`, `multiline`, `options` and `placeholder` where they apply. Send secret fields inside `credentials` and the others inside `settings` when you create or edit the account. An empty value removes a saved one. Core returns `settings`, and the names of saved secrets as `credential_fields`, but never a secret value. Services without `fields` take one `token`, such as Square, Shippo, EasyPost, bunny.net, Clerk, OpenWeather, Mapbox and Google Maps.

| Service | Settings | Credentials |
|---|---|---|
| AWS | `region` (optional) | `access_key_id`, `secret_access_key`, `session_token` (optional) |
| Azure | `tenant_id`, `client_id` | `client_secret`, or an access `token` alone |
| Google Cloud | | `service_account_json`, or an access `token` alone |
| Firebase | | `service_account_json` |
| Cloudflare R2 | `r2_account_id`, `bucket` (optional), `region` (`global`, `eu`, `us` or `fedramp`, optional) | `access_key_id`, `secret_access_key` |
| App Store | `issuer_id`, `key_id`, `bundle_id` | `private_key` |
| Apple Push Notifications | `team_id`, `key_id`, `bundle_id` | `private_key` |
| CloudKit | `container`, `key_id`, `environment` (`production` or `development`, optional) | `private_key` |
| Jira | `site`, `email` for an API token | `token` |
| Datadog | `site` | `api_key`, `application_key` (optional) |
| New Relic | `region` (`us` or `eu`) | `api_key` |
| Twilio | `account_sid`, `api_key_sid` (optional) | `auth_token`, or `api_key_secret` with `api_key_sid` |
| Trello | | `api_key`, `token` |
| PlanetScale | `service_token_id` (optional) | `token` |
| Railway | `token_type` (`account`, `workspace` or `project`) | `token` |
| Bitbucket | `username` for an API token or app password | `token` |
| Shopify | `domain` | `token` |
| WooCommerce | `site`, `consumer_key` | `token` (the consumer secret) |
| Freshdesk | `subdomain` | `token` (the API key) |
| SendGrid | `region` (`us` or `eu`, optional) | `token` (the API key) |
| Cloudinary | `cloud_name`, `key_id` (the API key) | `token` (the API secret) |
| Mux | `key_id` (the access token ID) | `token` (its secret key) |
| PayPal, UPS, FedEx, USPS | `client_id`, `environment` (`production` or `sandbox`, optional) | `client_secret` |
| Plaid | `client_id`, `environment` (`production` or `sandbox`, optional) | `token` (the secret of that environment) |
| Amazon Seller | `client_id`, `region` (`na`, `eu` or `fe`, optional) | `client_secret`, `refresh_token` |
| Auth0 | `domain`, `client_id` | `client_secret` |
| Zendesk | `subdomain`, `email` for an API token | `token` |
| QuickBooks | `realm_id` | `token` |
| PostgreSQL, MySQL, MongoDB, Redis, RabbitMQ, Memcached | | `connection_url` |
| Apache Kafka | `username` (optional) | `connection_url`, `password` (optional) |

PayPal, UPS, FedEx, USPS, Amazon Seller and Auth0 trade the client ID and secret for a short token on each request. UPS, FedEx, USPS and Auth0 have no small request to read, so their test only checks that this sign-in works. OpenWeather and Mapbox accept a key only in the address of a request. Their test looks up London, and the Google Maps test searches for it.

Core saves a pasted key under the name in this table. It removes white space around a pasted key, but saves mail passwords exactly as given. Older apps and API clients can send it as `token`, `access_token` or `api_key`, and one saved that way is listed under the name in the table and moves to it on the next edit. The `api_key` of Trello is a separate value. A new key always replaces the saved one, whatever its name.

App Store, Apple Push Notifications and CloudKit give you a private key file. Core uses it to sign each request and never sends the file itself. Apple checks a push key only when a real notification is sent, so its test signs one token, sends nothing and passes with a `note`.

Twilio has one box for its secret, so a saved `api_key_secret` is listed as `auth_token`. It keeps its own name until you replace it. A new `auth_token` sent without an `api_key_secret` also removes the saved `api_key_secret`, and with `api_key_sid` it is used as the secret of that API key. If you send both, Core keeps both: `api_key_secret` signs requests while `api_key_sid` is set, and `auth_token` signs them otherwise.

Core checks each setting before it is saved and before it enters a URL. Full web addresses are shortened to the part Core needs.

**Test Connection** asks each service for something small that a valid key can read. AWS uses `GetCallerIdentity`. Azure and Google Cloud first trade the saved details for an access token. If they sign in but may not read the resource, the test passes with a `note`. If the sign-in itself is refused, the test fails. A Resend key that can only send emails also passes with a `note`. A failure says what to fix, such as the key, the permission or the web address, and never repeats the reply of the service.

Core renews a sign-in that has ended or ends within a minute before it sends a request, and once more if the service refuses the token. If the sign-in cannot be renewed, the error asks you to connect the service again.

### Databases

Connect a database by pasting its connection address. You usually find it on the page of the database, under a name such as **Connection string**. Core saves it encrypted, like a password.

| Service | What the address looks like |
|---|---|
| PostgreSQL | `postgres://user:password@db.example.com:5432/shop` |
| MySQL | `mysql://user:password@db.example.com:3306/shop` |
| MongoDB | `mongodb+srv://user:password@cluster.example.com/shop` |
| Redis | `rediss://default:password@cache.example.com:6379` |
| Apache Kafka | `kafka.example.com:9092`, with the user name and password in their own boxes |
| RabbitMQ | `amqps://user:password@rabbit.example.com/shop` |
| Memcached | `memcache+tls://cache.example.com:11211` |

In a user name or password, write `%40` for `@`, `%3A` for `:` and `%2F` for `/`.

**Test Connection** signs in, asks for something harmless and hangs up. It does not read or change your data, and Core has no action that runs a query.

Core never sends a password without encryption. PostgreSQL and MySQL switch to encryption by themselves, and so does Kafka when it has a password. For the others the address must ask for it: `rediss`, `amqps`, `memcache+tls`, `mongodb+srv` or `tls=true`. The certificate must come from a public authority. Some hosted databases, such as Amazon RDS, sign their own certificates, and the Worker cannot connect to those. A Python Core can trust one more authority through `SSL_CERT_FILE`.

The database must accept connections from the internet. Private addresses are refused unless you set `BLASTO_ALLOW_LOCAL_CONNECTORS=1` on a Core of your own. That setting also allows a password without encryption.

Core signs in with a user name and password. Client certificates and the sign-in of a cloud account, such as AWS, are not supported.

### Cloudflare API tokens

Choose **Connect with Key** and paste an API token. User tokens need nothing else. Account tokens start with `cfat_`, belong to one account and usually need its Account ID too. API clients send it as `account_id` or `CLOUDFLARE_ACCOUNT_ID` when they create or edit the account, and an empty value removes it. Core accepts exactly 32 hexadecimal characters and returns the saved value as `provider_account_id`.

**Test Connection** uses these checks in order and passes on the first success:

| Token | With an Account ID | Without one |
|---|---|---|
| Account (`cfat_`) | `accounts/{id}/tokens/verify`, `accounts/{id}` | `accounts` |
| Any other | `accounts/{id}/tokens/verify`, `accounts/{id}`, `user/tokens/verify` | `user/tokens/verify`, `accounts` |

A verify check passes only for an `active` token, and the `accounts` list must not be empty. A disabled or expired token fails at once. If an account token cannot be checked without an Account ID, the error says so.

## Custom connections

Use **Add Custom Connection** under **Saved Keys** for simple addresses. For advanced settings POST JSON to `/api/connectors/custom`, then POST to `/custom/{id}/test` or `/custom/{id}/invoke` under the same API prefix. Store secret fields inside `credentials`. Labels are public metadata. Only use endpoints you trust with the configured credentials.

* MCP accepts an HTTPS `url`, optional credential headers or bearer token, and optional `tools` metadata. Core sends `initialize` first and keeps the `Mcp-Session-Id` the server returns when all its characters are visible ASCII. If the server has no sessions, Core sends stateless requests instead. Test requests tools/list. Invoke uses `action` and `input` for tools/call. The server must return JSON or a finite event stream.
* REST accepts `base_url`. Test sends HEAD, then GET if the server does not support HEAD. It also accepts an inline OpenAPI document under `openapi` or manual `actions` such as `{"list":{"method":"GET","path":"/items"}}`. Invoke by action name or operationId. Auth modes include none, api_key, bearer, basic, oauth2_pkce, oauth2_client_credentials and hmac. Use `credentials.authorize_url`, `token_url`, `client_id` and optional `client_secret` for PKCE. Register the direct custom callback and start `/oauth/custom/start` with the connector ID as `account_id`.
* Mail DAV supports IMAP and SMTP host pairs and HTTPS collection URLs. Supply an email and app password. Use a read action such as contacts to check the collection.
* Webhooks POST a JSON payload, including on test. Set `credentials.hmac_secret` to sign the exact body with HMAC-SHA256. Compare the `X-Blasto-Signature` value using the supplied verification helper before parsing inbound data. Provide a separate receiver and replay policy for inbound events.

Private, loopback, metadata and link-local targets are blocked by default. Redirects are refused. Restrict deployment egress to trusted public destinations, especially when using custom DNS or Worker network bindings.
