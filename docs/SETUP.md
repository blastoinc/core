# Set up Blasto Core

## Install without technical setup

Use the [Blasto stack installer](https://github.com/blastoinc/stack-installer) to install Blasto. It has a graphical and a command-line version and handles the technical setup, including the database. You need at most the domain name you want to use, and you do not paste keys. Keep **Hyperdrive with MySQL**, the recommended database, or choose **D1**. Then create your owner account and continue with [Connect an execution machine](#4-connect-an-execution-machine).

The rest of this guide is for operators and developers who deploy Core by hand.

Core is overall system configuration and the job engine. **Machines** lists the computers that run jobs for Blasto Vibe and Blasto Bots. Coding work is in the **Coding** area of Blasto Vibe and projects are in its **Settings**.

Start with one dashboard, one repository and one trusted machine. You can run the dashboard locally first or deploy it to Cloudflare. Choose one control plane per workspace. A local dashboard and a hosted dashboard have separate queues and owners.

## Follow a task through Blasto

```text
vibe-mobile (Flutter) ↔ Blasto Vibe ↔ Blasto Bots ↔ bots-mobile (Flutter)
                         ↕              ↕
                    Blasto Core API and dashboard
                         ↕              ↘ Email delivery
                queue and leases
                         ↕
                execution machines → provider CLI → Git worktree
```

Blasto Core owns projects, jobs, leases, credentials and review. A Cloudflare Worker handles HTTP traffic and routes it to a SQLite-backed Durable Object. A **worker machine** is a separate process that connects outbound, claims work, runs a provider and reports a result. No inbound SSH port is needed.

For optional [remote control](remote-control.md), run a separate display worker on a trusted machine. It uses an owner token and can control the local desktop. Configure the vault and worker keys before using credential fill.

Blasto Bots can coordinate bot activity and shared spaces. Blasto Vibe can collect plans and human input, including a Planning Worksheet. Their Flutter clients connect to their respective services. The arrows describe integration points. This guide covers Core only. Connecting a service requires an adapter on that service. A convenient domain layout is `core.blasto.dev`, `bots.blasto.dev` and `vibe.blasto.dev`. Substitute domains you control throughout.

## 1. Prepare the Blasto Node CLI

Install Git and Python 3.11 or later on Linux or macOS. On Windows, use the Blasto Node app, which runs coding jobs without a separate Python. Use the Blasto Node CLI from the compiled Blasto packages. You do not clone a repository or build anything. The command and environment variable names below are stable compatibility interfaces.

### Option A · Local dashboard

In a test Git repository with at least one commit, run

```sh
blasto-node init
blasto-node plan
blasto-node ui --host 127.0.0.1 --port 8765
```

The `blasto` and `agent-foreman` commands still work. On upgrades, existing `FOREMAN_*` and `AGENT_FOREMAN_*` settings remain valid. Set the new names to override them.

Inspect the starter task before executing anything. Open `http://localhost:8765` and keep the terminal running. Use localhost for secure cookies. For remote use, put the server behind HTTPS, set `BLASTO_PUBLIC_URL` to its exact external origin and set a strong `CORE_API_TOKEN` before exposing it. Persist the state directory, including `fleet.json` and the secrets store, on private storage. Back it up separately from any encryption key.

### Option B · Hosted dashboard

Use the [Blasto stack installer](https://github.com/blastoinc/stack-installer) to deploy the minified Worker bundle. The steps below are for Blasto developers who deploy Core from source.

1. Install Node.js and npm. Sign in to the Cloudflare account that will own the Worker and Durable Object. From the Core checkout run

   ```sh
   cd cloudflare
   npm ci
   npx wrangler login
   npx wrangler whoami
   npm run check
   npm run dev
   ```

2. Visit the development URL printed by Wrangler. Development state stays local. Stop the server with Ctrl+C. Inspect `wrangler.jsonc`. Keep the existing Worker name on upgrades. The `CORE_STATE` binding points to `ForemanState` and the v1 migration creates SQLite storage. Keep deployed migration tags and the namespace intact.
3. Protect first setup. Use the Cloudflare dashboard to create the Worker with the configured name and add a random secret named `CORE_API_TOKEN` before deploying this code, or restrict access to all routes until setup finishes. For an existing Worker, run `npx wrangler secret put CORE_API_TOKEN` and paste the secret at the prompt. Keep it in a password manager. For Control Plane release checks against private `blastoinc/core`, also run `npx wrangler secret put CORE_RELEASES_TOKEN` with a read-only token that has Contents access to that repository.
4. Run `npm run deploy`. In the Worker domain settings add your custom domain. Use HTTPS and protect any remaining workers.dev route as well. Set `BLASTO_PUBLIC_URL` to the public origin if needed. Confirm that the dashboard loads and prompts for protected setup. If it offers unrestricted owner creation, restrict access immediately and check the secret.
5. Use the same deployment for subsequent updates. The default routing selects one Durable Object named `default`. Creating another domain on the same Worker does not isolate its data.

## 2. Claim the workspace and choose storage

Before first setup, provision the same `BLASTO_INVITE_SERVICE_SECRET` on Admin and Core. Set it in the Python process environment or use `wrangler secret put BLASTO_INVITE_SERVICE_SECRET` in each Worker deployment. Keep it server-side. If setup returns `503 INVITE_SERVICE_UNAVAILABLE`, check both secrets and Admin availability. For `429 RATE_LIMITED`, wait before retrying. Leave `BLASTO_INVITE_CODES` unset outside offline tests and CI. It bypasses redemption and logs a warning on first use.

Optional bot protection: set both `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` to require Cloudflare Turnstile on browser sign-in, recovery, Core `/authorize` and the SSO broker email form. Leave both unset to keep those forms unchanged. If only one key is set, or `TURNSTILE_REQUIRED=true` with missing keys, Core fails closed. Store the secret with the process environment or `wrangler secret put TURNSTILE_SECRET_KEY`. Login, recovery and authorization password attempts are rate limited even when Turnstile is off.

Create the owner with an invite code, a unique password and a recovery email. Need an invite? [Join the waitlist](https://blasto.dev/#waitlist). Enter the setup secret if prompted. You can also use an email as the username. Existing owners without a recovery address can add one when changing their password at `/security`. Configure GitHub sign-in or Cloudflare Access there if desired. For Access, supply the team domain, application audience and allowed email. Keep a working password while testing in a separate browser.

**Tenant boundary** - Each deployment has one owner. Projects organize repositories and queues within that trust boundary. Use separate Workers, Durable Object namespaces, credentials and storage for independent tenants, or separate Python processes with distinct private state directories. A programmatic owner token has administrative access. Issue individual machine tokens and revoke unused ones.

Open **Setup Walkthrough**. Refresh to check the current backend and worker heartbeat. Checkboxes record your own progress independently of detected status. Dismiss the panel and reopen it in Settings. The storage check shows the selected database, or the built-in backend when none is selected. It does not test backup integrity.

### Choose a database

Setup offers **Hyperdrive with MySQL** (`hyperdrive_mysql`) and **D1** (`d1`). We recommend Hyperdrive with MySQL because it is more reliable than D1. D1 is fine for many deployments. Core keeps queues, leases, settings and accounts in its built-in store and uses the database for conversation checkpoints. A self-hosted Python server also saves fleet snapshots there.

If you used the stack installer, the database is already set up and you can skip these steps. To configure it by hand:

1. For Hyperdrive with MySQL, create an empty MySQL database and a dedicated user. From `cloudflare/` run `npx wrangler hyperdrive create core --connection-string="mysql://USER:PASSWORD@HOST:3306/core" --caching-disabled`. Uncomment `hyperdrive` in `wrangler.jsonc` and add the returned ID.
2. For D1, run `npx wrangler d1 create core`. Uncomment `d1_databases` and add the returned ID.
3. Set `BLASTO_DATABASE` to your choice under `vars` and run `npm run deploy`. Core creates its tables and selects the database on the first request. You can also deploy the binding alone, choose the database in **Setup Walkthrough**, then select **Test** and **Save storage**.
4. For a Python server, set `MYSQL_URL` or the D1 REST settings instead of a binding. See [Self-hosting](self-hosting.md#database).

To switch later, test and save the new database in the dashboard. Keep the previous database available because earlier checkpoints stay there.

### Optional data services

The default backend needs no external database or bucket. `local` object storage is the default for localhost and self-hosted Core. Python keeps files in `<state_dir>/objects/` and you can set `directory` in the storage config. Upload and download with authenticated `PUT` and `GET /api/files/<key>`.

1. For relational reporting on live jobs, build a separate adapter. The standard databases above do not hold job records.
2. For large artifacts, create a private R2 bucket with `npx wrangler r2 bucket create blasto-artifacts` and map it under `r2_buckets`. Alternatively provision an S3 bucket, Azure Blob container or GCS bucket and give the adapter credentials scoped to its tenant prefix. Keep keys in server secrets. Store object references with the job and authorize downloads. An internal HTTP S3-compatible endpoint such as MinIO needs `"allow_http_endpoint": "true"`.
3. To spread objects across machines, start one or more `blasto-node file-server` processes with `file_server` tokens, then set `objects` to `node`. Replication defaults to 2 copies when at least two servers are healthy.
4. Test a write, read, restore and delete in staging. Verify cross-tenant denial and retention rules before copying live data. Keep leases in Core so only one coordinator assigns work.

## 3. Deliver email

For real signup mail, complete this section before creating the owner. Otherwise request a fresh verification code after configuration. Self-hosted and on-premise deployments can use Gmail, Microsoft 365, Apple iCloud SMTP, or custom SMTP. Cloudflare Email Sending remains available.

1. Open **Settings → Email delivery**, choose a provider, enter the sender details, and save. Core stores provider credentials encrypted and never returns them in API responses.
2. Cloudflare Email Sending: in the account managing your sender domain run `npx wrangler email sending enable blasto.dev` from the Cloudflare directory. Use your own zone if different. Complete the requested DNS records and wait for verification. For the hosted Worker, uncomment `"send_email": [{ "name": "EMAIL" }],` in `wrangler.jsonc`. Set Worker variables `EMAIL_FROM`, `EMAIL_FROM_NAME` and `EMAIL_REPLY_TO` to a sender on the verified domain, a display name and a monitored reply address. Run `npm run deploy`. The binding needs no REST token. For Python, create a token authorized for Email Sending on that account. Inject these values into the server process and restart it. For a local Bash session use

   ```sh
   export CLOUDFLARE_ACCOUNT_ID="your-account-id"
   read -rs -p "Email API token " CLOUDFLARE_EMAIL_API_TOKEN
   export CLOUDFLARE_EMAIL_API_TOKEN
   export EMAIL_FROM="hello@blasto.dev"
   export EMAIL_FROM_NAME="Blasto Core"
   export EMAIL_REPLY_TO="support@blasto.dev"
   ```

   Python sends a bearer-authenticated POST to `https://api.cloudflare.com/client/v4/accounts/{account_id}/email/sending/send`. Keep credentials out of Git, mobile builds and task prompts.
3. Gmail: save a Gmail API access token, or an app password with SMTP to `smtp.gmail.com:587`. Microsoft 365: save a Graph token, or SMTP credentials for `smtp.office365.com:587`. Apple iCloud: use the mailbox and an app-specific password with STARTTLS SMTP at `smtp.mail.me.com:587`. Custom SMTP: supply host, port, username and password. The server must offer STARTTLS, which most do on port 587, and its certificate must come from a public authority. You can also set `EMAIL_PROVIDER` and the matching environment variables on the server.
4. In Settings check the delivery mode and send a test to your mailbox. A successful provider call means accepted for delivery. Confirm receipt separately. Without configuration the last 100 messages stay in process memory in `blasto_node.email_service.outbox` or the Worker module's exported `outbox`. Inspect them in a debugger or test. They include private codes, disappear on restart or eviction and are never listed by the HTTP API.
5. On the sign-in page choose **Forgot password?** to open **Reset password**. Request a reset code, then enter it with a new password and sign in again. Choose **Verify email** only when you need to confirm an address. Resetting a password with the emailed code does not require a separate verification step. If the account has no recovery email yet, or email sending is not configured, the page says so. Codes expire after 30 minutes and work once. Wait a minute before requesting another. Reset invalidates browser cookies. Rotate independent API tokens and revoke external identity sessions separately if compromised. MFA stays optional unless an owner requires it.
6. In Settings choose which invitations, requests for input, activity and worker alerts to receive. Password and security alerts always remain enabled. Successful fleet completion reports generate input or activity notices. Other services can POST JSON to `/api/email/event` with an `event` of `worksheet`, `milestone`, `rollout`, `2fa_enabled`, `2fa_disabled`, `project_invite` or `space_invite`. Invites accept an optional recipient `to`. The calling service manages membership and permissions. This endpoint only sends mail.

## 4. Connect an execution machine

For guided graphical setup, open **Settings → Machines → Add machine** in Blasto Vibe, download Blasto Node and sign in to your own Core address in your browser. Select **Run jobs on this computer**. The app brings its own worker, so the computer only needs Git and a provider signed in with `codex login` or `claude auth login`. Then continue with step 3. On a computer without a desktop, follow all the steps.

1. On the machine install the Blasto Node CLI as above, sign in to a provider with `codex login` or `claude auth login`, and open the target repository. Verify the machine has access to the repository.

   On a Mac, `claude auth login` saves the login in the Keychain. The worker reads it there for chats from Blasto Bots and passes only the short-lived access token to the owner's own Claude jobs. When that token has expired, the worker first sends one very short request with Claude Code, which renews the login. If the worker cannot open the Keychain, or runs with `CLAUDE_CONFIG_DIR` set, run `claude setup-token`, set the token it prints as `CLAUDE_CODE_OAUTH_TOKEN` in the environment that starts the worker, and restart the worker. That token lasts one year and takes priority over the Keychain.

   Codex keeps its ChatGPT login in `~/.codex/auth.json`, or in the system's credential store when `cli_auth_credentials_store` in `~/.codex/config.toml` is `keyring` or `auto`. Chats from Blasto Bots work with both. For the credential store, the worker asks Codex for the current access token and passes only that to the owner's own Codex jobs. If a job still says that the provider isn't signed in, run `codex login status` as the user that runs the worker, then `codex login` if needed.
2. Create a token with `POST /api/nodes/tokens` and copy the returned `join_command`. Run it on that machine only. It uses a node token and the control plane URL. The execute flag permits actual agent work, so use a trusted checkout and inspect queued tasks first.
3. Refresh the walkthrough in Core. A recent heartbeat from a non-revoked node completes the worker step. Submit a small research task such as “Describe the test commands” in Blasto Vibe's **Coding** area, answer any prompts in Needs Your Input and inspect the result in Ready for Review.

## 5. Link services and pair mobile clients

1. In each trusted service backend configure the workspace's Core HTTPS origin. Generate a programmatic token at `/security` and store it server-side. Only give it to services trusted to administer the workspace. For narrower access put a restricted server-side adapter in front of Core.
2. With the bearer token, GET `/api/capabilities`. Check `api_version` and the `guided_setup`, `cloudflare_email`, `multi_provider_email`, `password_reset` and `email_verification` flags. Older deployments may lack discovery. Keep existing sign-in and task flows available when a feature is missing.
3. Have each backend verify its workspace with GET `/api/state?project=default`. After a successful link, POST `{"client":"bots"}` or `{"client":"vibe"}` to `/api/setup/walkthrough/progress`. Both acknowledgments complete the services step.
4. Configure the Flutter builds of `bots-mobile` and `vibe-mobile` with their respective service URLs. Sign in through that service, select the matching workspace and verify that a known task is visible. After a successful pairing, the backend posts the same acknowledgment with `bots-mobile` or `vibe-mobile`. Never embed a Core admin or node token in Flutter.
5. GET `/api/setup/walkthrough` to inspect the saved clients. These optional checks record authenticated acknowledgments, not ongoing connectivity. Clients without the adapter continue to work and leave these steps optional.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Sign-in loops or 403 | Match scheme, hostname and port to the public origin. Preserve cookies and Origin through the proxy. |
| Empty workspace after deploy | Check account, Worker name, environment and Durable Object namespace before making changes. |
| Email stays pending | Check Settings for outbox mode, verify DNS and sender, confirm the token account, then send a fresh test. Check spam and delivery logs. |
| Reset returns success without mail | The response is deliberately generic. Check the owner address, delivery mode and cooldown. Use the newest code. |
| Worker stays pending | Check machine logs, URL, token revocation and heartbeat age. Verify provider login under the same OS user. |
| Mobile or service stays optional | Verify the workspace and authenticated acknowledgment from the backend. A dashboard checkbox only records manual progress. |
