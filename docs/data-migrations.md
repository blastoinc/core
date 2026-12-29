# Data migrations on deploy

This is the shared plan for moving and changing stored data when Blasto is deployed. It covers Blasto Core, Vibe, Bots, Pulse, Admin and Command Center. It is the target for every service. [Blasto component updates and recovery](component-updates.md) describes the adapter that Core uses to run a rollout.

## Rules

1. **Keep a ledger.** Each service records every applied migration in its own storage with an id, a checksum of the migration, the time and the result. If the id exists with the same checksum, skip it. If the checksum differs, stop and report it.
2. **Only add.** Add tables, columns, documents and optional fields. Do not rename or remove anything the previous release still reads.
3. **Make reruns safe.** A migration can stop halfway and run again with the same result. Allow only one run at a time for each service.
4. **Never delete source data in the release that copies it.** Removal is a separate, later release.
5. **Back up first.** Take a snapshot before migrating. Keep it at least until the new version is healthy.
6. **Protect private data.** Keep each user's records under that user. Do not copy credentials between services or write them to logs.

## On each deploy

1. Take the backup or snapshot and check that it can be read.
2. Start the new version. It compares its migrations with the ledger and runs the missing ones in order, without a manual step.
3. Verify with counts. Compare source records with records imported, updated, skipped and missing. Record the counts and any errors with the run.
4. If the counts do not match or a step fails, keep the old reader, report the error and retry later.
5. Mark the version healthy only after its migrations and health checks pass.

## Moving data between services

Use the authenticated API of the service that owns the data. Never read another service's database. The same copy then works on D1, Hyperdrive with MySQL, Durable Object storage and local SQLite, and the owner's access rules still apply.

- Keep the source id on every copied record. Do not create new ids.
- Store a version for each source record, such as a revision number or a hash of its content.
- Skip a record when its source version has not changed. This makes reruns cheap and keeps newer edits in the target.
- If both sides changed, keep the edit in the target and report the conflict, unless the source is still the owner of that record.
- If a record is no longer in the source, mark it as missing with a date. Do not delete it. Mark records only after a complete, successful listing.
- Save records and their ledger entries together, so a crash cannot leave one without the other.

## Switching and cleaning up

1. Copy the data while the old owner keeps serving it.
2. Verify the counts and check a few records by hand.
3. Point readers to the new owner. Keep the old APIs for clients that have not updated.
4. Wait for a retention period, at least one full release and never shorter than the backup retention period.
5. Remove the old data in a later release, after a new backup.

## Rolling back

The source data is still there, so there are two choices.

- **Point readers back** to the old owner. Prefer this when only the new reader is broken.
- **Restore the snapshot** when a migration damaged data in its own service. Changes made after the snapshot can be lost, so export them first if they matter.

Fix the migration, give it a new id and run it again. Do not edit a migration that has already been applied.

## Core direct storage on D1 or MySQL

The Core Worker is moving from its Durable Object to its own tables on D1 or on MySQL 8 through Hyperdrive. This follows [the database contract](../spec/database.blasto.blastospec). The tables and the storage layer are in place. The Worker serves from the Durable Object unless `BLASTO_SERVE_FROM` says otherwise, so applying the schema changes nothing for users yet.

**The schema.** `migrations/d1/001_direct.sql` and `migrations/mysql/001_direct.sql` create the same 54 `core_` tables. Both only add tables and can run again safely.

- **D1.** Set `"migrations_dir": "../migrations/d1"` on the `DB` binding in `cloudflare/wrangler.jsonc`. From `cloudflare/`, run `npx wrangler d1 migrations apply core --remote`. The storage tables from earlier releases are now `0000_storage.sql` in the same directory. Wrangler runs that file once more under its new name, which changes nothing.
- **MySQL 8.** Run `mysql --host=HOST --user=USER --password core < migrations/mysql/001_direct.sql`. The tables need MySQL 8.0.19 or later. Set `transaction_isolation = READ-COMMITTED` on the server, because Hyperdrive resets session settings between transactions. Turn caching off in the Hyperdrive configuration.

