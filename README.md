# Blasto Core

To install Blasto, use the [Blasto stack installer](https://github.com/blastoinc/stack-installer). It handles the technical setup, and you need at most your domain name. To run or automate Core yourself, see [Self-hosting](docs/self-hosting.md) (e.g. `./install.sh --local`, which defaults to local HTTPS subdomains such as https://core.localhost).

[Blasto Core connectors and OAuth setup](docs/CONNECTORS.md) · [Data migrations](docs/data-migrations.md)

**Overall system configuration for Blasto, plus the job engine and worker fleet that run coding agents across your repositories.**

Use the Core dashboard to configure sign-in, users and access, connections and secrets, storage, email, licensing, updates, schedules and guardrails. **Machines** lists the computers that run jobs for Blasto Vibe and Blasto Bots. Coding work is in the **Coding** area of Blasto Vibe and projects are in its **Settings**. Core still runs the jobs and keeps every API, the worker protocol and the CLI.

**[Start here · Setup walkthrough, architecture, email and mobile pairing](docs/SETUP.md)**

**[Website & Live Demo](https://core.blasto.dev)** · **[Watch 38s Demo Video (MP4)](https://core.blasto.dev/blasto-core-demo.mp4)**

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/blastoinc/core/tree/main/cloudflare)

## Give a teammate access to nodes

In **Team & Permissions**, edit the person and choose **Node permissions**. **All nodes** includes future registrations and is the default for existing users. **Selected nodes** uses an explicit list of machine IDs. Include a model server as well as a worker if the job requires both. **No nodes** hides the list and prevents new worker assignments. Waiting jobs can run later if access is restored. Existing leases can finish. Browser placement and actions check the user's current permissions.

Project roles, pairing ownership and worker capabilities still apply. Managing machines requires `fleet:manage`, which owners and admins have. Open **Machines** in the Core dashboard (`/#machines`). Blasto Vibe and Blasto Bots link to it. In Vibe, map each account to its individual Core token in `VIBE_CORE_USER_TOKENS` for coding work. A member using the same Core does not need a second pairing.

[Share a specific connection action](docs/CONNECTORS.md#share-one-action) independently of machine access.

## Why Blasto Core?

Modern coding agents like Codex CLI and Claude Code are strong enough to ship real features, fixes, and refactors on their own - but running them one interactive chat window at a time doesn't scale. You end up babysitting terminal tabs, manually juggling git worktrees, hitting rate limits unevenly across subscriptions, and losing track of which agent is blocked or ready for review.

**Blasto Core is not another chat app.** It is the system configuration, queue, coordinator, and fleet control plane built for asynchronous, unattended coding:

- **Queue real work instead of babysitting chats.** Drop in a rough Markdown spec, a JSON task list, or a read-only research prompt. Blasto Core breaks work into concrete tasks (including cross-repo dependencies), runs each job in an isolated git worktree, streams live thinking, tool calls, and diffs, and pauses in **Needs Your Input** only when a human decision is genuinely needed.
- **Maximize the AI subscriptions you already pay for.** Route jobs across Codex CLI (ChatGPT), Claude Code CLI, Gemini CLI, local Ollama, or OpenRouter with quota pacing, paid-fallback guardrails (`allow_paid_fallback: false` by default), and live quota-remaining + reset countdown tracking.
- **One control plane for all your projects and machines.** Switch between isolated single- or multi-repo projects in Blasto Vibe while sharing a single fleet of outbound-only worker machines (laptops, dev VMs, or Cloudflare Containers) with revocable per-node tokens and atomic task leases.
- **Works with or without Cloudflare.** Run 100% standalone on a single machine using Python 3.11+, or deploy the optional Cloudflare Workers + Durable Object Control Plane in 60 seconds.
- **Safe, reviewable output.** Every coding job produces a clean patch or pull request for you to review - nothing merges automatically unless you explicitly opt in.

## Demo

[![Watch the 38-second Blasto Core demo](docs/demo-poster.jpg)](https://core.blasto.dev/blasto-core-demo.mp4)

Try the live demo at [core.blasto.dev](https://core.blasto.dev).

## Screenshots

*Settings in Dark mode, with example data. Taken before the project and coding screens moved to Blasto Vibe.*

![Settings in Dark mode](docs/screenshots/settings-dark.png)

## 60-Second Setup

1. Install Blasto with the [Blasto stack installer](https://github.com/blastoinc/stack-installer). If you deploy by hand, protect first setup with a strong `CORE_API_TOKEN` Worker secret or restrict access until you create the owner at the deployment URL.
2. In Blasto Vibe, open **Settings → Machines → Add machine** and download Blasto Node for your Mac or Linux computer. In the app, sign in to the Core address that Vibe shows and select **Run jobs on this computer**. The app brings its own worker. The computer also needs Git and a signed-in agent CLI (`codex login` or `claude auth login`).

   On a computer without a desktop, install Python 3.11+, Git, the Blasto Core CLI from the compiled Blasto packages and a signed-in agent CLI. Create a token with `POST /api/nodes/tokens`. Run the returned `join_command` **inside the repository you want to change**. It looks like this:

   ```sh
   blasto-node worker --control-plane https://blasto.example.org --token <node-token> --execute
   ```

3. In **Coding**, paste Markdown, an HTTPS spec URL or a JSON task array, and queue it. Resume the queue there if it is paused. Answer questions in **Needs Your Input** and [review finished work](#review-finished-work) in **Ready for Review**.

### Review finished work

In Blasto Vibe's **Coding** area, open **Ready for Review** to see the current project's patches, memos and plans. The sidebar count shows how many still need review. Choose a row to inspect its output, or use **J** and **K** to move through the list. Press **X** to toggle the current checkbox.

- **Approve** moves work from **Ready** to **Cleared**. Use **Reopen** to send it back. Approval records a dashboard decision only. It leaves patches, pull requests, worker scheduling and coordinator checks unchanged.
- **Move** files work in one existing or new folder. Choose **Unfiled** to remove the folder. **Labels** lets you add or remove multiple categories independently of machine labels.
- **Trash** hides work from the job list and the active review lists. **Restore** returns it to its previous status with its folder, labels and artifacts intact.

Use search and the folder and label filters to narrow the list. Check individual rows or **Select all** to act on the visible results together. After a move or label change, matching items stay checked for the next action. **Approve all** becomes **Approve matches** when filtering. Check the count in the confirmation dialog before approving. Work arriving after the dialog opens stays in Ready.

Use **Undo** in the confirmation message to reverse an approval, reopen, trash or restore action for the entire batch. If someone has since edited any of those items, Undo leaves the batch unchanged.

Review decisions are shared within a project on the same control plane. A standalone control plane and a hosted control plane keep independent decisions. A replacement result starts fresh.

For automation, read each result's `review.version` from `GET /api/state?project=store` and send the selected IDs and versions together to `POST /api/review?project=store`. For example, to add a label, replace the version below with the one you read.

```json
{"action":"add_label","items":[{"task_id":"checkout","version":"<version>"}],"value":"release"}
```

Use `approve`, `reopen`, `trash` or `restore` without a `value`. Use `move`, `add_label` or `remove_label` with a name of up to 48 characters. An empty folder name moves work to Unfiled. The response includes `items` with fresh versions for the next action. If an item changed or is ineligible, the server returns HTTP 409 and rejects the entire batch. Refresh the list before retrying.

### Machines outside your network

Each execution worker makes outbound HTTPS requests to the control plane. No inbound port, VPN or public worker address is required. Mint a separate token for each machine. The console lets you copy it once and the server retains a digest bound to the first registered node ID and role. Protect shell history and process listings. Use `--node-id build-2` for a unique name, `--labels linux,gpu` to advertise capabilities, and `--poll-interval 5` to set idle polling. Omit `--execute` to register without taking work. **Revoke** rejects further requests and releases leases. An offline process may continue local work, but its old lease cannot submit a result.

Claims are atomic within a project. Heartbeats renew specific leases. Expired jobs return to the queue on the next claim, heartbeat or state read. The default TTL is 120 seconds (Worker variable `LEASE_TTL`, local `server(..., lease_ttl=120)`). Retries can repeat external side effects. Completed artifacts and human replies survive reassignment. Use separate IDs for fleet and legacy sync jobs.

For the local dashboard set `BLASTO_PUBLIC_URL` (the external HTTPS origin) and use a trusted TLS reverse proxy in front of loopback. The local fleet file is owner-only (0600). Keep the state directory and backups private. Trust the administrator, agents and tasks with access to your checkout and network. Prompts, provider output, patches and reports travel to the control plane.

### Worker auto-updates

In Core, use **System → Worker Auto-Updates** to set the policy. The default is manual, one machine at a time. Supply versions with an authenticated `PUT /api/updates/policy`, for example `{"manifest":{"stable":{"core_agent":"1.2.0","codex_cli":"2.0.0"}}}`. Preview a rollout with `POST /api/updates/rollout` and `{"scope":"all","dry_run":true}`. In auto mode, heartbeats and `GET /api/updates/status` start eligible updates during the configured UTC window. Pinned targets require a manual rollout.

To participate, run the worker with `--update-adapter /absolute/path/to/executable`. Supply a trusted local installer that supports two commands.

- `inventory` prints JSON such as `{"installed_versions":{"core_agent":"1.1.0","codex_cli":"1.9.0"},"worker_classes":["regular","ai"],"healthy":true}`. Use `ai:<name>` for custom AI runtime adapters.
- `apply` reads a JSON directive on stdin after running jobs finish. Handle both `update` and `rollback`, validate components and release metadata locally, and apply components in order. A null rollback target means the component was previously absent. Make retries with the same directive ID safe. Exit zero on success and nonzero on failure. The worker reports the result and checks the installation through subsequent inventory calls.

#### Staged rollouts and the circuit breaker

All settings below are optional fields of `PUT /api/updates/policy` and take effect without a redeploy. They are also under **Staged rollout and circuit breaker** in the dashboard. A policy that omits them starts updates as before, except that the circuit breaker is on by default.

Set `staged_rollout` to true to pace automatic updates in waves. Core hashes each worker ID into a fixed bucket, so a worker always lands in the same wave. If no worker falls into the first wave, the one with the lowest bucket becomes the canary. Offline workers wait until they return. A changed manifest restarts the waves for that channel.

| Field | Default | Purpose |
| --- | --- | --- |
| `rollout_waves` | `[1, 10, 25, 50, 100]` | Cumulative percentage of workers in each wave |
| `wave_interval_seconds` | `3600` | Time between waves. Waves advance only inside the maintenance window |
| `start_jitter_seconds` | `300` | Spreads starts within a wave by a fixed offset per worker |
| `rollout_ring` | `null` | Pins a worker to a wave, for example `{"worker_id":"build-1","rollout_ring":1}` |
| `max_update_starts`, `update_start_window_seconds` | `null`, `600` | Caps update starts per window, in addition to `max_concurrent_updates` |
| `check_in_interval_seconds`, `check_in_jitter_seconds` | `null`, `5` | Asks idle workers to check in at this interval plus a random spread |
| `circuit_breaker` | `true` | Halts updates when a threshold below is reached |
| `breaker_min_samples` | `5` | Results needed before a rate counts. Core keeps the latest 100 |
| `breaker_failure_percent`, `breaker_health_percent`, `breaker_rollback_percent` | `25` each | Failed installations, failed health checks and rollbacks |
| `breaker_server_error_percent`, `breaker_server_load_percent` | `10`, `90` | Thresholds for reported server signals |
| `breaker_check_in_seconds` | `null` | Slows idle check-ins while the breaker is open |

- `POST /api/updates/pause` stops new updates at once. Updates that no worker has received are recalled. Updates already delivered finish, and rollbacks still run.
- `POST /api/updates/resume` ends a pause, closes the breaker and clears its results. The breaker never closes on its own.
- `POST /api/updates/override` with `{"wave":3}` moves the rollout to that wave. `POST /api/updates/rollout` skips waves but respects a pause, the breaker and both caps. Setting `circuit_breaker` to false overrides an open breaker.
- `POST /api/updates/signals` with `server_error_percent` or `server_load_percent` lets your monitor open the breaker. Core does not measure these itself.
- `GET /api/updates/status` reports the state, wave, results and breaker reason under `rollout` and `breaker`.

Workers honor the check-in interval only while idle and never wait longer than a third of the lease TTL, 40 seconds by default. A longer interval also delays job pickup. Older workers ignore it.

### Model Server Nodes

Run a reporting agent alongside an existing backend. Create its separate node token with `POST /api/nodes/tokens` and `{"role":"model_server"}`. It then appears under **Machines** in Core. With `BLASTO_NODE_TOKEN` already set, an example is

```sh
blasto-node model-server --control-plane https://core.example.org \
  --node-id gpu-1 --backend ollama --endpoint-url https://gpu.example.org \
  --probe-url http://127.0.0.1:11434 --max-concurrency 2 --labels gpu
```

The agent probes Ollama at `/api/tags` and `vllm`, `llamacpp` or `openai_compatible` at `/v1/models`. Omit `--probe-url` to probe the advertised endpoint. Failed probes clear the model list until recovery. The `model_server` role never claims work. Existing nodes default to `worker`.

### File Server Nodes

The `file_server` role is off by default. Mint a token with
`POST /api/nodes/tokens` and `"role": "file_server"`, then run:

```sh
blasto-node file-server --control-plane https://core.example.org \
  --node-id files-1 --directory /var/lib/blasto/files --port 9001
```

The process registers with `/api/nodes/register`, heartbeats, and serves
objects on `/objects`. Core authenticates with the node token or a short-lived
signed link. File servers never claim jobs. Set storage `objects` to `node`
after at least one file server is online.

For a trusted endpoint without a reporting agent, choose **External URL** and enter its models. Workers must be able to reach the advertised URL. Use a private network or HTTPS and keep credentials out of URLs. The control plane treats external entries as available until a request fails or you revoke the entry.

Choose **Model Server Nodes** in Core Settings and select an advertised model. Workers reserve a slot on the online server with the lowest active-to-maximum request ratio for that model. The worker sends the prompt and worktree snapshot directly to the server's `/v1/chat/completions`. A failed request puts that server on a 30-second cooldown and the worker tries the next eligible server. Blasto Core counts in-flight reservations even when discovery provides no `active_requests` field. Abandoned reservations expire after at least three minutes, allowing the inference timeout plus a minute for cleanup.

### Cloudflare Workers AI and task selection

In **Settings → Cloudflare Workers AI**, enter your account ID and API token, then connect. Alternatively set `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` as deployment secrets. The dashboard stores credentials on the control plane and shows a masked status. Disconnect removes the saved credentials. Deployment secrets remain available until you remove them.

Add the **Cloudflare Workers AI** preset, choose a suggested model or type a custom ID, enable **Allow paid fallback** and save. Workers AI hosts inference, so you need no model machine. An execution worker still handles the checkout, patch or report. With control-plane credentials it sends chat requests to Blasto Core, which calls Cloudflare's account-scoped `/ai/v1/chat/completions` endpoint. Standalone runs can use the same two environment variables locally.

For new work in Blasto Vibe, keep automatic routing or choose a configured provider and optionally override the model for that submission. This also works with OpenRouter and frontier CLIs. For example, send the following to `POST /api/tasks/submit` after saving the Workers AI preset.

```json
{"kind":"research","spec":"Document the test setup","provider":"workers_ai","model":"@cf/meta/llama-3.3-70b-instruct-fp8-fast"}
```

Core rejects a prompt that leaves the selected model no room to reply with HTTP 413 and code `CONTEXT_LIMIT_EXCEEDED`, including the estimated tokens and the limit. Set `options.context_window` on a provider to state its actual window, for example `{"model":"qwen3","options":{"context_window":131072}}`. Update workers first, because older versions reject this option.

For chat requests that go through Core, including Help, Core shortens the copy it sends to the provider: it minifies JSON, trims blank space and replaces repeated names, paths and links with short aliases when that saves tokens. The stored prompt stays unchanged, and aliases in a reply are expanded. Coding CLIs and direct worker calls are not affected.

### Global settings and local overrides

**Settings** saves a versioned configuration through `GET /api/config` and `PUT /api/config`. Use the settings controls for provider models, fallback, parallel jobs and coordinator settings. The API still accepts Codex `options.reasoning_effort`, Claude `options.effort`, routes and stream limits. Workers detect new versions on heartbeat, finish current leases, then rebuild their providers and router. Concurrency limits apply on each machine. Objects merge recursively and local lists and scalars replace global values. For example, pass `--local-config machine.json` with:

```json
{
  "max_jobs": 2,
  "providers": {
    "codex": {"max_concurrency": 2, "included_only": true, "command": ["codex"]}
  }
}
```

Keep CLI paths and proxy settings local. Use Connections & Secrets for shared credentials. Global config rejects credential fields. Optional local `provider_metrics` maps provider names to `quota_remaining_pct` and `quota_reset_at` readings. These are operator-supplied snapshots, refreshed on configuration reload.

### Voice AI models

**Settings → Voice AI Models** sets the voice models and conversation defaults that downstream apps read from `GET /api/voice-models`. OpenAI Realtime, Gemini Live and Grok Voice are built in. The response lists every model with its provider, model, family and speed, and `resolved` holds the one to use. Blasto stores these settings but does not carry audio.

`PUT /api/voice-models` changes the keys you send and keeps the others. `models` replaces the whole list. An entry with a built-in ID needs only the fields it changes.

```json
{
  "default_model": "grok-voice",
  "conversation_mode": {"enabled": true},
  "models": [{"id": "grok-voice", "voice": "Eve"}, {"id": "custom", "provider": "openai", "model": "<model>"}]
}
```

The settings are saved as `voice_models` in the global configuration. Provider names that match a configured provider also let [automatic routing](#automatic-model-and-family-selection) send `voice` tasks there. Workers run tasks through the provider's normal API, so a realtime-only model may not work for tasks.

### Multi-repo projects

Create and edit projects in Blasto Vibe's **Coding** area or through the API. Enter a stable ID, a display name and comma-separated GitHub repositories, primary first. Each project has its own submissions, jobs, artifacts, questions and answers. The fleet, pause switch, provider settings and usage are shared. Each credential has a project scope. [Project roles](#users-roles-and-2fa) decide who can see and change each project. Agents on a shared machine are not isolated from each other.

`GET /api/projects` returns the projects and active ID. Create with `POST /api/projects` and update with `PUT /api/projects/<id>`. An example creation body follows.

```json
{"id":"store","name":"Store","repos":["team/api","team/web"],"primary_repo":"team/api","max_active_tasks":3}
```

`max_active_tasks` caps how many of the project's fleet tasks run at once across all machines. Set it when creating or editing the project in Blasto Vibe, or with `PUT /api/projects/<id>`. Omit it, leave it blank or send `null` for no cap. Tasks over the cap stay queued while other projects keep claiming work. Tasks waiting for an answer or review do not count. Lowering the cap lets running tasks finish. Machine and provider limits still apply. The cap covers submitted fleet tasks, not local `run`/`watch` queues, which use `max_jobs`.

Use `?project=store` on state, events, submissions, job details and answers, or include `project` in a submission or answer. Without a selection, existing jobs and the standalone dashboard use `default`. Connect a worker in each checkout. Submit this array to queue a change across repositories.

```json
[
  {"id":"service","prompt":"Expose the delivery date"},
  {"id":"checkout","repo":"team/web","depends_on":["service"],"prompt":"Show the delivery date"}
]
```

The service task targets the primary repository. Bot, research, plan, chat and voice tasks do not, unless they set `repo`, so any worker can run them. A worker outside a GitHub checkout can run tasks for every repository. Checkout waits for service to succeed in this project. Use fleet submissions for automatic checkout selection. Standalone runs use the configured checkout and resolve dependencies in the local state directory. See [Running tasks in order](#running-tasks-in-order) for serial batches and dependency rules.

#### Picking a model

- **Project:** choose a provider and model when creating or editing the project in Blasto Vibe. New work in that project uses it. Over the API, send `provider` and `model` to `POST /api/projects` or `PUT /api/projects/<id>`. Send both as `null` to return to automatic routing.
- **Work:** choose them when submitting in Blasto Vibe, or set `provider` and `model` on a submission or on single tasks in a JSON array.

The most specific choice wins: task, then submission, then project, then the usual routing. A model belongs to a provider. A model alone uses the inherited provider. Without one, it is accepted only if exactly one configured provider offers that model and may run it under the paid rules. Otherwise the request fails with HTTP 400. For example, `{"id":"hard","model":"opus","prompt":"..."}` in a project set to `claude` runs Opus. A provider alone uses the model configured for it in Settings.

A picked provider replaces routes, `planner_provider` and `default_fallback`. If that provider sets its own `fallback_order` list, those providers may still take over, each with its own configured model. Paid rules still apply: picking an OpenRouter model that does not end in `:free` needs `allow_paid_fallback`, otherwise the job stays queued. A `command` provider needs `{model}` in its template for the model to have an effect.

The choice is stored when work is queued, so changing the project model does not affect queued jobs. Jobs report what actually ran as `result_provider` and `result_model`. Upgrade workers together with the control plane, because older workers ignore the picked model.

Cloudflare uses one shared Durable Object named `default`. Existing default data stays in place. Legacy sync heartbeats repopulate other projects. Before upgrading, export any queues, credentials or pending replies in older non-default Durable Objects. They are not migrated automatically.

### Browser sign-in

On upgrades, Core and Blasto Node read the new environment variables first. Existing
`FOREMAN_*` and `AGENT_FOREMAN_*` settings still work. Keep the same encryption key
when moving from `FOREMAN_SECRET_KEY` to `CORE_SECRET_KEY`. For worker registration
and watch sync, `BLASTO_NODE_TOKEN` replaces `FOREMAN_NODE_TOKEN` and `AGENT_FOREMAN_TOKEN`.
Use `CORE_PROVIDERS` to select the providers a worker advertises.

Open `/` on either dashboard and create the single owner with a username, password and invite code. **Without CORE_API_TOKEN the first visitor with a valid invite can claim the deployment.** If set, enter the existing token during setup. Setup locks permanently. Use HTTPS (or localhost for development) for the Secure session cookie. It lasts one day, or seven days after you open another Blasto app. On Python behind a proxy, set `BLASTO_PUBLIC_URL` to the external HTTPS origin.

Need an invite? [Join the waitlist](https://blasto.dev/#waitlist). Existing users can sign in and change passwords without a code.

Set `BLASTO_INVITE_SERVICE_SECRET` to the same private value on Admin and Core. Use the Python environment or a Worker secret. Missing or rejected credentials block new signup with HTTP 503. Never expose this value to clients.

Both runtimes accept `invite_code` or `inviteCode` on first setup. Core sends the trimmed uppercase code, username, email and product `core` to `POST /api/v1/invites/redeem` before saving the owner. Each successful redemption consumes one use. Set `ADMIN_API_URL` or `BLASTO_ADMIN_URL` to a trusted Admin origin (default `https://admin.blasto.dev`). For offline tests only, set `BLASTO_INVITE_CODES` to a comma-separated list of reusable codes. This replaces Admin validation and bypasses usage limits, expiration and revocation.

The waitlist belongs to Blasto Admin. Core has no waitlist routes, page or emails. The setup page links to [blasto.dev](https://blasto.dev/#waitlist), which sends requests to Admin.

During setup or in **Settings → Auth & Security**, optionally enter a GitHub OAuth client ID, secret and one allowed username. Paste the displayed `<origin>/auth/github/callback` into GitHub. Repository credentials are separate. Legacy GitHub sign-in settings are ignored. For Cloudflare Access, enter the team hostname (e.g. `team.cloudflareaccess.com`), application AUD and one allowed email. A valid Access assertion signs you in automatically, even after clearing the dashboard cookie.

Change credentials with the current password to invalidate existing sessions. Generate, rotate or revoke a bearer token here for CLI clients and Blasto Bots. Copy it immediately. Only its hash is retained. The environment bearer and individual worker tokens remain independent. Administrative API requests require authentication even before setup.

### Users, roles and 2FA

**Settings → Team & Permissions** manages users. Only the owner created at setup signs in to the dashboard. Other users call the API with their own token, which is shown once when you create it.

| Scope | Roles |
| --- | --- |
| Core | `owner`, `admin` (everything except the 2FA policy and changing owners), `member` (tasks and their own connections), `viewer` (read tasks) |
| Vibe | `admin`, `developer`, `viewer`, `none` |
| Project | `owner`, `maintainer` (approve and merge), `contributor` (submit), `viewer` |

Core owners and admins have full access to every project. Members and viewers see only the projects where they have a role. New members and admins start as a `developer` in Vibe unless you choose another role. Viewers start with `none`. Users can also have a password and a role in each app (`apps`), which Core checks when they sign in to that app. See [single sign-on](docs/SSO_BROKER.md#core-as-the-identity-provider-for-your-apps). The sign-in owner and the last active owner cannot be demoted, deactivated or deleted.

- `GET/POST /api/users` and `GET/PUT/PATCH/DELETE /api/users/<id>` manage users. `POST /api/users/<id>/token` creates or replaces a user's token, or revokes it with `{"revoke": true}`.
- `GET /api/rbac/roles` lists roles and permissions. `POST /api/rbac/check` with `permission`, and optionally `project` and `user_id`, answers whether a user is allowed. Add `app` to check a role in one app.
- `POST /api/users/<id>/password` sets a user's password, or your own with `current_password`.

```json
{"username": "sam", "email": "sam@example.com", "core_role": "member", "vibe_role": "developer", "projects": {"store": "contributor"}}
```

**Two-factor authentication** supports authenticator apps (`totp`), security keys (`security_key`) and passkeys (`passkey`). Users can add several methods. The policy at `GET/PUT /api/mfa/policy` is `optional` by default and then never blocks a request, even for users who have added a method.

```json
{"mode": "required_for_roles", "required_roles": ["owner", "admin"], "allowed_methods": ["totp", "security_key", "passkey"], "required_methods": []}
```

Modes are `optional`, `required` and `required_for_roles`. If `required_methods` is set, a user needs any one of those methods. A blocked request returns 403 with an `mfa` object that says whether to enroll or verify.

- `POST /api/users/<id>/mfa/challenge` with `{"purpose": "enroll", "type": "totp"}` starts setup. Finish with `POST /api/users/<id>/mfa` and `challenge_id` plus `code` or `credential`.
- `POST /api/users/<id>/mfa/verify` accepts a `code`, or a `credential` for a `{"purpose": "verify"}` challenge. It returns an `mfa_token` valid for 12 hours. Send it as `X-Blasto-MFA`. Core still accepts `X-Foreman-MFA`. Browsers use `blasto_core` and `blasto_core_mfa` cookies. Existing `foreman` and `foreman_mfa` cookies remain valid. Five failures in a row lock the user's 2FA for five minutes.
- `GET /api/users/<id>/mfa` lists methods. `PATCH` and `DELETE /api/users/<id>/mfa/<method_id>` rename and remove them.

Security keys and passkeys need HTTPS or `localhost`, not an IP address, and belong to the hostname where they were added. `CORE_API_TOKEN` and the owner's API token are exempt from 2FA so that automation keeps working and a locked-out owner can recover, for example by setting the policy back to `optional`. Protect them accordingly.

### Connections & Secrets

Open **Settings → Connections & Secrets**. Owners, admins and members each set up their own connections, and nobody else can use them unless an owner [shares an action](docs/CONNECTORS.md#share-one-action). Viewers cannot add connections. Connect services at the top of the page. Under **Saved Keys** at the bottom, **Add Key for Jobs** offers named accounts for GitHub, cloud services, development tools and AI providers. Use **Add Custom Secret** for any other environment variable. Coding jobs receive Saved Keys. A job that names a repository also receives the owner's connected GitHub account when it has no saved GitHub key. They never receive other connected services. Keep labels and project IDs free of sensitive data. Use the official CLIs for subscription sign-in with `codex login`, `claude auth login` or `gemini`.

**Upgrading** - Upgrade the control plane and workers together. Reconnect previous GitHub and OpenRouter credentials here and explicitly choose their scope. The old shared tokens are unused and removed on the first successful vault change. Existing browser sign-in stays linked.

The UI starts with the current project. You can list several project IDs or enter `*` to include every current and future project. Workers select the default account for each provider if it is in scope, otherwise the first eligible account. Custom secrets are selected by variable name. Changing a default or deleting a credential affects future fetches. Already-running agents may still have their original credentials.

**Local storage** - Set `CORE_API_TOKEN` to enable local administration. Blasto Core writes `<state_dir>/secrets.json` atomically with mode `0600`. For authenticated encryption, supply the same high-entropy `CORE_SECRET_KEY` to the dashboard and local queue processes. Generate one with `python3 -c 'import secrets; print(secrets.token_urlsafe(32))'`. Keep it separately from the state directory and back it up securely. With no key, the file is plaintext. If enabling encryption on an existing store, save an edit to rewrite it. Losing the key prevents reading an encrypted store. Cloudflare persists the store in the Durable Object.

**OAuth** - API Key / Token works without a callback. For providers that support OAuth, set `BLASTO_PUBLIC_URL` to the stable HTTPS origin (Cloudflare defaults to the Worker origin), register `/api/connections/oauth/<provider>/callback` there, and set `BLASTO_OAUTH_<PROVIDER>_CLIENT_ID` and `BLASTO_OAUTH_<PROVIDER>_CLIENT_SECRET` using the uppercase provider ID. For GitHub, the fallback is `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` or the app created during setup. The app must allow the connection callback and have the required repository permissions. The automatic sign-in app starts with no repository permissions. Use a separate connection client or PAT if needed. Reconnect when an OAuth access token expires. On Cloudflare the callback page submits a same-origin POST so all GETs remain read-only.

**API** - Authenticate with a bearer token or session of an owner, admin or member. `GET /api/connections/catalog` lists providers, field names, setup hints and OAuth availability. `GET /api/connections` and `GET /api/secrets` expose the same masked entries. For example, send either JSON body to `POST /api/connections`.

```json
{"provider":"github","account_label":"Work","env":{"GITHUB_TOKEN":"<token>"},"projects":["store"],"is_default":true}
```

```json
{"provider":"custom","name":"DB_URL","value":"<value>","account_label":"Staging","projects":["store"]}
```

Use `PATCH /api/connections/<id>` to change a label, scope or individual fields, or send `{"is_default":true}` to choose a default. Omitted values are retained. Use `DELETE` at the same URL to remove the entry. OAuth starts with `POST /api/connections/oauth/<provider>/start` and the label, scope and default fields. Follow the returned URL in the same browser.

**Worker access** - For `Blasto Bots` and other prompt builders, `GET /api/connections/context?project=store` lists in-scope accounts, custom variable names, labels and a value-free `prompt_snippet`. Fleet workers use a node bearer token and `POST /api/nodes/secrets` with `task_id` and `lease_id`. The server derives the project from a live lease owned by that node. It returns only `{"env":{...}}`. Optional `connection_ids` and `secret_ids` select particular in-scope accounts. Local queues, including legacy heartbeat sync, use their own store for the configured project or `default`.

Only run trusted tasks and nodes. Agents can use the credentials in their environment. Blasto Core redacts known values of six or more characters from captured output and events, but encoded or transformed values may still be visible. Keep credentials out of prompts, source files and artifacts.

### Cloudflare Container workers

> Cloudflare Containers are ephemeral and spin down when idle. They work best with API keys or OpenRouter. If you're using subscription logins without an API key (like ChatGPT Codex or Claude CLI) or need persistent local files/caches, connect a persistent Mac or Linux machine instead.

Enable the [optional container binding](cloudflare/container/README.md) once, then save your API provider presets in Settings. Add a container worker with `POST /api/nodes/container` and a name, parallel job count, provider names and labels. It then appears under **Machines** in Core. The template clones the primary public repository. Without a binding, `POST /api/nodes/container` records an offline managed node and returns a setup hint.

### Quota countdown

**AI Usage & Load** in Blasto Vibe's **Coding** area shows remaining quota in green at 40% or more, amber from 15% to below 40%, and red below 15%. Report an ISO timestamp with a timezone in `quota_reset_at` for a live countdown in days and hours, or hours and minutes inside one day. Other text is displayed as supplied. The separate active bar shows occupied concurrency slots.

### Source control across products

In **Connections & Secrets → Saved Keys**, add a GitHub, Bitbucket Cloud or Origin (Cursor/Grok) account. Use `GITHUB_TOKEN`, `BITBUCKET_TOKEN` or `ORIGIN_TOKEN` respectively. Bitbucket needs an access token here. In **Settings → Source control**, search the connected GitHub repositories, pick one, or create a new repository. You can still paste a repository URL or enter `blastoinc/core` when GitHub is not connected. Auto detects GitHub, Bitbucket and Origin URLs, including `origin://blastoinc/core`. A bare repository defaults to GitHub.

Save one repository per product (`core`, `vibe`, `bots`, `blasto`) within each project. Project repository restrictions and connection scopes still apply. The API accepts an optional `account_id` to override the project's default account.

Use the following routes under `/api/vcs/`. Pass `project` and either `repo` with optional `provider`, or a bound `product`. GET takes query parameters and writes take JSON. Lists return the provider's first page as an array of native records.

| Route | Operations |
| --- | --- |
| `providers` | GET supported providers and products |
| `bindings` | GET bindings, POST a product and repository, or DELETE by product |
| `prs` | GET pull requests or POST with `title`, `head`, `base` and optional `body` |
| `prs/{number}` | GET details |
| `prs/{number}/reviews` | GET reviews or POST an `event` of `APPROVE`, `REQUEST_CHANGES` or `COMMENT`. Bitbucket exposes participant decisions. Send review text separately as a comment. |
| `prs/{number}/comments` | GET comments or POST a `body` |
| `prs/{number}/merge-status` | GET a read-only verdict and provider details. A null verdict means unknown. |
| `prs/{number}/merge` | POST explicitly with `method` of `merge`, `squash` or `rebase`. GitHub and Origin accept an optional head `sha`. Bitbucket maps rebase to fast-forward. |
| `actions` | GET runs |
| `actions/trigger` | POST `ref` and `workflow`. Omit workflow for the default Bitbucket pipeline. |
| `actions/{id}/steps` | GET pipeline steps or workflow jobs |
| `actions/{id}/steps/{step}` | GET a Bitbucket step or POST to its `/trigger` subpath to resume it |
| `actions/{id}/cancel` | POST to cancel the entire run |

Set `ORIGIN_API_URL` on the server or Worker to override `https://api.origin.cursor.com/v1`. The adapter appends `/origin/repos/{owner}/{repo}` and assumes GitHub-style Actions routes under that path. Confirm Actions support and allowed merge methods on your Origin deployment. Origin may merge parent PRs in a stack. The dashboard only saves the binding. It has no pull request or pipeline controls.

### GitHub and the dashboard

Connect each GitHub account in **Connections & Secrets** with a personal access token or OAuth. Repository lists, repository creation and pull requests work with accounts under **Saved Keys** and with GitHub connected at the top of the page. A Saved Keys account comes first when both exist. Coding jobs follow the same order when they name a repository. The coding agent can use that credential while the job runs, so save a GitHub key with less access under **Saved Keys** to limit it. Choose the account used to browse repositories, list PRs and confirm merges in Blasto Vibe. The API accepts an optional `account_id` on `GET /api/github/repos`, `POST /api/github/repos`, `GET /api/github/pulls`, `GET /api/github/files` and `POST /api/github/pulls/merge`. `GET /api/github/files` lists the files of a project's repository, private ones included, and with `sha` returns the text of up to 40 of them. `GET /api/github/repos` also accepts optional `q` to filter `full_name`. `POST /api/github/repos` creates a repository with `name` and optional `org`, `description`, `private` and `auto_init`. Without `account_id`, the server chooses the project's eligible default. Selecting a repository targets machines whose GitHub `origin` matches, then machines without a GitHub checkout, which clone it. Workers prefer the leased GitHub credential for private GitHub spec URLs. Review open PRs and confirm a merge against the displayed PR head.

### Automatic pull requests for fleet workers

Finished code changes always open a GitHub pull request. Merging stays a human approval. `auto_merge` defaults to false. Fleet workers never merge.

For a coding job in `review` with a nonempty patch, the worker applies the patch in a temporary clone at the task's base commit. It pushes a `blasto/<task-id>` branch to the task repository or the checkout's GitHub origin and opens a ready-for-review PR against `coordinator.base_branch` (default `main`). It reuses a matching branch and open PR on retry. The PR description has the agent's final message (Claude and Codex with `stream_json`), the original request, the changed files and the task ID, in the job owner's language. Known credentials are masked. Attached file contents, earlier messages of a session and customer reports from intake are left out. Open the PR from **Ready for Review** in Blasto Vibe. If publication fails, the job stays in review with its patch and a `pr_error`. Research and plan jobs never publish.

For automatic PRs the worker uses its leased GitHub credential, falling back to a machine-local `GH_TOKEN` or `GITHUB_TOKEN`. Grant permission to push branches and open PRs. No GitHub CLI is required. Revoking a node stops future requests. Rotate any credentials a compromised machine may have received.

Both Core dashboards follow your system theme and remember a Light/Dark override. The sidebar folds into a menu on small screens. Machines are in Core. Job output is in Blasto Vibe.

### Link a pull request to a task

In Blasto Vibe's **Coding** area, select a finished fleet code task. Paste a GitHub pull request URL or enter the PR number for the task's repository, then choose **Link pull request**. If the task has no repository, use a full URL. Linking records the association and leaves the patch and dependency scheduling unchanged.

The task shows the PR link and its last known state, **Open**, **Merged** or **Closed without merge**. Use **Refresh status** after changes on GitHub. You can also confirm a merge against the displayed head commit. A confirmed merge updates all fleet tasks linked to that PR in the current project. **Unlink** removes the association from just that task.

Administrators can link or refresh with `POST /api/github/pulls/link?project=demo` and a JSON body such as `{"task_id":"checkout","repo":"team/web","number":42}`. Send `{"task_id":"checkout","number":null}` to unlink. The job detail and state APIs include `pr`, `pr_head`, `merge_status` and `merge_commit` when available.

## Blasto Core CLI

Plan, research and run coding tasks through several agent CLIs (Claude Code, Codex, Grok, or
your own) and collect reviewable patches, reports and follow-up tasks.

- Routes tasks by stream, role or tag, with load balancing and per-provider caps.
- Falls back to another provider on quota, rate-limit or other errors.
- Runs every attempt in its own detached git worktree; your checkout is never edited.
- Uses subscription logins by default: API keys are stripped from the agent's environment.
- Can run continuously: `watch` keeps every slot busy and picks up new tasks as they land.
- Reads configs and task lists from files or URLs, including private GitHub repositories.
- Dry run by default. Python 3.11+ with `cryptography` for Cloudflare Access verification. Linux and macOS.

## Use Standalone or With the Cloudflare Control Plane

Use the `blasto-node` command from the compiled Blasto packages. The licensed Blasto Docker image includes it.
The `blasto` and `agent-foreman` commands remain aliases. Prefer `blasto-node`, because the
Blasto compiler is also named `blasto` and does not know these commands. Existing Python scripts
can still import `agent_foreman` or run `python -m agent_foreman`.

Run `blasto-node init` inside a Git repository with at least one commit. Review
`tasks.json`, then try `blasto-node plan` and `blasto-node run --execute`.
Blasto Node checks `queue.json`, `blasto-node.json`, then `agent-foreman.json`.
It stores state under `.blasto-node/` in the target repository. If only
`.agent-foreman/` exists, it continues using that directory.
Use `-c` to select a file explicitly. Local queues need no deployment or Blasto Core token.

| Command | Standalone | With the control plane |
| --- | --- | --- |
| `init` | Creates missing starter config and tasks, preserving existing files | Same local files |
| `providers` | Checks CLI availability or HTTP configuration | Same local checks |
| `plan` | Previews local routing | Same local preview |
| `plan-specs --execute` | Writes a validated task list locally | Also syncs planning job status and events |
| `run --execute` | Runs local worktrees and saves artifacts | Also syncs progress and artifact previews |
| `watch --execute` | Polls tasks locally | Also receives answers, queue and task controls, and concurrency changes |
| `coordinate --execute` | Runs tasks, reviews and tests locally | Also syncs job results |
| `answer` | Saves an answer for the next pass | Also syncs job state |
| `pause`, `resume`, `stop`, `delete` | Controls one local task | Also syncs job state |
| `append` | Adds instructions to a queued task | Also syncs job state |
| `ui` | Serves the local dashboard on loopback | Also syncs local jobs while open |
| `status` | Reads local job records | Same local records |
| `update` | Checks GitHub or reinstalls via pip | Same direct GitHub access |

Every config-taking command accepts `--control-plane URL` to override
`control_plane.url`. Without a configured section the project is `default` and
the token comes from `BLASTO_NODE_TOKEN`. For example, run
`blasto-node watch --execute --control-plane https://blasto.example.org`.
Dry runs and read-only inspections stay local. Heartbeat failures log a warning and
back off while local execution continues. Use `worker` for queues owned by the
control plane. Standalone mode still needs access to any remote providers, sources,
or GitHub operations you choose.

## Build and test the Cloudflare Workers

Core, the SSO broker, the OAuth broker and the telemetry tail each run `blasto/main.blasto` through a WASI bridge. Business rules belong in Blasto. TypeScript handles Cloudflare bindings, storage, network I/O, cryptography and page rendering. Normal tests and Wrangler use the committed `generated/blasto/program.wasm` in each Worker directory, and CI checks its SHA-256 against `SHA256SUMS`.

To change Blasto logic, use Node.js 22 or newer and a Blasto compiler with the `wasm32-wasip1` target. Set `BLASTO_BIN` to the compiler path or put `blasto` on your PATH. From the repository root, run

```sh
for worker in cloudflare cloudflare/sso-broker cloudflare/oauth-broker cloudflare/telemetry-tail; do
  (cd "$worker" && npm run test:blasto && npm run build:blasto) || exit 1
done
```

Core also has a second program, `cloudflare/blasto/services`. It sends mail through Cloudflare, Gmail, Microsoft 365, iCloud or your own SMTP server, asks Turnstile about a completed challenge and asks Blasto Admin whether the license still holds. The commands above build and test it too. The compiled host beside it opens each connection and adds the password, key or token, so the program never sees one. It does see the text of a message, which can hold a one-time code. It never prints or logs that text.

The SSO broker has a second program too, `cloudflare/sso-broker/blasto/services`. It reads provider settings, public keys and profiles, checks that an app owns its domain, fetches SAML metadata, sends sign-out notices and asks Turnstile. TypeScript still exchanges a sign-in code for tokens and passes SAML responses to the SAML Worker, because a Blasto program never receives a credential.

These programs need calls that no released Blasto compiler has yet. Build the compiler from [blastoinc/blasto](https://github.com/blastoinc/blasto) at commit `3d97e636b7e25c38d2348029808e4ab72ba5d418`.

Commit each updated Wasm file and `SHA256SUMS` with its source. Every operation needs a `test(...)` in `blasto/main.blasto`. The SSO broker uses the parent directory's npm dependencies.

## Quickstart

Install Blasto with the [Blasto stack installer](https://github.com/blastoinc/stack-installer) or use the
compiled Blasto packages. Install and log in to whichever agent CLIs you want to use.

From the repository you want to change, with a `queue.json` and `tasks.json` (copy the
[examples](examples)):

```sh
blasto-node providers                 # which CLIs are installed?
blasto-node plan                      # preview routing
blasto-node run                       # same preview; nothing runs without --execute
blasto-node run --execute --limit 1   # run one task
blasto-node status
git apply .blasto-node/jobs/BLASTO-001/change.patch
```

Use `--config`, `--tasks` and `--repo` for other locations, and `--jobs` and `--timeout`
(seconds per attempt) to override the config for one run. `run` exits with 0 if every
task it ran reached `review`, 1 if any did not, and 2 on configuration errors.

The task list can also be given as an argument (`blasto-node plan other.json`) or as `tasks`
in the config. The command line wins; without either, it is `tasks.json`.

## From rough notes to work

```sh
blasto-node plan-specs specs/                     # preview the prompt
blasto-node plan-specs specs/ --out tasks.json --execute
blasto-node plan tasks.json
blasto-node coordinate tasks.json --execute
```

Use a Markdown file, a directory of nested Markdown files, or a public or private
GitHub file URL. The planner reads files in sorted order. Set `"planner_provider": "claude"`
to pin a configured provider, or use regular routing. Execution saves validated tasks
at `--out` (default `tasks.json`). Identical input reuses the saved plan in the same state
directory. Review generated prompts before granting them access to a repository.

For autonomous growth, include a plan directly in the watched task list.

```json
[
  {"id": "export-plan", "kind": "plan", "prompt": "CSV export, maybe large files. Investigate limits and split implementation."},
  {"id": "audit", "kind": "research", "prompt": "Which data formats do existing clients consume? Cite evidence."},
  {"id": "cleanup", "kind": "code", "prompt": "Remove obsolete fixtures and run tests."}
]
```

A worker can also start in an empty or non-git directory. Chat, review, research, plan and bot
tasks then run in a temporary copy of its files. Fleet tasks that select a GitHub repository run
from a clone that the worker keeps in its state directory. It fetches with the GitHub account
connected to the project before each run and removes clones unused for a day. Each bot or intake
task gets its own clone, which is deleted when the task ends. Other tasks that
need a repository are blocked with an error that says how to fix it.

Each provider starts in its own detached worktree. A `code` job saves `change.patch` if
anything changed. Chat, voice and bot turns also save the model's reply as `report.md`.
Other `code` jobs do so when the agent has structured output, as Claude and Codex do. Core keeps
up to 32,000 characters of that reply and returns it as the job's `report`.
A `research` job asks for findings, evidence, risks and recommendations in `report.md`,
falling back to stdout. A `plan` job returns a JSON task array on stdout.
The runner checks the schema, IDs and kinds, then saves `tasks.json` in the job directory.
Only code and research children are allowed. Coordination picks them up automatically.
Plain `run` leaves them for inspection. Give every task a distinct ID across plans.

### Ask a human without stopping the queue

Instruct the provider to write `needs_human.json` in the worktree and exit when it needs
a decision. A reviewer can use the same protocol.

```json
{"question":"Which export format?","options":["CSV","JSON"],"context":"Legacy clients accept CSV."}
```

Alternatively print a single JSON line with that object under `needs_human`. The job
enters `needs_human` and releases its provider slot. Other jobs continue. An optional
`human_notify_command` receives the question object and `task_id` as JSON on stdin.
Reply in Blasto Vibe or run `blasto-node answer export-plan "CSV"`.
The next execution picks up the waiting job in a fresh worktree with the question and
answer appended to the original prompt. Save any essential context in the question.

### Pause, stop or delete one task

Select a fleet task in Blasto Vibe and use its buttons, or use the command line for local
queues. The commands work while `watch` or `run` is active in another terminal.

```sh
blasto-node pause BLASTO-001
blasto-node resume BLASTO-001
blasto-node stop BLASTO-001
blasto-node delete BLASTO-001
```

| Action | Applies to | Effect |
| --- | --- | --- |
| Pause | waiting, running | Holds the task until you resume it. Also holds a `watch` rollover |
| Resume | paused, stopped | Returns the task to `waiting` |
| Stop | waiting, running, paused, needs_human | Cancels the task and keeps its record. Does not hold a rollover |
| Delete | any | Cancels the task and removes its record, logs, patch and report |

- Pausing or stopping a running task kills its agent and discards that attempt. Resuming
  starts again in a fresh worktree. A request to an HTTP provider finishes in the
  background first and its result is discarded.
- Tasks that depend on a paused, stopped or deleted task stay `waiting`.
- A deleted local task leaves a small `job.json` marker so that a task list which still
  contains it does not run it again. Edit the prompt or remove the job directory to run it.
  Tasks already produced by a deleted plan keep running. Deleting does not close a PR.
- A local task can be controlled once it has a job record, as listed by `blasto-node status`.
- With legacy watch sync, actions reach the worker on its next heartbeat. Update the
  worker first: older versions ignore them.

### Add instructions to a queued task

While a task is `waiting`, select it in Blasto Vibe and use **Append to task**, or run
`blasto-node append export-plan "Also cover Excel files."`. You can append several times.
The agent, and the coordinator's reviewer, get the additions after the original prompt, which
itself stays unchanged. Once a task has started, appending is refused (HTTP 409).

The CLI and standalone API need a job record, which exists once a run or watch cycle has
queued the task. Before that, edit the task list. With legacy watch sync, text reaches the
worker on its next sync. If the task started first, its activity log says the text was not added.
Upgrade workers along with the control plane, because older ones ignore appended instructions.

## Coordinator

```sh
blasto-node coordinate                     # preview pending work
blasto-node coordinate --execute           # one pass
blasto-node watch --coordinate --execute   # continue through later CI and review updates
```

The pipeline runs plan → work → review/test → PR → CI/fix → merge/publish.
Add this section to a config with a configured `claude` provider.

```json
"coordinator": {
  "reviewer_provider": "claude",
  "test_command": ["python", "-m", "unittest", "discover", "-s", "tests"],
  "base_branch": "main",
  "branch_prefix": "blasto/",
  "auto_pr": true,
  "auto_merge": false,
  "merge_method": "squash",
  "fix_on_ci_failure": true
}
```

- Review and test commands are optional. The reviewer inspects the staged patch in
  isolation and must return `APPROVE`. Its response goes to `review.txt`. The coordinator
  applies compatible patches by stream to a clean checkout of `ref` and runs tests there.
  Conflicts, rejections and failing tests block affected jobs. Passing jobs open
  a pull request for review.
- `auto_pr` allows commits, pushes to `origin` and PR creation with the authenticated
  `gh` CLI. Set up Git author identity and push access using SSH or HTTPS with a
  credential helper. For a private target, clone it first and point `repo` at the
  checkout. Use `ref: origin/main` and a watch sync hook to follow the remote base.
- Subsequent passes read checks, reviews and comments. Failed CI or requested changes
  trigger a fix job on the PR head when enabled. Fixes go through the same gates before
  pushing to the same branch. Treat review text as untrusted agent input.
- The coordinator links each bundled task and pushed fix to its PR automatically.
  Both dashboards and `blasto-node status` show the link and merge status.
  Run another coordinator pass or use `watch --coordinate --execute` to pick up a
  merge or closure on GitHub.
- **Automatic merging defaults to off.** With `--execute` and `auto_merge`, merging
  requires successful checks, a clear review decision and an unchanged tested head.
  Choose `squash`, `merge` or `rebase`. Optional `publish_command` runs after confirmed
  merge in a checkout of the merge commit. Commands accept shell strings or argv arrays.
  Use branch protections and only automate trusted repositories.

## Dashboards and execution workers

```sh
blasto-node ui -c queue.json --host 127.0.0.1 --port 8765
```

Open the local dashboard at `http://127.0.0.1:8765`. Run the queue in a separate
terminal using the same state directory. Create the owner at `/` before using the dashboard. Keep it on loopback. The dashboard holds system settings. Follow local jobs with `blasto-node status`,
the job files or the API. Pausing the queue creates `STOP` with a `PAUSED` marker so watch can finish active work and remain
available for Resume. A manually created `STOP` alone still shuts down watch.

The runner writes timestamped JSON lines to each job's `events.jsonl`. Set
`"options": {"stream_json": true}` for Codex or Claude to capture structured events,
including reasoning summaries when the CLI emits them. Command and Grok providers
stream plain stdout and stderr. The dashboard refreshes every 5 seconds while something is changing and every 15 seconds
otherwise. A hidden tab waits and refreshes when you return to it.

### Storage and worker recovery

Open **System → Storage & recovery → Configure storage**. Select a database and
object store independently. Test writes, checks, reads and deletes a unique
probe. Save repeats the test before activating the configuration. Use the
control plane's environment or Worker secrets for credentials. Enter only
variable names in fields ending in `_env`.

The [Blasto stack installer](https://github.com/blastoinc/stack-installer) sets up the
database for you. The rest of this section is for operators who configure Core
themselves.

Setup offers two standard databases. Set `BLASTO_DATABASE` or choose one in
**Setup Walkthrough**. A configuration saved in the dashboard takes priority.
Without either, Core keeps its built-in store.

| Choice | Saved config | Worker | Self-hosted |
| --- | --- | --- | --- |
| `hyperdrive_mysql` (recommended) | `{"database":"hyperdrive","dialect":"mysql"}` | `HYPERDRIVE` binding | `MYSQL_URL` |
| `d1` | `{"database":"d1"}` | `DB` binding | `CF_ACCOUNT_ID`, `D1_DATABASE_ID`, `CF_API_TOKEN` |

We recommend Hyperdrive with MySQL because it is more reliable than D1. D1 is
fine for many deployments. Both work with the default Worker entry.

The default `durable_object` stores state in the Worker’s Durable Object or the
standalone fleet file. The `local` object backend is the zero-config default for
localhost and self-hosted Core. Python writes files atomically under
`<state_dir>/objects/` unless you set `directory`. Nested keys are allowed and
path traversal is rejected. Authenticated clients upload and download through
`PUT` and `GET /api/files/<key>`. The Worker `local` backend keeps objects in
Durable Object storage. The Core Docker
image includes `blasto-storage`, a small helper written in Blasto. It keeps
files in S3, R2 or Google Cloud Storage and records in MySQL without any Python
package. For a file above 16 MiB in S3 or R2, the helper signs a link that works
for one minute and Core sends the file directly. One upload can hold up to 5 GB.
These still need the `storage` extra, which the image does not include: Azure,
PostgreSQL and a Google service account.
Outside Docker, Core uses the helper if it is on the `PATH` and the extra
otherwise. Set `BLASTO_NATIVE_STORAGE=0` to always use the Python packages.

S3-compatible endpoints stay HTTPS unless you set `allow_http_endpoint` to
`"true"`. Use that only for an internal MinIO or similar service, for example
the optional Compose `minio` profile at `http://minio:9000`. The
[self-hosting guide](docs/self-hosting.md) shows how to make its first bucket.

The optional `node` object backend stores replicas on healthy `file_server`
nodes. Core hashes each key, writes the configured replica count (2 when at
least two servers are online, otherwise 1), and reads from a healthy copy.
Failed servers back off for 30 seconds. Returning servers catch up missed keys.

Optional entries for `cloudflare/wrangler.jsonc` go before `durable_objects`.
Uncomment the bindings you use and substitute your resource IDs.

```jsonc
// "d1_databases": [{"binding":"DB","database_name":"core","database_id":"YOUR_D1_ID","migrations_dir":"../migrations/d1"}],
// "r2_buckets": [{"binding":"STORAGE_BUCKET","bucket_name":"blastoinc-core"}],
// "vars": {"BLASTO_DATABASE": "hyperdrive_mysql"},
// "hyperdrive": [{"binding":"HYPERDRIVE","id":"YOUR_HYPERDRIVE_ID"}],
```

* **D1** - From `cloudflare/`, run `npx wrangler d1 migrations apply core --remote`.
  Standalone uses `CF_ACCOUNT_ID`, `D1_DATABASE_ID` and `CF_API_TOKEN`.
  The migrations are in `migrations/d1`. The Worker keeps
  [conversation checkpoints](docs/data-migrations.md#where-core-keeps-its-data-on-cloudflare)
  there. Everything else stays in its Durable Object.
* **Hyperdrive with MySQL** - From `cloudflare/`, run
  `npx wrangler hyperdrive create core --connection-string="mysql://USER:PASSWORD@HOST:3306/core" --caching-disabled`
  and add the returned ID. Disabled caching lets Core read a checkpoint right
  after saving it. If you maintain your own `wrangler.jsonc`, add the
  `nodejs_compat` compatibility flag before upgrading, whichever database you use.
* **Self-hosted MySQL** - Hyperdrive runs only on Cloudflare, so the standalone
  server connects directly. Set
  `MYSQL_URL=mysql://USER:PASSWORD@HOST:3306/core`. The Docker image includes
  the helper above and the Python driver. The driver handles addresses with
  options, such as `?ssl_ca=`, and values above 512 KiB. `HYPERDRIVE_URL` still works and takes priority.
* **Hyperdrive with PostgreSQL** - Existing setups keep working. Standalone reads
  `HYPERDRIVE_URL` with a `postgresql+psycopg://` URL and the `storage` extra.
* **Existing Hyperdrive deployments** - `main` can stay on `hyperdrive/index.js`
  or return to `src/index.ts`. Both load the same Worker.

Test creates missing tables. External databases hold checkpoint records.
The Python server also saves fleet and health snapshots there. The control plane retains lease coordination,
settings and latest pointers. Keep it and previous backends available when
changing configuration so existing checkpoints remain readable.

All remote object stores accept an optional slash-separated `prefix`.

| Objects | Setup |
| --- | --- |
| `r2` | Bind `STORAGE_BUCKET` or `R2_BUCKET`. On standalone use the S3 settings below with the R2 endpoint and region `auto`. |
| `s3` | Set `bucket`, `region` and an HTTPS `endpoint` matching `S3_ENDPOINT`. Set `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` and optionally `S3_SESSION_TOKEN` for path-style SigV4. |
| `azure_blob` | Set `account` and `container`. Use `shared_key_env` for a base64 account key or `sas_token_env` / `credential_env` for SAS (default `AZURE_STORAGE_SAS_TOKEN`). The endpoint defaults to `https://<account>.blob.core.windows.net`. Set `AZURE_BLOB_ENDPOINT` to allow a custom endpoint. |
| `gcs` | Set `bucket` and `project_id`. Use both `hmac_access_key_env` and `hmac_secret_env`, or `service_account_env` for JSON, or `credential_env` for a bearer token (default `GCS_ACCESS_TOKEN`). The endpoint defaults to `https://storage.googleapis.com`. Set `GCS_ENDPOINT` to allow a custom endpoint. |

#### API for core clients

Public `GET /api/capabilities` reports `service: "core"`, `api_version` and
`capabilities`. Clients can check `db_backends`, `database_options`,
`recommended_database`, `object_backends`,
`health_recovery`, `storage_policy` and `state_sync` before using these routes.
Use owner authentication for administration. Success responses retain their
top-level fields and include `ok: true`. Check HTTP status and `error` on failure.

* `GET /api/storage/config` returns `config` and `policy`. Send a complete
  configuration such as `{"database":"d1","objects":"r2","prefix":"core"}`
  to `POST /api/storage/test` or `PUT /api/storage/config`.
* `GET /api/health/fleet` returns workers and recent recovery events. Heartbeats
  report disk free, RAM pressure and consecutive failures. Half a lease without
  contact, RAM at 85%, or a failure degrades health. A missed lease, RAM at
  95%, three failures or critical disk pressure drains the worker. Fleet reads
  show current health. Mutations such as heartbeats and claims persist recovery.
  `POST /api/workers/:id/recover` releases leases manually. A healthy worker
  matching the task requirements picks up released work on its next claim.
  A result that arrives within 24 hours after its lease expired still counts
  while the job waits unchanged. Manually recovering or revoking the worker
  discards its late results, even when it was already drained.
* `GET /api/jobs/:id?after=REVISION&wait=25` answers when the job changes, or
  after up to 25 seconds. `REVISION` is the `revision` of the previous answer.
  Core answers at once when the job already changed or is finished, or when a
  person already has 20 such requests open. A deployment whose answers have no
  `revision` never waits.
* While a job runs, its single-job answer can have `partial`: the end of the
  message the agent is writing now, up to 20,000 characters. It disappears when
  the message arrives in `events`. Core never saves it. Only Claude Code with
  `stream_json` reports it, from a version whose `claude --help` lists
  `--include-partial-messages`.
* `POST /api/jobs/:id/delete` also cancels a running job. For ten minutes
  `GET /api/jobs/:id` returns `status: "deleted"`, `deleted: true`, `cancelled`
  and `expires_at`, so clients that poll it can stop cleanly.
  A degraded worker can still claim jobs. It leaves each job to a capable healthy
  worker with a free slot for up to 30 seconds, then takes it. A worker without a
  repository does the same for workers already in a checkout of the job's repository.
* `POST /api/state/checkpoints` accepts `scope_id` plus one or more of
  `task_state`, `context_summary`, `workspace`, `session` and `diff`. A worker
  must own the active `project:task` scope and supply its `lease_id` on writes.
  Diffs and payloads over 65,536 bytes go to object storage. The replacement
  worker uses `checkpoint_scope` to fetch `GET /api/state/checkpoints/:scope_id/latest`
  and includes the context summary and diff in its prompt.
* A code task that reaches the time limit (`timeout_s`, 1800 seconds by default)
  ends as `blocked` and keeps its unfinished changes in `patch`. Send its ID as
  `continue_from` in `POST /api/tasks/submit`, and the new task gets them.
* `GET /api/storage/policy` lists the rules. Only git checkouts, SDK and build
  caches, browser runtimes and temporary scratch data belong on worker disks.
  Evict expired inactive lease data after 24 hours. Warn below 15% free and
  block new allocations below 8% while checking for expired data. Store bot
  attachments and icons, conversation snapshots, context checkpoints, build
  artifacts, audit logs, workspace backups and oversized payloads durably.

### Legacy watch sync with the remote control plane

```text
Browser → Cloudflare Worker → Shared Durable Object
                                    ↑ HTTPS heartbeat and command polling
                              Execution workers → local Git, agent CLIs, tests, gh
```

The Worker hosts the dashboard and persists worker state, pending replies and commands,
and the most recent 2,000 legacy events.

1. Use the deploy button or run `npm install`, `npm run check` and `npm run deploy`
   in `cloudflare/`. Use `npm run dev` for local development. The optional manual
   GitHub workflow uses `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` secrets.
2. For legacy watch sync, set `BLASTO_NODE_TOKEN` on the execution worker to the generated API token or the control plane's `CORE_API_TOKEN`. Keep secrets out of configs and logs.
3. Add this section to the execution worker's config and run `watch --execute`.

```json
"control_plane": {
  "url": "https://blasto.example.org",
  "project": "demo",
  "worker": "build-1",
  "token_env": "BLASTO_NODE_TOKEN"
}
```

Open the Worker URL with `/?project=demo`. Assign unique worker names and disjoint
task IDs within a project. Each worker owns its queue. The control plane receives
prompts, job records, event batches and previews of artifacts (32,000 characters each).
Use it only for data you can share with the deployment. Sync uses standard proxy
environment variables and backs off on failures. Local execution can continue offline.

Both servers expose GET `/api/state`, `/api/jobs/:id`, `/api/events` and JSON POST
`/api/jobs/:id/answer` with `{"answer":"CSV"}`, `/api/jobs/:id/append` with
`{"text":"Also cover Excel files."}` or `/api/control` with
`{"action":"pause"}` or `{"action":"resume"}`. The remote endpoint also accepts
`{"action":"max_jobs","max_jobs":2}` to adjust the live scheduling cap.
For one task, POST `{}` to `/api/jobs/:id/pause`, `/resume`, `/stop` or `/delete`. An action
that does not apply to the task's current status returns 400.
Execution workers POST to `/api/sync/heartbeat` and acknowledge applied commands
on their next sync.

## Blasto Core licenses and trials

All deployments require a signed license and online verification. See the
[self-hosting guide](docs/self-hosting.md) for activation, grace periods,
renewal, and migration from shared-secret licenses.

## Updates

See [Blasto component updates and recovery](docs/component-updates.md) for coordinated rollouts, migration checks and backup adapters.

```sh
blasto-node update --check
blasto-node update --dry-run
blasto-node update --repo blastoinc/core --ref main
```

The updater compares the installed version to the GitHub ref's package version and
prints its commit. Check and dry-run skip installation. A live update uses the
current Python interpreter's pip to upgrade from Git. Use a trusted ref and restart
running processes afterward. GitHub API requests support `GITHUB_TOKEN` or `GH_TOKEN`.
Configure Git credentials separately for private clones.

### Update the control plane from the dashboard

The header shows a badge when a newer [GitHub Release](https://github.com/blastoinc/core/releases)
exists. **Settings → Control Plane** shows the running and latest versions, and
**Update Control Plane** installs the release and follows its progress. Only administrators can
start an update. Releases need plain version tags such as `v1.2.3`. Workers on other machines
are not updated.

**Python.** A Git checkout runs `git pull --ff-only` on its current branch. Other installations
use pip to install the release tag. The dashboard restarts with the same arguments and process ID
once the new version loads. If anything fails, the running version stays up and details go to the
server log. Set `CORE_API_TOKEN` or browser login to enable the button.

**Cloudflare.** Choose one method and store its values with `npx wrangler secret put NAME`, so
that deployments keep them:

| Name | Value |
| --- | --- |
| `CORE_RELEASES_TOKEN` | Read-only GitHub token with Contents access to `blastoinc/core`, used to check releases |
| `CORE_UPDATE_REPO` | `owner/repo` containing your deploy workflow |
| `CORE_UPDATE_WORKFLOW` | Workflow file (default `deploy-cloudflare.yml`) |
| `CORE_UPDATE_REF` | Branch to deploy (default `main`) |
| `CORE_DEPLOY_HOOK_URL` | Cloudflare Deploy Hook URL, used if `CORE_UPDATE_REPO` is not set |

Release checks prefer `CORE_RELEASES_TOKEN`. If that secret is unset, Core uses the GitHub token
connected in Connections & Secrets for project `default`. Core does not retry the GitHub releases
API anonymously. Without a usable token, or when the token cannot read `blastoinc/core`,
`GET /api/update/check` returns an error that names the missing access.

The workflow method uses the GitHub token connected in Settings, which needs write access to
Actions in that repository. A deploy hook reports success once the new version is running, and
fails after 20 minutes otherwise. Both deploy **your** repository. If it is a fork or copy, sync it
with the release first.

`GET /api/update/check` returns the version comparison (cached for an hour, `?refresh=1` to skip
the cache), `POST /api/update` starts an update and `GET /api/update/status` reports it.

## Tasks

A task file mixes `[stream, prompt]` pairs and full objects:

```json
[
  ["BLASTO", "Fix the pagination helper."],
  ["SPEC", "Specify the CSV export."],
  {"id": "DOCS-README", "stream": "DOCS", "role": "writer", "tags": ["docs"], "title": "Setup guide", "prompt": "Document local setup."}
]
```

The CLI, the API and Blasto Vibe show a title alongside each task ID, including for jobs
already in progress. Blasto Core uses the opening heading or sentence of the prompt,
or the host and filename for a spec URL. This requires no extra provider call.
To choose the wording, include an optional `title` in the task object. Blasto Core
collapses whitespace and limits titles to 72 characters. The full prompt stays
in the job details.

Entries without an `id` are numbered by position in the file: `BLASTO-001`, `SPEC-002`.
Append new tasks rather than inserting them, or set ids. If an id that already has a result
shows up with a different prompt, the run stops instead of overwriting it.

A task can pick its own provider and model, overriding the routes and the config:
`{"id": "hard", "provider": "claude", "model": "opus", "prompt": "..."}`. For a default across the
whole queue, set `default_providers` and that provider's `model` in the config.

Set `work_type` to `ui_ux`, `backend_code`, `quick_edit`, `review_analysis`, `chat` or `voice` to
tell [automatic routing](#automatic-model-and-family-selection) what kind of work a task is. The
default, `auto`, detects it from the prompt.

### Running tasks in order

To run a whole batch one task at a time, use `"serial": true` in `tasks.json` or in a
`POST /api/tasks/submit` request. In Blasto Vibe you can also paste the
array alone and check **Run JSON tasks in order**.

```json
{
  "serial": true,
  "tasks": [
    {"id": "audit", "kind": "research", "prompt": "Identify risks in the CSV exporter."},
    {"id": "export", "prompt": "Stream CSV rows in bounded batches."},
    {"id": "docs", "prompt": "Document the CSV format and column names."}
  ]
}
```

Blasto Core adds the preceding task's ID to each task after the first, including when
IDs are generated. Here, `export` waits for `audit`, then `docs` waits for `export`.
Unrelated tasks can still run in parallel.

For more control, put `"depends_on": ["audit", "schema"]` on a task. It waits for
**both** IDs, regardless of their positions in the list. Enter comma-separated IDs
in **Depends on** or set `depends_on` on the enclosing object to add prerequisites
to every task. These combine with each task's own dependencies and any serial order.

- `plan` previews the order assuming success. `run --execute` and `watch --execute`
  start newly eligible tasks in the same run or watch cycle as slots become available.
  `run --limit` counts tasks across the whole chain. Run again to resume.
- A successful agent result (`review`, or `completed` from a fleet worker) releases
  dependents. Jobs already advanced to `validated`, `pr` or `merged` by the coordinator
  also satisfy prerequisites. Failed jobs, pending questions, missing IDs and cycles
  leave dependent tasks waiting.
- Dependencies control scheduling only. Each agent starts in an isolated worktree.
  Blasto Core does not pass along reports, apply earlier patches or wait for a PR merge.

### Choosing a worker

Fleet workers report their OS, architecture, tools, features, disk, memory and load. See the full
report with `GET /api/workers`, or status and capacity under **Machines** in Core. A submitted task can say what it needs from a worker:

```json
{
  "id": "checkout-flow",
  "prompt": "Check the checkout flow in a browser.",
  "required_capabilities": ["linux"],
  "required_toolchains": {"node": "20"},
  "needs_browser": true,
  "workspace_affinity": "store-web",
  "min_disk_free_bytes": 5000000000
}
```

- `required_capabilities` matches the OS, architecture, features, tools or labels. `required_features`
  matches `browser`, `docker` and `gpu` only.
- `required_toolchains` is a list of names, or names with minimum versions.
- `preferred_worker_id` and `workspace_affinity` (the worker that last ran that workspace) choose among
  capable workers with a free slot. Otherwise the least busy one is chosen. Healthy workers come before degraded ones, then workers in a checkout of the job's repository.
- A task with any of these waits up to 30 seconds for the best worker, then goes to the next capable one that asks.

`GET /api/capabilities` returns the `api_version` and supported features. Worker and browser session
responses also include `ok` and `api_version`, plus `error` when a request fails.

### Browser sessions

A session is an isolated browser profile on a worker with the `browser` feature. Either the AI or a
person controls it. Watch sessions and take control under **Coding → Machines** in Blasto Vibe.

- `POST /api/browser/sessions` opens one. Optional fields are `bot_id`, `workspace_id`, `worker_id`,
  `initial_url` and `viewport`. `GET` lists sessions. `GET` and `DELETE /api/browser/sessions/<id>` read and close one.
- `POST /api/browser/sessions/<id>/action` takes an `action`: `navigate`, `click`, `type`, `key`, `scroll`,
  `screenshot`, `dom_snapshot`, `back`, `forward` or `reload`. Send `"actor": "human"` for a person's input.
- `POST /api/browser/sessions/<id>/control` with `{"controller": "human"}` pauses the AI, whose actions
  then return 409 `paused_for_human` until control returns to `ai`.
- `GET /api/browser/sessions/<id>/stream` returns the current frame, or a live stream with `?format=sse`.
  Its `view_token` lets someone watch that session for five minutes without signing in.

The built-in driver only simulates pages. To control a real browser, implement `BrowserDriver` in
`blasto_node/browser.py` and pass it to `server(browser_driver=...)`, or in `cloudflare/src/browser.ts`.

## Tasks and configs from URLs

`--tasks`, `tasks` in the config and `--config` accept `http://` and `https://` URLs. GitHub
file pages are converted to their raw URL, so you can paste either one:

```sh
blasto-node plan -t https://github.com/OWNER/REPO/blob/main/tasks.json
blasto-node watch -c examples/blasto-codex-only.json \
  -t https://github.com/OWNER/REPO/blob/main/tasks.json
```

or, in the config: `"tasks": "https://github.com/OWNER/REPO/blob/main/tasks.json"`.

- For private repositories, set `GITHUB_TOKEN` or `GH_TOKEN`. The token is only sent to
  `github.com` and `raw.githubusercontent.com` over https, is not passed on by redirects and is
  never logged. Agents inherit your environment, so they can see it too.
- `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` are respected.
- With `--execute`, the last good task list and its ETag are kept in `<state_dir>/sources`.
  Unchanged lists then cost only a `304 Not Modified`, and the copy is used, with a warning, if a
  fetch fails. Config URLs are not cached, because the config decides where the state lives.
- GitHub caches raw files for about five minutes, so a push can take that long to show up.

Prompts are instructions for agents running as you: only use URLs whose content you trust.

## Continuous mode

```sh
blasto-node watch             # preview what it would launch, then exit
blasto-node watch --execute   # keep running; same as: blasto-node run --continuous --execute
nohup blasto-node watch --execute --pid-file daemon.pid --log-file daemon.log &
touch .blasto-node/STOP       # stop it
```

`watch` launches a pending task whenever a slot frees up, within `max_jobs`, `max_concurrency`
and `stream_concurrency`. Unlike with `run`, a task whose provider or stream is busy does not
take up a job slot. When nothing is left to launch, it polls for new tasks.

| Option | Config key | Meaning |
| --- | --- | --- |
| `--poll-interval SECONDS` | `poll_interval_s` (30) | Time between polls |
| `--max-cycles N` | | Exit after N cycles; one cycle runs all tasks that can start, then polls |
| `--pid-file PATH` | | Holds the process id while running |
| `--log-file PATH` | | Append the log here instead of printing it |
| | `sync_command` | Runs before the base is refreshed, e.g. `"git fetch origin"` |
| | `preflight_command` | Exit code 0 allows launching; anything else holds new tasks |

**Hooks** are shell strings or argument lists, run in the target repository at the start of each
cycle and once per poll interval while agents are working. This config follows a remote branch and
launches nothing while pull requests labeled `coordinator` are open:

```json
"ref": "origin/main",
"sync_command": "git fetch origin",
"preflight_command": "test \"$(gh pr list --label coordinator --json number --jq length)\" = 0"
```

A hold does not affect running agents and is checked again after the poll interval. A failing
`sync_command`, or a hook that cannot start or runs for over 5 minutes, also holds new tasks and is
retried with exponential backoff, up to 5 minutes. A hook's stdout is discarded.

**Base.** New tasks start from the current commit of `ref`, recorded as `base_sha` in
`<state_dir>/daemon.json`. When `ref` moves, finished jobs and their patches stay as they are.

**Quota.** While every provider for a task is cooling down or refused by the quota gate, the task
stays `waiting` and is tried again after the poll interval, or sooner if a cooldown ends.

**Rollover.** The task list's SHA-256 is recorded in `daemon.json`. Once it changes and the current queue
has no waiting, running or paused jobs, unanswered questions or tracked open PRs, Blasto Core moves the jobs,
cooldowns and queue metadata to `<state_dir>-archive-<UTC timestamp>` and starts the new list.
The secret store and fleet state stay in place. Until rollover, the old list finishes first, even across restarts.

- The new queue runs **every** task in the new list, including ones already done in the archived
  queue. Publish only the new tasks for each wave instead of appending to the old list.
- `blocked` tasks do not hold up a rollover. Archives are never deleted.
- `patch_path` in an archived `job.json` still names the original location; the patch is next to it.

**Stopping.** Only a `STOP` file in the state directory, SIGINT (Ctrl-C), SIGTERM or
`--max-cycles` ends the daemon; other errors are logged and retried. Running agents are killed and
their tasks stay `waiting` for the next start. Remove the `STOP` file before starting again.
The config itself is read once, so restart to apply changes to it.

## How it works

```
tasks.json -> QueueRunner -> TaskRouter -> CodingProvider -> git worktree -> change.patch
                  |          rules, caps,   builds argv/env,
              job state      gate, fallback runs the CLI
```

| Module | Purpose |
| --- | --- |
| `models.py` | Dataclasses and JSON loaders |
| `router.py` | Provider selection |
| `providers/` | CLI adapters and registry |
| `runner.py` | Worktrees, patches, state, concurrency |
| `daemon.py` | Continuous mode |
| `connections.py`, `catalog.json` | Secret storage, project scope, provider definitions and prompt context |
| `sources.py` | Files and URLs, GitHub authentication, URL cache |
| `cli.py` | Command line |

Each job has a directory `<state_dir>/jobs/<task id>/` holding `job.json`, one log per
attempt and `change.patch`. The patch covers modified, deleted and untracked files, plus any
commits the agent made; files ignored by git are left out. A relative `state_dir` is
resolved against the target repository.

| Status | Meaning | Next `run` |
| --- | --- | --- |
| `waiting` | Not run yet, interrupted, or every provider was out of capacity | Runs it |
| `review` | An agent succeeded; read the patch (or the log if nothing changed) | Skips it |
| `needs_human` | Waiting for an answer | Skips it |
| `blocked` | No provider succeeded and at least one failed with a real error | Skips it |
| `paused` | Held by you | Skips it until resumed |
| `stopped` | Cancelled by you | Skips it until resumed or its prompt is edited |

To retry a blocked task, edit its prompt, change its `provider` or `model`, or delete its job directory. Do not run two queues
against the same state directory at once.

## Routing and load balancing

```json
{
  "policy": "round_robin",
  "providers": {
    "claude": {"model": "sonnet", "max_concurrency": 2, "weight": 2},
    "codex": {"options": {"reasoning_effort": "high"}}
  },
  "routes": [
    {"stream": "SPEC", "providers": ["claude"], "fallback": ["codex"]},
    {"tags": ["docs"], "providers": ["claude", "codex"], "policy": "weighted"}
  ],
  "default_providers": ["codex"],
  "default_fallback": ["claude"]
}
```

The first matching route wins. A route may set `stream`, `role` and `tags`; all that are set
must match, and `tags` matches if any tag overlaps. Unmatched tasks use
`default_providers` (all providers if omitted).

**Policies** balance a route's `providers`:

- `round_robin`: take turns.
- `weighted`: take turns in proportion to `weight`.
- `least_busy`: fewest running tasks, then fewest assigned so far.

**Fallback.** When an attempt fails, the task moves to the remaining `providers`, then to
`fallback` in order. Quota and rate-limit failures also take the provider out of rotation for
`quota_cooldown_s` (3600) or `rate_limit_cooldown_s` (300). They are detected from
the end of the failed CLI's output, so the match is a heuristic.

**Caps.** `max_jobs` limits the whole run and `max_concurrency` (default 1) each provider. A
busy provider is waited for, not skipped, and the waiting task keeps its job slot.
On workers paired with Core, a provider without `max_concurrency` may fill every slot. Chats
start before waiting coding jobs, and on a worker with three or more slots, coding leaves the
last slot free for chats.
`stream_concurrency` optionally limits streams the same way, for example
`{"BLASTO": 4, "SPEC": 4}`; streams that are not listed have no limit of their own.

### Automatic model and family selection

Turn on **Settings → Auto-pick model & family by difficulty and usage**, or set:

```json
{"router": {"auto_model_selection": true, "quota_reserve_pct": 10}}
```

It is off by default, and routing then works exactly as described above. When on:

- Each task is rated `low` (typos, docs, formatting), `medium` or `high` (architecture,
  security, concurrency, migrations, long specs) by a keyword heuristic, without a model
  call. Set `"difficulty": "low" | "medium" | "high"` on a task to choose it yourself.
- The work type is detected the same way, or set with `work_type`. Claude models are favored for
  `ui_ux` and `review_analysis`, and Codex / OpenAI models for `backend_code`. `quick_edit`, `chat`
  and `voice` use the `low` tier unless `difficulty` is set. `voice` prefers providers in
  [Voice AI models](#voice-ai-models). A strength never outweighs a whole capability tier or the
  cost rules, and low quota can outweigh it.
- The providers in the matching route's pool and fallback list, or the default ones, are
  scored on capability, remaining quota and free slots. This replaces `policy`. Routes,
  **Prefer**, pinned providers, cooldowns and the quota gate still limit the choice.
- Quota comes from a worker's `provider_metrics`. Without a reading it counts as neutral.
  Low quota matters less when `quota_reset_at` is under a day away. A provider at or below
  `quota_reserve_pct` is used only when no other provider is eligible.
- Paid providers still need `allow_paid_fallback`. They come after healthy included and free
  providers, but before any provider that is at its reserve.
- For OpenRouter the selected model decides the cost, whatever the provider's `cost` says: a
  tier model without the `:free` suffix is paid. When tiers mix free and paid models, the
  Cloudflare control plane does not rely on its own reading of the prompt: it treats a task
  without an explicit `difficulty` or a `quick_edit`, `chat` or `voice` work type as paid.
- The run uses the provider's model for that tier **instead of its configured `model`**.
  Override the built-in choices with `"options": {"tier_models": {"low": "…", "high": "…"}}`.
  Providers with no known tiers, such as local servers, keep their `model`. Codex also gets
  a matching `reasoning_effort` and Claude a high `effort` for hard tasks, unless you set one.
- A [picked](#picking-a-model) provider still goes first, followed only by its own
  `fallback_order` list. A picked model is used as it is, never replaced by a tier model.
  With only a provider picked, the tier model applies.

**Per submission.** Set `auto_model_selection` (or its alias `smart_routing`) to `true` or `false` on
`POST /api/tasks/submit` or on single tasks to override the saved setting. The task wins over the
submission. Top-level `difficulty` is the default for every task in `tasks`. Blasto Bots turns turn it on
by themselves when neither the task nor the submission names a provider or model. A Bots turn has the
`X-Blasto-Surface: bots` header or `"surface": "bots"`, or has a `bot_id` and a `difficulty`. Send
`false` to opt out. The surface never grants access. Other submissions follow the saved setting.
Workers that do not support the task setting ignore it and follow the saved one, so upgrade them too.

**Model catalog.** `GET /api/config` returns `model_catalog` to signed-in and API callers, but not to
workers. It lists each of the user's configured providers with its models, their `tiers`, family, speed
and whether the paid rules allow them. `connected` tells whether an online worker can run the provider
now. Service callers such as Blasto Bots must send `X-Blasto-User-Id` to route with, and read, that
user's providers. Without the header they act as `owner`.

Job details and each attempt record the reason, for example
`auto: high difficulty -> claude/opus (78% quota remaining, 1/4 slots)`. Older workers reject
the `router` and `tier_models` settings, so update every machine first.

With or without automatic selection, jobs show the provider, model, family, speed (`fast`,
`standard` or `deep`) and work type as `resolved`, and submissions return them as `routes`. Before
a job runs this is a prediction that does not know quota or load. Afterwards it is what ran. The
model `default` means that the CLI chooses.

**Quota gate.** `quota_gate` is a shell string or argument list run before each attempt, for
example to hold back a usage reserve. Exit code 0 allows the provider; anything else skips it
for that task. The command receives `BLASTO_NODE_PROVIDER`, `BLASTO_NODE_MODEL`,
`BLASTO_NODE_TASK_ID` and `BLASTO_NODE_STREAM`. The same values are also exported under the old `AGENT_FOREMAN_*` names. From Python, pass a callable:

```python
from blasto_node import QueueRunner, load_config, load_tasks

runner = QueueRunner(
    load_config("queue.json"),
    quota_gate=lambda provider, task: provider.name != "codex" or task.stream == "AI",
)
records = runner.run(load_tasks("tasks.json"), execute=True)
```

Dry runs do not call the gate, so the real order can differ from the plan.

## Providers

Settings shared by all types: `type` (defaults to the provider's name), `model`, `command`,
`extra_args`, `env`, `max_concurrency`, `weight`, `included_only`, `proxy_passthrough`.

| Type | Runs | `options` |
| --- | --- | --- |
| `claude` | `claude -p` | `effort`, `permission_mode` (default `bypassPermissions`) |
| `codex` | `codex exec` | `reasoning_effort`, `service_tier`, `sandbox` (default `workspace-write`), headless `approval_policy=never` |
| `grok` | `["grok", "-p", "{prompt}"]` or your `command` | none |
| `command` | your `command` | none |

- With `included_only` (default `true` for subscription CLIs), `claude` drops `ANTHROPIC_API_KEY` and
  `ANTHROPIC_AUTH_TOKEN`, and `codex` drops `OPENAI_API_KEY` and `CODEX_API_KEY`. Set it to
  `false` to bill an API key. It only affects environment variables: a CLI that was logged in
  with an API key keeps using it. `grok` and `command` never drop keys.
- `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` are passed on in upper and lower case. Set
  `proxy_passthrough` to `false` to drop inherited ones; values in `env` always apply.
- Keep secrets out of `env` in a config you commit; inherit them from your shell.

Agents run with your user's permissions. A worktree isolates changes, but it is not a sandbox.

### Fallback providers and spending controls

Try [the free fallback example](examples/fallback-free-providers.json) with
`blasto-node plan -c examples/fallback-free-providers.json`. Codex and Claude
share the primary pool. On failure, the remaining primary gets a chance before
OpenRouter Free, Gemini CLI and local Ollama. Missing executables, missing API
credentials and failed requests can all trigger failover. Each attempt gets a
fresh worktree and appears in job history. HTTP 429 and server errors use the
rate-limit cooldown, authentication and credit errors use the quota cooldown,
and a valid `Retry-After` overrides the delay.

- `cost` accepts `included`, `free` or `paid`. CLI providers default to included,
  Ollama and Model Server Nodes to free, Workers AI and generic HTTP to paid, and OpenRouter to paid unless the model
  ends in `:free`. These labels are routing declarations. Check billing with the
  provider before overriding them.
- `allow_paid_fallback` defaults to `false` and excludes paid entries from both
  primary pools and fallback chains. Set it to `true` to try paid entries after
  all eligible included and free choices. Explicit `included_only: true` still
  excludes a paid entry. Subscription CLIs strip their key variables by default.
- Lower integer `priority` goes first within a pool or fallback list (default 0).
  Equal primary priorities share the usual balancing policy. A provider's
  `fallback_order` may list additional names after route fallbacks, for example
  `"fallback_order": ["gemini_cli", "ollama"]`. An integer instead gives a
  secondary sort rank within the same priority, lowest first.
- In either dashboard, open **Settings → Popular Provider Presets**, filter or search, **Add**
  one and **Save settings**. The catalog covers subscription CLIs, cloud APIs (Anthropic,
  OpenAI, xAI, Gemini, Workers AI, OpenRouter, DeepSeek, Groq, Fireworks, Together, Mistral,
  Bedrock, Azure) and self-hosted servers (Ollama, vLLM, llama.cpp, LM Studio). It holds only
  environment variable names and URLs. Export the keys on each worker and replace
  placeholders such as `YOUR_ACCOUNT_ID`. Model names are editable defaults that providers
  may retire. Aider and OpenCode run commands, which global config forbids, so their presets
  show a snippet for the config file of a standalone or local queue instead. The fleet cannot
  route to them: jobs are leased by the providers in the global config, so a provider that is
  only in a machine's `--local-config` cannot be picked and never brings that machine a job.
  Presets add missing providers to the fleet configuration. With an explicit
  default pool they join its fallback list. Settings controls cover the model
  and options. **AI Usage & Load** in Blasto Vibe shows each provider's cost. Local CLI
  queues read their own config files. Local fleet settings require the admin token.

| Type | Setup |
| --- | --- |
| `gemini_cli` | Sign in with the Gemini CLI. Runs `gemini -p` with optional `-m` and `--yolo`. Included mode removes `GEMINI_API_KEY` and `GOOGLE_API_KEY`. |
| `openrouter` | Add an OpenRouter connection or set `OPENROUTER_API_KEY` locally. Pick a model such as `qwen/qwen3-coder:free`. Defaults to `https://openrouter.ai/api/v1`. Override `HTTP-Referer` and `X-Title` in `options.headers`. |
| `workers_ai` | Connect Cloudflare Workers AI and choose a model such as `@cf/qwen/qwen2.5-coder-32b-instruct`. |
| `model_server` | Register a backend and select a model served by the fleet. |
| `ollama` | Start Ollama and specify an installed model. Uses loopback port 11434 and `/v1/chat/completions` without a key. |
| `openai_compatible` | Set `model` and `options.base_url` including any version prefix. Optionally set `options.api_key_env` to an environment variable name. |

HTTP providers accept a `timeout` in seconds under `options` (default 120, capped by the job timeout).
OpenRouter, Ollama and OpenAI-compatible providers also accept non-secret `headers`.
Keep key values out of configuration. Only use trusted endpoints and repositories.
The model receives the prompt and up to 100 UTF-8 files (16,000 bytes each,
64,000 bytes total). The snapshot skips hidden directories, symlinks and common
key files, but may include sensitive source code. For edits the model returns
`{"files":{"path":"complete contents"}}`. Absolute paths, parent traversal,
Git metadata and symlink targets are rejected. Research replies become
`report.md`. Review generated patches before applying them.

## Examples

[Generic multi-provider routing](examples/multi-provider.json) balances Claude, Codex
and Grok. [The autonomous example](examples/blasto-node.json) uses a public GitHub
task source, 12 Codex slots and three equal stream caps. **It enables automatic PRs
and merging** when coordination executes. Review the target and source first.

[`examples/blasto-queue.json`](examples/blasto-queue.json) splits BLASTO work 2:1 between
Claude and Codex, sends SPEC to Claude first, and alternates AI between Codex and Grok, each
with a fallback chain:

```sh
blasto-node plan -c examples/blasto-queue.json -t examples/blasto-tasks.json
```

[`examples/blasto-codex-only.json`](examples/blasto-codex-only.json) is a drop-in replacement that
sends everything to one Codex model on your subscription, with up to 12 agents at once and at most
4 each for BLASTO, SPEC and AI:

```sh
blasto-node watch -c examples/blasto-codex-only.json -t examples/blasto-tasks.json --execute
```

Both also work with a [task list on GitHub](#tasks-and-configs-from-urls): pass its URL to `-t`.

## Custom providers

Most CLIs only need a template. `{prompt}` is required and `{model}` optional:

```json
"my-agent": {"type": "command", "command": ["my-agent", "--model", "{model}", "{prompt}"], "model": "fast"}
```

For more control, subclass `CodingProvider` and set `"type": "my_package.agents:MyProvider"`.
The module must be importable, for example through `PYTHONPATH`.

```python
from blasto_node import CodingProvider

class MyProvider(CodingProvider):
    api_key_vars = ("MY_AGENT_API_KEY",)  # dropped when included_only is true

    def build_command(self, prompt):
        return ["my-agent", *self.config.extra_args, "--", prompt]
```

From Python you can also call `ProviderRegistry.register("my-type", MyProvider)` and pass the
registry to `QueueRunner`.

## Development

```sh
python -m unittest discover -s tests -v
```

The tests are offline and use fake agents. See the [commercial license](LICENSE).

### Help & Docs

Open **Help & Docs** on the dashboard to search the bundled guides or ask a question. The assistant sends recent messages and selected articles to your configured provider. Citations open the sources in the reader. Without live AI, the same search returns excerpts. Chat history stays in the browser tab.

To enable live answers, get the opaque `user_id` from authenticated `GET /api/help/docs` and encode that exact string as lowercase UTF-8 hex. Set a private environment secret (a Worker secret on Cloudflare) named `BLASTO_AI_` followed by the hex value. The dashboard owner uses `BLASTO_AI_6f776e6572`. Service tokens have a separate service scope. Use individual Core user tokens for individual settings. A delegated user header cannot select a provider.

Store a JSON object with `provider`, `model` and `api_key`. Choose `anthropic`, `openai` (optional full HTTPS chat completions `endpoint`), `workers_ai` (also set `account_id`) or `local` (full OpenAI-compatible `endpoint`, optional key). Use a trusted address reachable from Core. Reserve plain HTTP for private local connections. Reload the deployment after changes and remove the secret when deprovisioning an account. Keep secret values out of source control.
