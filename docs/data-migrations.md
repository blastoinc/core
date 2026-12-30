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

## Where Core keeps its data on Cloudflare

On Cloudflare, Core keeps its queues, leases, settings and accounts in the SQLite storage of one Durable Object, `ForemanState`. The database chosen with `BLASTO_DATABASE` keeps only conversation checkpoints, in the table `foreman_checkpoints`. Core does not copy its other data to D1 or MySQL.

**Recovery.** Cloudflare can restore the SQLite storage of a Durable Object to any point in the past 30 days. This replaces everything stored in the object, so later changes are lost. It works in place on the same object and is not a copy somewhere else. It needs a small script in the Worker, and Core has no button for it. See [Cloudflare's point-in-time recovery](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api). To keep a copy outside the object, [export its database](https://developers.cloudflare.com/durable-objects/observability/export-database/) with the Worker name, the class `ForemanState` and the object name `default`. The file holds accounts and keys, so store it as you would a password.

**Archive of finished work.** Every request loads one document with queues, settings and trust records. To keep it small, Core moves two things into tables of the same SQLite storage: the patch, activity and reply of finished jobs (`job_archive`) and all but the newest audit rows of each user (`audit_archive`). Core reads them only when a request needs them, and every API answers as before. Recovery and exports of the Durable Object include both tables.

- **Migration.** It needs no manual step. The first change after the deploy sets the alarm, and each alarm moves about 4 million characters until nothing is left. Each batch is one transaction together with the document, so a crash leaves the state from before or after that batch. The document itself records what has moved, so this move has no entry in a separate ledger.
- **Going back to an earlier Worker.** Nothing is deleted, but the earlier Worker cannot read the archive. A finished job then shows an empty patch and one activity entry that says where the rest is. The audit list and export hold only the newest rows, and the oldest entry is a notice with the number of archived rows. An archived change cannot be undone there. Blasto Vibe may copy the shortened details of a job, and it copies the full ones again after the next update.
- **Updating again.** Everything is back. Jobs that ran again in the meantime keep their new result, and new audit rows follow the archived ones.
- **Going back for good.** Restore the Durable Object to a time before the move, as described under Recovery. Later changes are lost.

**Older installs.** Earlier Workers also wrote copies to `foreman_state` and `foreman_health`. Core no longer reads or writes these tables and never deletes them. `migrations/d1/0000_storage.sql` still creates them, because an applied migration must not change.

**Self-hosted Core.** The Python server keeps its data in `fleet.json` and also saves fleet and health snapshots to the selected database.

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