In database mode, Core records a component update lease or Core deployment before calling its adapter. The minute clock recovers expired component leases. Workspace commands are recorded as running before dispatch. A workspace command with an unknown outcome remains recorded for inspection.

**One database.** `BLASTO_DATABASE` selects `hyperdrive_mysql` or `d1`. Core never falls back to the other one. A missing binding or an unreachable database answers 503 with `Retry-After`.

**What moves where.** `cloudflare/src/db/legacy.ts` turns everything the Durable Object stored into rows, and a rule in `cloudflare/blasto/storage.blasto` names the table for each piece. The move stops at any field, key or table it does not know, so nothing is dropped without notice. It also stops at a record it cannot read and at text too long for its MySQL column, such as a task ID over 191 characters, on both databases and before anything is written. It can stop and continue, and it reads every row back afterwards.

**Reading it back.** `cloudflare/src/db/unit.ts` uses the same mapping in reverse. A request loads only the parts of the state it needs, and writes back only the rows that changed. D1 groups its reads into batches. MySQL reads in order on the request's connection at READ COMMITTED. A row that another request changed in the meantime fails the whole write, so the request starts again from fresh data. This part is built and tested on both databases. The fleet logic now reaches its state through one interface, `cloudflare/src/fleet_state.ts`, with the Durable Object behind it today and a request's own state behind it next. Its first methods are tested on both databases. The routes move onto it in a later change.

**The move, in two releases.**

1. Freeze the Durable Object, copy its data to the selected database, check it and serve from the database. The frozen Durable Object stays as the way back.
2. After the retention period, a verified new backup and operator approval, a later release can remove the `CORE_STATE` binding from standard database deployments. Keep `ForemanState` available to managed Cloud workspaces, which still use it as their coordinator. Deleting the class permanently removes its Cloudflare data and requires those workspaces to migrate first.

**Running the first step.** The copy and the check are ready. Serving from the database covers only the first routes (see below), so for now run this only to rehearse the move, and thaw Core afterwards.

1. Apply the migrations of the selected database and deploy the Worker with `BLASTO_DATABASE` set.
2. Set the Worker secret `CORE_MIGRATION_SECRET` to a random value of 32 characters or more. Without it the migration routes do not exist.
3. Bind an object store as `STORAGE_BUCKET` for the backup.
4. See what would move. Nothing is written and Core keeps running:

   ```sh
   CORE_MIGRATION_SECRET=... node scripts/migrate-to-mysql.mjs --url https://core.example --target mysql --dry-run
   ```

5. Run the move. Use `--target d1` for D1:

   ```sh
   CORE_MIGRATION_SECRET=... node scripts/migrate-to-mysql.mjs --url https://core.example --target mysql
   ```

   The script freezes Core, waits for open requests and a running alarm, writes the backup, copies the rows and reads every row back. While Core is frozen, every other request gets `503` with `Retry-After: 30`.
6. If it stops, run it again with `--resume`. To check again without copying, use `--verify`. The script trusts its state file only for the freeze it was written in. After `--unfreeze` and a new freeze it copies from the start and writes the backup again.
7. If the Durable Object still owns every write, `--unfreeze` resumes service there. Once the database has accepted a write, use the reverse procedure below to restore those writes before switching back.

**Restoring the original Durable Object.** Use the same migration secret and `--target` you used for the forward copy. The original Durable Object must still hold the verified forward freeze. The freeze drains admitted requests, queued deliveries and scheduled tasks together. New deliveries retry while the gate is closed. Check the identity and current reverse freeze state without writing with `--reverse --dry-run`.

```sh
CORE_MIGRATION_SECRET=... node scripts/migrate-to-mysql.mjs --url https://core.example --target mysql --reverse
```

The command drains database activity and verifies that both freezes still refer to the same move. It merges terminal archived jobs and events into the legacy queues, checks the row counts and contents, and encrypts the manifest and pages using AES-256-GCM with a key derived from the migration secret. Old checkpoint text, unowned records and split parts retain their original values. Records that the retained Durable Object cannot serve, such as processed telemetry, are kept in encrypted sidecar pages. Unknown tables, conflicting job keys and unfinished durable work block the copy. A request or delivery whose outcome is uncertain retains its activity ticket and prevents the freeze from completing.

