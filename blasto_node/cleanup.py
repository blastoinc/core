"""Strip leftover JSON from the Dec 25 dashboard simplification. Safe to rerun."""

SSO_DROP = (
    "provisioning", "default_role", "require_mfa", "sso_only", "group_role_mapping",
    "native_redirects", "provider_domains", "members", "connections", "recovery",
)
WORKER_DROP = (
    "mode", "channel", "staged_rollout", "rollout_waves", "wave_interval_seconds",
    "start_jitter_seconds", "rollback_on_failure", "circuit_breaker",
    "breaker_min_samples", "breaker_failure_percent", "breaker_health_percent",
    "breaker_rollback_percent", "breaker_server_error_percent", "breaker_server_load_percent",
)
INTAKE_DROP = ("scoring_mode", "pr_builder")
VOICE_DROP = ("realtime", "barge_in", "default_voice")
ROUTING_DROP = ("policy", "default_providers")
LEGACY_SCHEDULES = {"interval", "event"}


def _drop(record, keys):
    changed = False
    if not isinstance(record, dict):
        return False
    for key in keys:
        if key in record:
            del record[key]
            changed = True
    return changed


def clean_sso(sso):
    if not isinstance(sso, dict):
        return False
    changed = _drop(sso, SSO_DROP)
    if sso.get("matching") != "verified_email":
        sso["matching"] = "verified_email"
        changed = True
    return changed


def clean_worker_policy(policy):
    return _drop(policy, WORKER_DROP) if isinstance(policy, dict) else False


def clean_intake_settings(settings):
    if not isinstance(settings, dict):
        return False
    changed = _drop(settings, INTAKE_DROP)
    if settings.get("mode") != "pr_only":
        settings["mode"] = "pr_only"
        changed = True
    return changed


def clean_voice(voice):
    if not isinstance(voice, dict):
        return False
    changed = False
    conversation = voice.get("conversation_mode")
    if isinstance(conversation, dict):
        changed = _drop(conversation, VOICE_DROP)
    for entry in voice.get("models") or []:
        if isinstance(entry, dict) and "realtime" in entry:
            del entry["realtime"]
            changed = True
    return changed


def clean_config(config):
    if not isinstance(config, dict):
        return False
    changed = _drop(config, ROUTING_DROP)
    coordinator = config.get("coordinator")
    if isinstance(coordinator, dict) and coordinator.get("auto_pr") is not True:
        coordinator["auto_pr"] = True
        changed = True
    changed = clean_voice(config.get("voice_models")) or changed
    return changed


def clean_schedules(state):
    records = state.get("schedules")
    if not isinstance(records, dict):
        return False
    drop = [key for key, record in records.items()
            if isinstance(record, dict) and (record.get("trigger") or {}).get("kind") in LEGACY_SCHEDULES]
    if not drop:
        return False
    history = state.get("schedule_runs")
    for key in drop:
        del records[key]
        if isinstance(history, dict):
            history.pop(key, None)
    return True


def clean_context(state):
    if isinstance(state, dict) and "peers" in state:
        del state["peers"]
        return True
    return False


def clean_intake_keys(store):
    changed = False
    for uid, keys in list(getattr(store, "user_ai_keys", {}).items()):
        for name in [key for key in keys if str(key).startswith("intake:")]:
            store.set_ai_key(name, None, uid)
            changed = True
    return changed


def clean_state(state, store=None):
    """Mutate fleet state in place. Returns True when anything changed."""
    if not isinstance(state, dict):
        return False
    changed = clean_sso(state.get("sso"))
    updates = state.get("worker_updates")
    if isinstance(updates, dict):
        changed = clean_worker_policy(updates.get("policy")) or changed
        for override in (updates.get("overrides") or {}).values():
            changed = clean_worker_policy(override) or changed
    if clean_config(state.get("config")):
        # Workers read their configuration again only when this number changes.
        state["config_version"] = state.get("config_version", 1) + 1
        changed = True
    for config in (state.get("user_configs") or {}).values():
        changed = clean_config(config) or changed
    for db in (state.get("intake") or {}).values():
        if isinstance(db, dict):
            changed = clean_intake_settings(db.get("settings")) or changed
    changed = clean_schedules(state) or changed
    for queue in (state.get("queues") or {}).values():
        if not isinstance(queue, dict):
            continue
        for job in queue.values():
            if isinstance(job, dict) and "intake_provider" in job:
                del job["intake_provider"]
                changed = True
    if store is not None:
        changed = clean_intake_keys(store) or changed
    return changed
