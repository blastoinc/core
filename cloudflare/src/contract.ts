export const metadata = {
  api_version: "2026-12-22", service: "core", ok: true,
  capabilities: {
    db_backends: ["durable_object", "d1", "hyperdrive"],
    object_backends: ["local", "r2", "s3", "azure_blob", "gcs"],
    health_recovery: true, state_sync: true, storage_policy: true,
    worker_telemetry: true, capability_routing: true, browser_control: true,
    human_takeover: true, browser_stream: true,
  },
} as const

export const failure = (status: number, error = "Request rejected") =>
  Response.json({ ...metadata, ok: false, error }, { status })