The Durable Object stages each page and its receipt together and keeps both across restarts. It verifies every staged page before replacing managed SQLite rows and object and license keys in one transaction with the applied receipt. Both stores stay frozen after the copy. An interrupted attempt can continue with `--reverse --resume`. Use `--reverse --verify` to check the staged plan again. Once the applied receipt is verified and the return to service is approved, deploy the previous Durable Object-serving release and run `--unfreeze` there.

The target accepts restricted staging, verification and application requests through the migration secret. Each request names the exact forward freeze, direct-store freeze and selected database. The target checks the direct-store freeze again before recording a page, verification or application. The request reader caps streamed bytes before it parses a payload.

**Serving from the database.** A check that passes from the first row to the last leaves a mark in the database: the `core_meta` row `moved`, with the time of the freeze. The script says so when the mark was not written, which happens when the database holds rows the move did not write. A copy, a new check and `--unfreeze` remove the mark.

Set the Worker variable `BLASTO_SERVE_FROM` to `database` to answer from the database. Core then checks three things: the variable, the mark, and that the Durable Object is still frozen by the same freeze. If one of them fails, every request answers `503` with `{"error":"storage_unavailable"}`. Core never switches back by itself. The correct procedure for going back depends on which store last accepted writes. A Worker that was serving the database checks again every 30 seconds, so it stops within half a minute of a thaw.

Keep this setting off in production until the full migration is ready. Database mode serves worker and job routes, Core browser and GitHub sign-in, account recovery, accounts and access settings, MFA, QR, OpenID Connect, broker sign-in, dashboard data, sync heartbeats and the event stream. The compiled route audit covers implemented Worker API routes, including project and fleet changes, sync commands, mail, context, licensing and tenant settings. Unmapped routes answer `503`. The steps of the move work in both modes.


In database mode, `GET /api/state` and `GET /api/workers` accept an optional `limit` from 1 to 100. Follow the `Link` response header for the next page. The state page limits jobs, and its counts describe those jobs. Requests without pagination parameters get the full response. Authorized event streams reconnect after 55 seconds. Job waits use the existing `after` revision and `wait` parameters.

Local connector catalogs, accounts, GitHub status, version-control bindings and AI settings use the database in this mode. GitHub repository lists are fresh for five minutes per user and selected connection. When a list expires, Core serves it while one refresh runs under a 60-second lease. Creating a repository or editing saved connections invalidates the affected cache.

Email and the renewal of OAuth tokens no longer happen inside the request. Core writes them to the `core_outbox` table together with the change they follow, and does them right after. If one fails, the cron trigger tries it again a minute later, up to five times. After that the row stays in the table with the status `dead`, for you to look at. An email can arrive twice if Core stops right after sending it.

Connections OAuth retains in-flight consent across the move. The callback page checks its state cookie and continues with a POST. That POST spends the pending record before sending the code to the provider, so two database Workers cannot send it twice.

Connector Hub OAuth keeps its own in-flight consent in the encrypted connector record. Its authenticated callback spends that state before exchange and retains the browser redirect or JSON response for the requested method.

Hub provider reads and actions use their saved account and Trust approval when the database serves Core. The approval commits before the call. A per-account lease serializes refresh and revoke with provider operations and the GitHub renewal outbox.

Shared connector actions commit the request to the connector owner's history, then recheck the live recipient, grant and saved account before the provider call. If the grant is revoked during the call, Core refuses the result.

1Password status, vault and item listings read the owner's encrypted workspace settings from the database. The service rechecks access and configuration after the provider responds. Item listings expose the same metadata and password and OTP presence flags as before.

Blasto Pulse and Blasto Command Center can use `POST /api/v1/ai/route` in database mode. Each provider attempt has its own committed Trust usage reservation. Core saves observed usage after the call and rechecks the caller before returning the result.

