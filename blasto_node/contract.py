"""Additive core API discovery metadata."""

from typing import Literal, NotRequired, Required, TypedDict

from .trust import CAPABILITIES as TRUST

Database = Literal["durable_object", "d1", "hyperdrive"]
# Setup choices shared by every Blasto service. Other db_backends stay supported.
DATABASE_OPTIONS = {
    "hyperdrive_mysql": {"database": "hyperdrive", "dialect": "mysql"},
    "d1": {"database": "d1"},
}
RECOMMENDED_DATABASE = "hyperdrive_mysql"
Objects = Literal["local", "r2", "s3", "azure_blob", "gcs", "node"]


class StorageConfig(TypedDict, total=False):
    database: Required[Database]
    objects: Required[Objects]
    dialect: Literal["postgres", "mysql"]
    endpoint: str
    region: str
    bucket: str
    prefix: str
    directory: str
    allow_http_endpoint: str
    replication: str
    account: str
    container: str
    project_id: str
    sas_token_env: str
    shared_key_env: str
    credential_env: str
    hmac_access_key_env: str
    hmac_secret_env: str
    service_account_env: str


class Checkpoint(TypedDict, total=False):
    scope_id: Required[str]
    lease_id: str
    task_state: object
    context_summary: str
    workspace: object
    session: object
    diff: str


class Capabilities(TypedDict):
    context_global: bool
    memory_clear: bool
    memory_export: bool
    memory_import: bool
    clear_epoch: bool
    unified_intake: bool
    dual_scored_queues: bool
    schedules: bool
    schedules_api_version: str
    flexible_schedules: bool
    trust_guardrails: dict
    db_backends: list[Database]
    database_options: list[str]
    recommended_database: str
    object_backends: list[Objects]
    component_auto_updates: bool
    versioned_migrations: bool
    crash_recovery_rollback: bool
    health_recovery: bool
    state_sync: bool
    storage_policy: bool
    model_servers: bool
    model_servers: bool
    file_servers: bool
    workers_ai: bool
    in_app_docs: bool
    help_assistant: bool
    ai_model_catalog: bool
    model_migration: bool
    speed_modes: bool
    ai_key_overrides: bool
    workers_ai: bool
    in_app_docs: bool
    help_assistant: bool
    worker_telemetry: bool
    capability_routing: bool
    browser_control: bool
    human_takeover: bool
    browser_stream: bool
    multi_tenant_workspaces: bool
    project_sharing: bool
    system_wide_bots: bool
    shared_spaces: bool
    vibe_bot_activity: bool
    remote_desktop_control: bool
    onepassword_connector: bool
    core_secrets_vault: bool
    remote_credential_fill: bool
    remote_webauthn_bridge: bool
    sso_broker: bool
    guided_setup: bool
    cloudflare_email: bool
    multi_provider_email: bool
    password_reset: bool
    email_verification: bool
    job_wait: bool
    invite_only_signup: bool
    invite_codes: bool
    waitlist: bool
    waitlist_enabled: bool
    setup_code_required: NotRequired[bool]


class Metadata(TypedDict):
    api_version: str
    service: Literal["core"]
    capabilities: Capabilities
    ok: bool


def database_choice(config):
    """Return the standard setup choice for a configuration, or its backend name."""
    if config.get("database") == "hyperdrive" and config.get("dialect") == "mysql":
        return "hyperdrive_mysql"
    return config.get("database", "durable_object")


def metadata(setup_code_required=None) -> Metadata:
    """What Core reports about itself, with whether claiming this instance needs the operator's setup code."""
    result = dict(api_version="2026-12-22", service="core", ok=True, capabilities=dict(
        context_global=True, memory_clear=True, memory_export=True, memory_import=True, clear_epoch=True,
        unified_intake=True, dual_scored_queues=True,
        schedules=True, schedules_api_version="v1", flexible_schedules=True,
        trust_guardrails=TRUST,
        db_backends=["durable_object", "d1", "hyperdrive"],
        database_options=list(DATABASE_OPTIONS), recommended_database=RECOMMENDED_DATABASE,
        object_backends=["local", "r2", "s3", "azure_blob", "gcs", "node"],
        component_auto_updates=True, versioned_migrations=True, crash_recovery_rollback=True,
        health_recovery=True, state_sync=True, storage_policy=True,
        model_servers=True, file_servers=True, workers_ai=True, in_app_docs=True, help_assistant=True,
        ai_model_catalog=True, model_migration=True, speed_modes=True, ai_key_overrides=True,
        worker_telemetry=True, capability_routing=True, browser_control=True,
        human_takeover=True, browser_stream=True,
        multi_tenant_workspaces=True, project_sharing=True, system_wide_bots=True,
        shared_spaces=True, vibe_bot_activity=True,
        remote_desktop_control=True, onepassword_connector=True, core_secrets_vault=True,
        remote_credential_fill=True, remote_webauthn_bridge=True,
        invite_only_signup=False, invite_codes=False, waitlist=False, waitlist_enabled=False,
        sso_broker=True, guided_setup=True, cloudflare_email=True, multi_provider_email=True,
        password_reset=True, email_verification=True, job_wait=True))
    if setup_code_required is not None:
        result["capabilities"]["setup_code_required"] = setup_code_required
    return result
