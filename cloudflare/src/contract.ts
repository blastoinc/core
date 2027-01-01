import trust from "../../blasto_node/trust.json"
import { setupMode } from "./auth"
import type { Env } from "./index"
import type { Config } from "./storage"

// Setup choices shared by every Blasto service. Other db_backends stay supported.
export const databaseOptions = {
  hyperdrive_mysql: { database: "hyperdrive", dialect: "mysql" },
  d1: { database: "d1" },
} as const

export const metadata = {
  api_version: "2026-12-22", service: "core", ok: true,
  capabilities: {
    context_global: true, memory_clear: true, memory_export: true, memory_import: true, clear_epoch: true,
    unified_intake: true, dual_scored_queues: true,
    schedules: true, schedules_api_version: "v1", flexible_schedules: true,
    trust_guardrails: trust.capabilities,
    db_backends: ["durable_object", "d1", "hyperdrive"],
    database_options: ["hyperdrive_mysql", "d1"], recommended_database: "hyperdrive_mysql",
    object_backends: ["local", "r2", "s3", "azure_blob", "gcs", "node"],
    component_auto_updates: true, versioned_migrations: true, crash_recovery_rollback: true,
    health_recovery: true, state_sync: true, storage_policy: true,
    model_servers: true, file_servers: true, workers_ai: true, in_app_docs: true, help_assistant: true,
    ai_model_catalog: true, model_migration: true, speed_modes: true, ai_key_overrides: true,
    worker_telemetry: true, capability_routing: true, browser_control: true,
    human_takeover: true, browser_stream: true,
    multi_tenant_workspaces: true, project_sharing: true, system_wide_bots: true,
    shared_spaces: true, vibe_bot_activity: true,
    remote_desktop_control: true, onepassword_connector: true, core_secrets_vault: true,
    remote_credential_fill: true, remote_webauthn_bridge: true,
    invite_only_signup: false, invite_codes: false, waitlist: false, waitlist_enabled: false,
    sso_broker: true, guided_setup: true, cloudflare_email: true, multi_provider_email: true,
    password_reset: true, email_verification: true, job_wait: true,
  },
} as const

/** What Core reports about itself, with whether claiming this instance needs the operator's setup code. */
export const discovery = (env: Env, host: string) => ({ ...metadata,
  capabilities: { ...metadata.capabilities, setup_code_required: setupMode(env, host) !== "open" } })

// The standard setup choice for a configuration, or its backend name.
export function databaseChoice({ database, dialect }: Partial<Config>) {
  return database === "hyperdrive" && dialect === "mysql" ? "hyperdrive_mysql" : database ?? "durable_object"
}

export function databaseConfig(choice: string): Partial<Config> {
  if (!Object.hasOwn(databaseOptions, choice)) throw Error("BLASTO_DATABASE must be hyperdrive_mysql or d1")
  return databaseOptions[choice as keyof typeof databaseOptions]
}

export const failure = (status: number, error = "Request rejected") =>
  Response.json({ ...metadata, ok: false, error }, { status })