Worker model requests through `POST /api/nodes/ai-chat` and `POST /api/nodes/workers-ai` also reserve usage in the database before contacting a provider. The reservation checks the current worker token, node and any active job lease. If that lease ends during the call, the completed usage belongs to the job owner and the reply is refused.

Database mode supports model-server registration and lets workers reserve and release capacity. The server revision guards each reservation and release, so concurrent Workers share the configured capacity.

Core encrypts new outbox payloads before saving them and reads existing rows queued before encryption. It uses the first configured key in this order, `BLASTO_MASTER_KEY`, `CORE_SECRET_KEY`, `FOREMAN_SECRET_KEY`, `BLASTO_CONNECTOR_KEY`. Without a deployment key, it uses the local vault key saved with Core's credentials.

Sign-out revokes the session and its grants before Core sends back-channel logout to registered apps. The next introspection reads the session directly from the selected database and sees the revocation.
The database telemetry repository gives each authenticated user 20 uploads per ten-second window in `core_rate_limits`. It stores only normalized, redacted events and occurrence counts in `core_telemetry`. Intake changes, the batch and its counter can commit in the same database write.

Core keeps file and checkpoint data scoped to the authenticated account or the current worker lease. The storage settings API reports the selected database and can probe the selected object store. Binary intake attachments are staged with the intake record and delivered to the bound object store by the outbox. A transient object-store error leaves the same attachment available for retry.

Optional Cloudflare Queue bindings wake the outbox after commit by sending a row ID. Consumers use the database leases to handle repeated deliveries and send exhausted work to the matching dead-letter queue. Cron still finds pending rows when a publish fails or queues are absent. Create the queues and dead-letter queues before enabling their bindings.

The Worker now has a cron trigger that runs every minute. While the Durable Object serves, it does nothing. When the database serves, it gives back the jobs of workers that stopped reporting, removes the live text of jobs nobody runs any more and republishes eligible outbox work. Optional Cloudflare Queues carry only outbox IDs. The telemetry queue takes intake attachment follow-up work after the response, and the jobs queue takes other work. Without a binding, Core processes that queue's rows through the database outbox.

Scheduled task routes use the same API and permission checks on both stores. The minute trigger looks up due schedules by deadline when the verified database serves Core. Each run records its history, queues its job and advances the deadline in one commit.

When the verified database serves Core, an hourly trigger moves up to 25 completed or stopped jobs older than seven days. It keeps their events, dependencies and split records under the original job IDs. Jobs imported without a recorded finish or update time stay in the live table until Core has recorded a time for them. The job API still serves archived results and events with the same access checks.

Browser streams check their viewer access and reload the session on each frame. Remote desktop frames have a one-minute lifetime. Emergency stops write synced worker commands together with the policy and lease changes. Workspace execution sends the command to its executor only after Core records it as running.

If you run Cloudflare Containers, keep the existing ContainerWorker binding and migration history. Core commits the node and its pending launch before addressing the container by node ID. A successful launch removes the encrypted join token from the database. Revoking the node disables its token before Core asks its container to stop. The outbox retries interrupted or failed operations.

**The backup.** The files are under `cutover/<Durable Object ID>/<freeze time>/` in the object store. `manifest.json` lists them, with the rows and SHA-256 of every table. Each export writes its files into a folder of its own and replaces `manifest.json` last, so an export that fails leaves the one before it readable. Files that `manifest.json` no longer lists belong to an earlier export and can be deleted. The table `cutover_live` holds what was only in memory at the freeze: the text agents were writing and the last report of each sync worker. Each file holds lines of JSON and is encrypted with AES-256-GCM. Its first 12 bytes are the nonce. The key is derived from the migration secret with HKDF-SHA-256, the salt in the manifest and the label `blasto-core-cutover-backup`. Keep the secret for as long as you keep the backup.

The forward copy includes `foreman_checkpoints` from the previous database. Current checkpoints keep their owner and payload when the backend changes. Older records are preserved without assigning an owner when the original table has none. Checkpoint history is included in the encrypted backup manifest.

## Local database load test

