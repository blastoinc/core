# Blasto component updates and recovery

Open **Settings → Updates, Migrations & Recovery** as an administrator. **Create Snapshot** saves a version manifest and asks each configured adapter for a durable backup. **Start Safe Rollout** creates its own snapshot before updating. **Rollback / Recover** restores the selected snapshot for one component or the entire rollout. Restoration can discard data written since the snapshot.

## Configure a deployment adapter

Set `BLASTO_UPDATE_ADAPTERS` as a JSON environment variable on the Python server or a Worker secret. Use one control plane per deployment group. Python processes must share the same state directory and file locking. The Worker coordinates requests through its default Durable Object.

```json
{
  "core": {
    "url": "https://deploy.example.org/core",
    "token": "replace-with-a-service-token",
    "current_version": "1.0.0",
    "target_version": "1.1.0",
    "schema_version": 0,
    "migrations": []
  }
}
```

The adapter runs independently of the process being replaced. It owns deployment, the database, startup checks and backup storage. Use a dedicated URL for each component. The order is `core`, `admin`, `bots`, `vibe`, `pulse`, `worker_regular`, `worker_ai`. Entries without a URL are skipped. The version and schema settings initialize the journal. Keep the same adapter and backup store available for the lifetime of a snapshot.

The coordinator sends HTTPS requests with the configured bearer token. Every POST includes `component`, a unique rollout `lease` and an `expires` deadline in Unix seconds. Reject expired writes, fence old leases when restoration starts and cancel pending deployment work before restoring. Make retries idempotent, including restoration after an interrupted recovery. Each successful response must be JSON with `ok` set to true. Fail closed on any unsupported operation.

| Adapter route | Required behavior |
| --- | --- |
| POST /api/updates/snapshot | Persist the service state and DB backup. Return a private string `snapshot_id`. Include `version` and `schema_version` to verify the manifest against the live service. |
| POST /api/updates/preflight | Verify availability and compatibility of `target_version` without changing service state. |
| POST /api/updates/dry-run | Validate `migration` against an isolated schema. Return `backward_compatible` true only if the old release can still run. |
| POST /api/updates/migrate | Apply the validated migration transactionally. Record the version and checksum with the change and reject conflicting replays. |
| POST /api/updates/deploy | Install and start `target_version`. Wait for readiness before acknowledging. |
| GET /api/health | Return the running `version`, integer `schema_version`, `db_read_write` true after a successful database write and read, and the last service `heartbeat` in Unix seconds. |
| POST /api/updates/restore | Restore the backup identified by `snapshot_id` and the supplied `target_version` and `schema_version`. Honor `safe_mode`. Acknowledge only after verification. |

## Automation

Use administrator authentication for all control plane requests. Inspect `GET /api/updates/components`, `GET /api/recovery/snapshots` and `GET /api/recovery/status`. Backup handles stay in the journal.

- POST `/api/updates/rollout` with `{}` for configured targets. Optional fields include `component`, `targets` keyed by component, `target_version` for a common version, `migrations` keyed by component and `timeout_seconds` per step (default 60, maximum 900). Each migration has a consecutive integer `version`, `phase` of `expand` or `contract`, a `script` string and its lowercase UTF-8 SHA-256 hex `checksum`. Contracts also require explicit `backward_compatible` true. Use trusted release manifests. The adapter must independently authorize migrations.
- POST `/api/recovery/snapshots` with `{}` to make a snapshot. POST `/api/updates/rollback` or `/api/recovery/restore` with `snapshot_id` and optionally `component`. A component-only snapshot restores only that component.
- Have a supervisor POST `{"component":"core"}` to `/api/recovery/crash-report` once per boot failure, substituting the affected component. A startup crash during an update triggers immediate recovery. Otherwise three reports within five minutes trigger safe mode and restoration if a known good backup exists. Successful manual restoration clears safe mode.
- Check the response's `ok` field. A failed rollout records an incident even when automatic rollback succeeds. Inspect `restore_failed` for services needing intervention. HTTP 409 indicates lease contention. Set `BLASTO_ALERT_HOOK` to a non-secret notification destination identifier for incident metadata. Delivery is handled externally.
