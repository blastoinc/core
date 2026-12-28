-- Direct storage for Blasto Core on Cloudflare D1. Keep in step with migrations/mysql/001_direct.sql.
-- Identifiers and JSON are TEXT, timestamps are INTEGER epoch milliseconds.
CREATE TABLE IF NOT EXISTS core_meta (
  k TEXT NOT NULL PRIMARY KEY,
  v TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS core_tenants (
  id TEXT NOT NULL PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  data TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS core_users (
  id TEXT NOT NULL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  username TEXT,
  email TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  data TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_users_tenant_id ON core_users (tenant_id);
CREATE INDEX IF NOT EXISTS ix_users_username ON core_users (username);
CREATE INDEX IF NOT EXISTS ix_users_email ON core_users (email);
CREATE TABLE IF NOT EXISTS core_owner (
  id INTEGER NOT NULL PRIMARY KEY CONSTRAINT core_owner_id CHECK (id = 1),
  data TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS core_projects (
  id TEXT NOT NULL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  data TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_projects_tenant_id_owner_user_id ON core_projects (tenant_id, owner_user_id);
CREATE TABLE IF NOT EXISTS core_project_shares (
  project_id TEXT NOT NULL,
  subject TEXT NOT NULL,
  role TEXT NOT NULL,
  data TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, subject)
);
CREATE INDEX IF NOT EXISTS ix_project_shares_subject ON core_project_shares (subject);
CREATE TABLE IF NOT EXISTS core_nodes (
  id TEXT NOT NULL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  role TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0,
  health TEXT,
  drained INTEGER NOT NULL DEFAULT 0,
  last_heartbeat INTEGER,
  data TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_nodes_revoked_last_heartbeat ON core_nodes (revoked, last_heartbeat);
CREATE INDEX IF NOT EXISTS ix_nodes_tenant_id_role ON core_nodes (tenant_id, role);
CREATE TABLE IF NOT EXISTS core_node_live (
  node_id TEXT NOT NULL PRIMARY KEY,
  last_heartbeat INTEGER NOT NULL,
  data TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_node_live_last_heartbeat ON core_node_live (last_heartbeat);
CREATE TABLE IF NOT EXISTS core_node_tokens (
  id TEXT NOT NULL PRIMARY KEY,
  node_id TEXT,
  owner_user_id TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  data TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_node_tokens_node_id ON core_node_tokens (node_id);
CREATE INDEX IF NOT EXISTS ix_node_tokens_token_hash ON core_node_tokens (token_hash);
CREATE TABLE IF NOT EXISTS core_jobs (
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  status TEXT NOT NULL,
  node_id TEXT,
  lease_id TEXT,
  lease_expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER,
  revision INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL,
  PRIMARY KEY (project_id, task_id)
);
CREATE INDEX IF NOT EXISTS ix_jobs_status_created_at ON core_jobs (status, created_at);
CREATE INDEX IF NOT EXISTS ix_jobs_project_id_status_created_at ON core_jobs (project_id, status, created_at);
CREATE INDEX IF NOT EXISTS ix_jobs_task_id ON core_jobs (task_id);
CREATE INDEX IF NOT EXISTS ix_jobs_node_id_status ON core_jobs (node_id, status);
CREATE INDEX IF NOT EXISTS ix_jobs_status_lease_expires_at ON core_jobs (status, lease_expires_at);
CREATE INDEX IF NOT EXISTS ix_jobs_owner_user_id_updated_at ON core_jobs (owner_user_id, updated_at);
CREATE INDEX IF NOT EXISTS ix_jobs_lease_id ON core_jobs (lease_id);
CREATE TABLE IF NOT EXISTS core_job_dependencies (
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  depends_on TEXT NOT NULL,
  PRIMARY KEY (project_id, task_id, depends_on)
);
CREATE INDEX IF NOT EXISTS ix_job_dependencies_project_id_depends_on ON core_job_dependencies (project_id, depends_on);
CREATE TABLE IF NOT EXISTS core_job_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  lease_id TEXT,
  event_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  data TEXT NOT NULL,
  CONSTRAINT uq_job_events_project_id_task_id_event_key UNIQUE (project_id, task_id, event_key)
);
CREATE INDEX IF NOT EXISTS ix_job_events_project_id_task_id_id ON core_job_events (project_id, task_id, id);
CREATE TABLE IF NOT EXISTS core_job_live (
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  lease_id TEXT NOT NULL,
  partial TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, task_id)
);
CREATE INDEX IF NOT EXISTS ix_job_live_updated_at ON core_job_live (updated_at);
CREATE TABLE IF NOT EXISTS core_job_archive (
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  status TEXT NOT NULL,
  node_id TEXT,
  lease_id TEXT,
  lease_expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER,
  revision INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL,
  archived_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, task_id)
);
CREATE INDEX IF NOT EXISTS ix_job_archive_task_id ON core_job_archive (task_id);
CREATE INDEX IF NOT EXISTS ix_job_archive_owner_user_id_finished_at ON core_job_archive (owner_user_id, finished_at);
CREATE INDEX IF NOT EXISTS ix_job_archive_archived_at ON core_job_archive (archived_at);
CREATE TABLE IF NOT EXISTS core_job_tombstones (
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (project_id, task_id)
);
CREATE INDEX IF NOT EXISTS ix_job_tombstones_task_id ON core_job_tombstones (task_id);
CREATE INDEX IF NOT EXISTS ix_job_tombstones_expires_at ON core_job_tombstones (expires_at);
CREATE TABLE IF NOT EXISTS core_sync_workers (
  id TEXT NOT NULL PRIMARY KEY,
  seen TEXT NOT NULL,
  data TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_sync_workers_seen ON core_sync_workers (seen);
CREATE TABLE IF NOT EXISTS core_sync_jobs (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL,
  worker_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  data TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_sync_jobs_worker_id ON core_sync_jobs (worker_id);
CREATE INDEX IF NOT EXISTS ix_sync_jobs_project_id ON core_sync_jobs (project_id);
CREATE TABLE IF NOT EXISTS core_sync_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_sync_events_job_id_id ON core_sync_events (job_id, id);
CREATE TABLE IF NOT EXISTS core_worker_commands (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL,
  worker_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  data TEXT NOT NULL,
  CONSTRAINT uq_worker_commands_id UNIQUE (id)
);
CREATE INDEX IF NOT EXISTS ix_worker_commands_worker_id_kind_seq ON core_worker_commands (worker_id, kind, seq);
CREATE TABLE IF NOT EXISTS core_sessions (
  sid TEXT NOT NULL PRIMARY KEY,
  user_id TEXT NOT NULL,
  sso_key TEXT,
  expires_at INTEGER NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_sessions_user_id ON core_sessions (user_id);
CREATE INDEX IF NOT EXISTS ix_sessions_sso_key ON core_sessions (sso_key);
CREATE INDEX IF NOT EXISTS ix_sessions_expires_at ON core_sessions (expires_at);
CREATE TABLE IF NOT EXISTS core_api_tokens (
  token_hash TEXT NOT NULL PRIMARY KEY,
  user_id TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_api_tokens_user_id ON core_api_tokens (user_id);
CREATE TABLE IF NOT EXISTS core_oidc_clients (
  client_id TEXT NOT NULL PRIMARY KEY,
  data TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS core_oidc_grants (
  kind TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  sid TEXT NOT NULL,
  client_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (kind, token_hash)
);
CREATE INDEX IF NOT EXISTS ix_oidc_grants_sid ON core_oidc_grants (sid);
CREATE INDEX IF NOT EXISTS ix_oidc_grants_expires_at ON core_oidc_grants (expires_at);
CREATE TABLE IF NOT EXISTS core_auth_flows (
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  user_id TEXT,
  expires_at INTEGER,
  data TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (kind, id)
);
CREATE INDEX IF NOT EXISTS ix_auth_flows_expires_at ON core_auth_flows (expires_at);
CREATE INDEX IF NOT EXISTS ix_auth_flows_user_id_kind ON core_auth_flows (user_id, kind);
CREATE TABLE IF NOT EXISTS core_sso_links (
  id TEXT NOT NULL PRIMARY KEY,
  user_id TEXT NOT NULL,
  data TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_sso_links_user_id ON core_sso_links (user_id);
CREATE TABLE IF NOT EXISTS core_secrets (
  key_hash TEXT NOT NULL PRIMARY KEY,
  original_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  owner_user_id TEXT,
  value TEXT NOT NULL,
  expires_at INTEGER,
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_secrets_kind_owner_user_id ON core_secrets (kind, owner_user_id);
CREATE INDEX IF NOT EXISTS ix_secrets_expires_at ON core_secrets (expires_at);
CREATE TABLE IF NOT EXISTS core_settings (
  scope TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  k TEXT NOT NULL,
  value TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope, owner_id, k)
);
CREATE TABLE IF NOT EXISTS core_trust (
  user_id TEXT NOT NULL PRIMARY KEY,
  data TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS core_trust_leases (
  id TEXT NOT NULL PRIMARY KEY,
  user_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  expires_at INTEGER,
  revoked INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT uq_trust_leases_digest UNIQUE (digest)
);
CREATE INDEX IF NOT EXISTS ix_trust_leases_user_id ON core_trust_leases (user_id);
CREATE TABLE IF NOT EXISTS core_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_audit_user_id_kind_id ON core_audit (user_id, kind, id);
CREATE TABLE IF NOT EXISTS core_schedules (
  id TEXT NOT NULL PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  status TEXT NOT NULL,
  next_run_at INTEGER,
  lease_owner TEXT,
  lease_until INTEGER,
  data TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_schedules_status_next_run_at ON core_schedules (status, next_run_at);
CREATE TABLE IF NOT EXISTS core_schedule_runs (
  schedule_id TEXT NOT NULL,
  run_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (schedule_id, run_key)
);
CREATE TABLE IF NOT EXISTS core_workspaces (
  id TEXT NOT NULL PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  home_node_id TEXT,
  data TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS core_reservations (
  id TEXT NOT NULL PRIMARY KEY,
  server_id TEXT NOT NULL,
  worker_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  data TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_reservations_expires_at ON core_reservations (expires_at);
CREATE INDEX IF NOT EXISTS ix_reservations_worker_id ON core_reservations (worker_id);
CREATE INDEX IF NOT EXISTS ix_reservations_server_id ON core_reservations (server_id);
CREATE TABLE IF NOT EXISTS core_checkpoints (
  id TEXT NOT NULL PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  object_key TEXT,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_checkpoints_owner_user_id_scope_id_created_at ON core_checkpoints (owner_user_id, scope_id, created_at);
CREATE TABLE IF NOT EXISTS core_checkpoint_heads (
  owner_user_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  checkpoint_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (owner_user_id, scope_id)
);
CREATE TABLE IF NOT EXISTS core_objects (
  object_key TEXT NOT NULL PRIMARY KEY,
  backend TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS core_intake (
  owner_user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  data TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (owner_user_id, kind, id)
);
CREATE INDEX IF NOT EXISTS ix_intake_owner_user_id_kind_created_at ON core_intake (owner_user_id, kind, created_at);
CREATE TABLE IF NOT EXISTS core_telemetry (
  id TEXT NOT NULL PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  status TEXT NOT NULL,
  lease_owner TEXT,
  lease_until INTEGER,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_telemetry_status_received_at ON core_telemetry (status, received_at);
CREATE TABLE IF NOT EXISTS core_rate_limits (
  bucket TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (bucket, window_start)
);
CREATE INDEX IF NOT EXISTS ix_rate_limits_window_start ON core_rate_limits (window_start);
CREATE TABLE IF NOT EXISTS core_github_repos (
  owner_user_id TEXT NOT NULL,
  connection_key TEXT NOT NULL,
  full_name TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (owner_user_id, connection_key, full_name)
);
CREATE TABLE IF NOT EXISTS core_github_cache (
  owner_user_id TEXT NOT NULL,
  connection_key TEXT NOT NULL,
  fetched_at INTEGER,
  generation INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_until INTEGER,
  last_error TEXT,
  PRIMARY KEY (owner_user_id, connection_key)
);
CREATE TABLE IF NOT EXISTS core_licenses (
  tenant_id TEXT NOT NULL PRIMARY KEY,
  machine_hash TEXT,
  data TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS core_usage (
  tenant_id TEXT NOT NULL PRIMARY KEY,
  data TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS core_components (
  id TEXT NOT NULL PRIMARY KEY,
  expires_at INTEGER,
  data TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_components_expires_at ON core_components (expires_at);
CREATE TABLE IF NOT EXISTS core_recoveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  node_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_recoveries_created_at ON core_recoveries (created_at);
CREATE TABLE IF NOT EXISTS core_context (
  key_hash TEXT NOT NULL PRIMARY KEY,
  original_key TEXT NOT NULL,
  owner_user_id TEXT,
  expires_at INTEGER,
  data TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_context_expires_at ON core_context (expires_at);
CREATE TABLE IF NOT EXISTS core_object_chunks (
  object_hash TEXT NOT NULL,
  part INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (object_hash, part)
);
CREATE TABLE IF NOT EXISTS core_remote_frames (
  session_id TEXT NOT NULL PRIMARY KEY,
  seq INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_remote_frames_updated_at ON core_remote_frames (updated_at);
CREATE TABLE IF NOT EXISTS core_containers (
  node_id TEXT NOT NULL PRIMARY KEY,
  status TEXT NOT NULL,
  lease_owner TEXT,
  lease_until INTEGER,
  updated_at INTEGER NOT NULL,
  last_error TEXT,
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_containers_status_updated_at ON core_containers (status, updated_at);
CREATE TABLE IF NOT EXISTS core_outbox (
  id TEXT NOT NULL PRIMARY KEY,
  topic TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  status TEXT NOT NULL,
  due_at INTEGER NOT NULL,
  lease_owner TEXT,
  lease_until INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  payload TEXT NOT NULL,
  CONSTRAINT uq_outbox_dedupe_key UNIQUE (dedupe_key)
);
CREATE INDEX IF NOT EXISTS ix_outbox_status_due_at ON core_outbox (status, due_at);
CREATE TABLE IF NOT EXISTS core_changes (
  project_id TEXT NOT NULL PRIMARY KEY,
  revision INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS core_locks (
  name TEXT NOT NULL PRIMARY KEY,
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS core_tx_guard (
  id INTEGER NOT NULL PRIMARY KEY,
  ok INTEGER NOT NULL CONSTRAINT core_tx_guard_ok CHECK (ok = 1)
);