Run the load test from `cloudflare` after the migrated routes are integrated. It creates a local Durable Object, copies more than 5.44 MiB of synthetic state, adds 10,000 archived jobs and runs 100 clients for five minutes per database. The test logs latency and HTTP status counts for introspection, job reads, heartbeats and telemetry. A separate fixture checks that 50 workers claim 200 jobs once while respecting worker and project limits. Another overlaps submission, heartbeat, completion, revocation and lease recovery, then checks that the previous workers cannot complete reassigned jobs. The test deletes fixture data. Use a disposable MySQL schema. A passing run requires zero unexpected responses and p95 below 200 ms for introspection and 300 ms for job reads on each engine.

```sh
CORE_DIRECT_LOAD=1 node --import ./test/fixtures/miniflare_hyperdrive.mjs --test --test-force-exit test/direct_load.test.mjs
```

Set `MYSQL_TEST_URL` to a loopback MySQL 8 test schema configured for READ COMMITTED to include both database engines. The mixed test waits up to 30 seconds after the last response for reverse-migration activity tickets to drain. A retained ticket fails the test.

To measure the local Worker and database overhead separately, run the single-query control with the same disposable schema. It uses 100 clients over loopback, warms up for two seconds and samples `SELECT 1` for 15 seconds per engine. This diagnostic has no latency gate. Keep its results separate from the five-minute workload.

```sh
CORE_DIRECT_LOAD_CONTROL=1 node --import ./test/fixtures/miniflare_hyperdrive.mjs --test --test-force-exit --test-name-pattern 'single-query control' test/direct_load.test.mjs
```

## Core to Vibe coding data

Projects and coding are in Blasto Vibe for users. Core still runs the jobs and stays the source for these records. Vibe keeps its own copy.

| Data | Core API |
| --- | --- |
| Projects | `GET /api/projects` |
| Jobs and review records | `GET /api/state?project=<id>` |
| Activity, patch, report and plan of finished jobs | `GET /api/jobs/<id>?project=<id>` |
| Shares of a project | `GET /api/projects/<id>/shares` |
| Projects shared with the user | `GET /api/projects/shared` |
| Schedules | `GET /api/v1/schedules` |
| Project roles of users | `GET /api/users` |

**Before the deploy.** Deploy Core first, then Vibe. Set `CORE_URL` in Vibe and give each verified account its own Core token in `VIBE_CORE_USER_TOKENS`. Accounts without a token are not copied. Back up both services.

**The copy.** It starts with the first coding request after Vibe starts and handles each account separately. The owner can run it again with **Copy from Blasto Core now** or `POST /api/coding/migrate`. After errors, Vibe waits at least five minutes before the next automatic attempt.

**The ledger.** For each record Vibe stores the source, a hash of the content as its source version, the import time and, when needed, the date it went missing. Unchanged records are skipped. When a record changes in Core, the copy is updated, because Core still owns it. Each run stores the migration version, errors and counts of imported, updated, skipped and missing records. This copy uses a numbered version instead of a migration checksum.

**Check the result.** The run should have no errors. For each account, compare the number of projects, jobs and schedules in Core with the records in Vibe. A second run with no new work should report only skipped records.

**Known limits**

- Each user copies only what Core lets that user read. Shares need permission to manage the project, and the user list needs permission to manage users. Vibe skips these lists when Core refuses them.
- A person who only has a project share, without a project role in Core, gets the shared project record but not its jobs. This matches their current access in Core.
- Vibe saves the details of finished jobs up to 1 MB per job and 8 MB in total. Larger details stay in Core.
- Schedule run history stays in Core. Vibe reads it live.

**Rollback.** Core does not delete or rewrite these records for the copy, and its APIs are unchanged. Return Vibe to its previous version or restore its snapshot. Jobs, schedules and workers keep running in Core. The Core screens for this data are gone, so also return Core to its previous version if people need them.

**Cleanup.** Do not remove these records from Core while Core is the job engine. If Vibe takes over the engine later, follow the steps in [Switching and cleaning up](#switching-and-cleaning-up).
