-- Direct storage for Blasto Core on MySQL 8. Keep in step with migrations/d1/001_direct.sql.
-- Identifiers are VARCHAR(191), JSON is LONGTEXT, timestamps are BIGINT epoch milliseconds.
CREATE TABLE IF NOT EXISTS core_meta (
  k VARCHAR(191) NOT NULL PRIMARY KEY,
  v LONGTEXT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_tenants (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  name VARCHAR(255) NOT NULL DEFAULT '',
  data LONGTEXT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_users (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  tenant_id VARCHAR(191) NOT NULL,
  username VARCHAR(191),
  email VARCHAR(191),
  active INT NOT NULL DEFAULT 1,
  data LONGTEXT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 0,
  KEY ix_users_tenant_id (tenant_id),
  KEY ix_users_username (username),
  KEY ix_users_email (email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_owner (
  id INT NOT NULL PRIMARY KEY CONSTRAINT core_owner_id CHECK (id = 1),
  data LONGTEXT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_projects (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  tenant_id VARCHAR(191) NOT NULL,
  owner_user_id VARCHAR(191) NOT NULL,
  data LONGTEXT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 0,
  KEY ix_projects_tenant_id_owner_user_id (tenant_id, owner_user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_project_shares (
  project_id VARCHAR(191) NOT NULL,
  subject VARCHAR(320) NOT NULL,
  role VARCHAR(32) NOT NULL,
  data LONGTEXT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, subject),
  KEY ix_project_shares_subject (subject)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_nodes (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  tenant_id VARCHAR(191) NOT NULL,
  owner_user_id VARCHAR(191) NOT NULL,
  role VARCHAR(32) NOT NULL,
  revoked INT NOT NULL DEFAULT 0,
  health VARCHAR(32),
  drained INT NOT NULL DEFAULT 0,
  last_heartbeat BIGINT,
  data LONGTEXT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 0,
  KEY ix_nodes_revoked_last_heartbeat (revoked, last_heartbeat),
  KEY ix_nodes_tenant_id_role (tenant_id, role)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_node_live (
  node_id VARCHAR(191) NOT NULL PRIMARY KEY,
  last_heartbeat BIGINT NOT NULL,
  data LONGTEXT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 0,
  KEY ix_node_live_last_heartbeat (last_heartbeat)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_node_tokens (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  node_id VARCHAR(191),
  owner_user_id VARCHAR(191) NOT NULL,
  token_hash VARCHAR(128) NOT NULL,
  data LONGTEXT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 0,
  KEY ix_node_tokens_node_id (node_id),
  KEY ix_node_tokens_token_hash (token_hash)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_jobs (
  project_id VARCHAR(191) NOT NULL,
  task_id VARCHAR(191) NOT NULL,
  tenant_id VARCHAR(191) NOT NULL,
  owner_user_id VARCHAR(191) NOT NULL,
  status VARCHAR(32) NOT NULL,
  node_id VARCHAR(191),
  lease_id VARCHAR(191),
  lease_expires_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  finished_at BIGINT,
  revision BIGINT NOT NULL DEFAULT 0,
  data LONGTEXT NOT NULL,
  PRIMARY KEY (project_id, task_id),
  KEY ix_jobs_status_created_at (status, created_at),
  KEY ix_jobs_project_id_status_created_at (project_id, status, created_at),
  KEY ix_jobs_task_id (task_id),
  KEY ix_jobs_node_id_status (node_id, status),
  KEY ix_jobs_status_lease_expires_at (status, lease_expires_at),
  KEY ix_jobs_owner_user_id_updated_at (owner_user_id, updated_at),
  KEY ix_jobs_lease_id (lease_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_job_dependencies (
  project_id VARCHAR(191) NOT NULL,
  task_id VARCHAR(191) NOT NULL,
  depends_on VARCHAR(191) NOT NULL,
  PRIMARY KEY (project_id, task_id, depends_on),
  KEY ix_job_dependencies_project_id_depends_on (project_id, depends_on)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_job_events (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  project_id VARCHAR(191) NOT NULL,
  task_id VARCHAR(191) NOT NULL,
  lease_id VARCHAR(191),
  event_key VARCHAR(128) NOT NULL,
  created_at BIGINT NOT NULL,
  data LONGTEXT NOT NULL,
  CONSTRAINT uq_job_events_project_id_task_id_event_key UNIQUE (project_id, task_id, event_key),
  KEY ix_job_events_project_id_task_id_id (project_id, task_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_job_live (
  project_id VARCHAR(191) NOT NULL,
  task_id VARCHAR(191) NOT NULL,
  lease_id VARCHAR(191) NOT NULL,
  partial LONGTEXT NOT NULL,
  updated_at BIGINT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, task_id),
  KEY ix_job_live_updated_at (updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_job_archive (
  project_id VARCHAR(191) NOT NULL,
  task_id VARCHAR(191) NOT NULL,
  tenant_id VARCHAR(191) NOT NULL,
  owner_user_id VARCHAR(191) NOT NULL,
  status VARCHAR(32) NOT NULL,
  node_id VARCHAR(191),
  lease_id VARCHAR(191),
  lease_expires_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  finished_at BIGINT,
  revision BIGINT NOT NULL DEFAULT 0,
  data LONGTEXT NOT NULL,
  archived_at BIGINT NOT NULL,
  PRIMARY KEY (project_id, task_id),
  KEY ix_job_archive_task_id (task_id),
  KEY ix_job_archive_owner_user_id_finished_at (owner_user_id, finished_at),
  KEY ix_job_archive_archived_at (archived_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_job_tombstones (
  project_id VARCHAR(191) NOT NULL,
  task_id VARCHAR(191) NOT NULL,
  owner_user_id VARCHAR(191) NOT NULL,
  expires_at BIGINT NOT NULL,
  data LONGTEXT NOT NULL,
  PRIMARY KEY (project_id, task_id),
  KEY ix_job_tombstones_task_id (task_id),
  KEY ix_job_tombstones_expires_at (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_sync_workers (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  seen VARCHAR(64) NOT NULL,
  data LONGTEXT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 0,
  KEY ix_sync_workers_seen (seen)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_sync_jobs (
  id VARCHAR(383) NOT NULL PRIMARY KEY,
  project_id VARCHAR(191) NOT NULL,
  worker_id VARCHAR(191) NOT NULL,
  owner_user_id VARCHAR(191) NOT NULL,
  data LONGTEXT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 0,
  KEY ix_sync_jobs_worker_id (worker_id),
  KEY ix_sync_jobs_project_id (project_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_sync_events (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  job_id VARCHAR(383) NOT NULL,
  data LONGTEXT NOT NULL,
  KEY ix_sync_events_job_id_id (job_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_worker_commands (
  seq BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  id VARCHAR(191) NOT NULL,
  worker_id VARCHAR(191) NOT NULL,
  kind VARCHAR(32) NOT NULL,
  data LONGTEXT NOT NULL,
  CONSTRAINT uq_worker_commands_id UNIQUE (id),
  KEY ix_worker_commands_worker_id_kind_seq (worker_id, kind, seq)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_sessions (
  sid VARCHAR(191) NOT NULL PRIMARY KEY,
  user_id VARCHAR(191) NOT NULL,
  sso_key VARCHAR(191),
  expires_at BIGINT NOT NULL,
  revoked INT NOT NULL DEFAULT 0,
  data LONGTEXT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 0,
  KEY ix_sessions_user_id (user_id),
  KEY ix_sessions_sso_key (sso_key),
  KEY ix_sessions_expires_at (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_api_tokens (
  token_hash VARCHAR(128) NOT NULL PRIMARY KEY,
  user_id VARCHAR(191) NOT NULL,
  data LONGTEXT NOT NULL,
  KEY ix_api_tokens_user_id (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_oidc_clients (
  client_id VARCHAR(191) NOT NULL PRIMARY KEY,
  data LONGTEXT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_oidc_grants (
  kind VARCHAR(16) NOT NULL,
  token_hash VARCHAR(128) NOT NULL,
  sid VARCHAR(191) NOT NULL,
  client_id VARCHAR(191) NOT NULL,
  expires_at BIGINT NOT NULL,
  data LONGTEXT NOT NULL,
  PRIMARY KEY (kind, token_hash),
  KEY ix_oidc_grants_sid (sid),
  KEY ix_oidc_grants_expires_at (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_auth_flows (
  kind VARCHAR(32) NOT NULL,
  id VARCHAR(191) NOT NULL,
  user_id VARCHAR(191),
  expires_at BIGINT,
  data LONGTEXT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (kind, id),
  KEY ix_auth_flows_expires_at (expires_at),
  KEY ix_auth_flows_user_id_kind (user_id, kind)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_sso_links (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  user_id VARCHAR(191) NOT NULL,
  data LONGTEXT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 0,
  KEY ix_sso_links_user_id (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_secrets (
  key_hash CHAR(64) NOT NULL PRIMARY KEY,
  original_key LONGTEXT NOT NULL,
  kind VARCHAR(64) NOT NULL,
  owner_user_id VARCHAR(191),
  value LONGTEXT NOT NULL,
  expires_at BIGINT,
  revision BIGINT NOT NULL DEFAULT 0,
  KEY ix_secrets_kind_owner_user_id (kind, owner_user_id),
  KEY ix_secrets_expires_at (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_settings (
  scope VARCHAR(32) NOT NULL,
  owner_id VARCHAR(191) NOT NULL,
  k VARCHAR(191) NOT NULL,
  value LONGTEXT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (scope, owner_id, k)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_trust (
  user_id VARCHAR(191) NOT NULL PRIMARY KEY,
  data LONGTEXT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_trust_leases (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  user_id VARCHAR(191) NOT NULL,
  digest VARCHAR(128) NOT NULL,
  expires_at BIGINT,
  revoked INT NOT NULL DEFAULT 0,
  data LONGTEXT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 0,
  CONSTRAINT uq_trust_leases_digest UNIQUE (digest),
  KEY ix_trust_leases_user_id (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_audit (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id VARCHAR(191) NOT NULL,
  kind VARCHAR(32) NOT NULL,
  created_at BIGINT NOT NULL,
  data LONGTEXT NOT NULL,
  KEY ix_audit_user_id_kind_id (user_id, kind, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_schedules (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  owner_user_id VARCHAR(191) NOT NULL,
  project_id VARCHAR(191) NOT NULL,
  status VARCHAR(32) NOT NULL,
  next_run_at BIGINT,
  lease_owner VARCHAR(191),
  lease_until BIGINT,
  data LONGTEXT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 0,
  KEY ix_schedules_status_next_run_at (status, next_run_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_schedule_runs (
  schedule_id VARCHAR(191) NOT NULL,
  run_key VARCHAR(191) NOT NULL,
  created_at BIGINT NOT NULL,
  data LONGTEXT NOT NULL,
  PRIMARY KEY (schedule_id, run_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_workspaces (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  owner_user_id VARCHAR(191) NOT NULL,
  home_node_id VARCHAR(191),
  data LONGTEXT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_reservations (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  server_id VARCHAR(191) NOT NULL,
  worker_id VARCHAR(191) NOT NULL,
  expires_at BIGINT NOT NULL,
  data LONGTEXT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 0,
  KEY ix_reservations_expires_at (expires_at),
  KEY ix_reservations_worker_id (worker_id),
  KEY ix_reservations_server_id (server_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_checkpoints (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  owner_user_id VARCHAR(191) NOT NULL,
  scope_id VARCHAR(256) NOT NULL,
  created_at BIGINT NOT NULL,
  object_key VARCHAR(512),
  data LONGTEXT NOT NULL,
  KEY ix_checkpoints_owner_user_id_scope_id_created_at (owner_user_id, scope_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_checkpoint_heads (
  owner_user_id VARCHAR(191) NOT NULL,
  scope_id VARCHAR(256) NOT NULL,
  checkpoint_id VARCHAR(191) NOT NULL,
  revision BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (owner_user_id, scope_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_objects (
  object_key VARCHAR(512) NOT NULL PRIMARY KEY,
  backend VARCHAR(16) NOT NULL,
  size_bytes BIGINT NOT NULL,
  sha256 CHAR(64) NOT NULL,
  created_at BIGINT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_intake (
  owner_user_id VARCHAR(191) NOT NULL,
  kind VARCHAR(32) NOT NULL,
  id VARCHAR(191) NOT NULL,
  created_at BIGINT NOT NULL,
  data LONGTEXT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (owner_user_id, kind, id),
  KEY ix_intake_owner_user_id_kind_created_at (owner_user_id, kind, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_telemetry (
  id VARCHAR(128) NOT NULL PRIMARY KEY,
  owner_user_id VARCHAR(191) NOT NULL,
  received_at BIGINT NOT NULL,
  status VARCHAR(16) NOT NULL,
  lease_owner VARCHAR(191),
  lease_until BIGINT,
  payload LONGTEXT NOT NULL,
  KEY ix_telemetry_status_received_at (status, received_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_rate_limits (
  bucket VARCHAR(191) NOT NULL,
  window_start BIGINT NOT NULL,
  count INT NOT NULL,
  PRIMARY KEY (bucket, window_start),
  KEY ix_rate_limits_window_start (window_start)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_github_repos (
  owner_user_id VARCHAR(191) NOT NULL,
  connection_key VARCHAR(128) NOT NULL,
  full_name VARCHAR(255) NOT NULL,
  data LONGTEXT NOT NULL,
  PRIMARY KEY (owner_user_id, connection_key, full_name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_github_cache (
  owner_user_id VARCHAR(191) NOT NULL,
  connection_key VARCHAR(128) NOT NULL,
  fetched_at BIGINT,
  generation BIGINT NOT NULL DEFAULT 0,
  lease_owner VARCHAR(191),
  lease_until BIGINT,
  last_error VARCHAR(255),
  PRIMARY KEY (owner_user_id, connection_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_licenses (
  tenant_id VARCHAR(191) NOT NULL PRIMARY KEY,
  machine_hash VARCHAR(191),
  data LONGTEXT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_usage (
  tenant_id VARCHAR(191) NOT NULL PRIMARY KEY,
  data LONGTEXT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_components (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  expires_at BIGINT,
  data LONGTEXT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 0,
  KEY ix_components_expires_at (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_recoveries (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  node_id VARCHAR(191) NOT NULL,
  created_at BIGINT NOT NULL,
  data LONGTEXT NOT NULL,
  KEY ix_recoveries_created_at (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_context (
  key_hash CHAR(64) NOT NULL PRIMARY KEY,
  original_key LONGTEXT NOT NULL,
  owner_user_id VARCHAR(191),
  expires_at BIGINT,
  data LONGTEXT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 0,
  KEY ix_context_expires_at (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_object_chunks (
  object_hash CHAR(64) NOT NULL,
  part INT NOT NULL,
  data LONGTEXT NOT NULL,
  PRIMARY KEY (object_hash, part)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_remote_frames (
  session_id VARCHAR(191) NOT NULL PRIMARY KEY,
  seq BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  data LONGTEXT NOT NULL,
  KEY ix_remote_frames_updated_at (updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_containers (
  node_id VARCHAR(191) NOT NULL PRIMARY KEY,
  status VARCHAR(32) NOT NULL,
  lease_owner VARCHAR(191),
  lease_until BIGINT,
  updated_at BIGINT NOT NULL,
  last_error VARCHAR(255),
  revision BIGINT NOT NULL DEFAULT 0,
  KEY ix_containers_status_updated_at (status, updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_outbox (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  topic VARCHAR(32) NOT NULL,
  dedupe_key VARCHAR(191) NOT NULL,
  status VARCHAR(16) NOT NULL,
  due_at BIGINT NOT NULL,
  lease_owner VARCHAR(191),
  lease_until BIGINT,
  attempts INT NOT NULL DEFAULT 0,
  payload LONGTEXT NOT NULL,
  CONSTRAINT uq_outbox_dedupe_key UNIQUE (dedupe_key),
  KEY ix_outbox_status_due_at (status, due_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_changes (
  project_id VARCHAR(191) NOT NULL PRIMARY KEY,
  revision BIGINT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_locks (
  name VARCHAR(191) NOT NULL PRIMARY KEY,
  revision BIGINT NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE TABLE IF NOT EXISTS core_tx_guard (
  id INT NOT NULL PRIMARY KEY,
  ok INT NOT NULL CONSTRAINT core_tx_guard_ok CHECK (ok = 1)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
