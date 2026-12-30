"""Read current settings first, including on upgrades from older installations."""

import os

CREDENTIAL_NAMES = {
    "CORE_API_TOKEN", "FOREMAN_API_TOKEN", "CORE_SECRET_KEY", "FOREMAN_SECRET_KEY", "BLASTO_SETUP_CODE",
    "BLASTO_NODE_TOKEN", "FOREMAN_NODE_TOKEN", "AGENT_FOREMAN_TOKEN",
    "BLASTO_NODE_WORKER_TOKEN", "FOREMAN_WORKER_TOKEN", "CORE_GIT_TOKEN", "FOREMAN_GIT_TOKEN",
    "CORE_DEPLOY_HOOK_URL", "FOREMAN_DEPLOY_HOOK_URL",
    "SSO_APP_CLIENTS",
}


def is_credential(name):
    """Feed addresses and tokens can stay behind from an older version. They stay private too."""
    return name in CREDENTIAL_NAMES or name.startswith(("BLASTO_", "CORE_")) and name.endswith(("_FEED_TOKEN", "_FEED_URL"))


def api_token():
    return os.getenv("CORE_API_TOKEN") or os.getenv("FOREMAN_API_TOKEN", "")


def setup_codes():
    """The operator's own codes. Either one lets a person claim an instance that has no owner."""
    return [code for code in (api_token().strip(), os.getenv("BLASTO_SETUP_CODE", "").strip()) if code]


def secret_key():
    return os.getenv("CORE_SECRET_KEY") or os.getenv("FOREMAN_SECRET_KEY", "")


def node_token():
    return os.getenv("BLASTO_NODE_TOKEN") or os.getenv("FOREMAN_NODE_TOKEN") or os.getenv("AGENT_FOREMAN_TOKEN", "")


def sync_token(name):
    # Watch sync and node registration used separate tokens before the rename.
    if name in ("BLASTO_NODE_TOKEN", "AGENT_FOREMAN_TOKEN"):
        return os.getenv("BLASTO_NODE_TOKEN") or os.getenv("AGENT_FOREMAN_TOKEN") or os.getenv("FOREMAN_NODE_TOKEN")
    if name == "FOREMAN_NODE_TOKEN":
        return node_token()
    return os.getenv(name)
