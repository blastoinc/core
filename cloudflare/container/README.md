# Cloudflare Container workers

> Cloudflare Containers are ephemeral and spin down when idle. They work best with API keys or OpenRouter. If you're using subscription logins without an API key (like ChatGPT Codex or Claude CLI) or need persistent local files/caches, connect a persistent Mac or Linux machine instead.

1. Enable Containers for the Cloudflare account. In `cloudflare/wrangler.jsonc`, uncomment the containers array, `CORE_CONTAINER` binding and v2 migration together. The exported ContainerWorker uses the native container interface. No Sandbox SDK is required.
2. Deploy from `cloudflare/` with a Docker-capable builder. The build context is the repository root. Keep credentials outside the build context. Configure the control plane secrets as described in the main README.
3. In Connections & Secrets → Saved Keys, add an OpenRouter or OpenAI API key and select which projects may use it. Add and save a matching API provider preset. Paid models require paid fallback. Only use trusted endpoints.
4. In Blasto Vibe, choose a project and open Coding → Machines to add a container worker. Enter the saved provider names, concurrency and labels. The control plane generates a node token and starts the image. The template clones the primary public GitHub repository or initializes an empty repository for an unconfigured default project. Private clones require a customized credential setup.

Core starts Blasto Node with `CORE_URL`, `BLASTO_NODE_WORKER_TOKEN` and `BLASTO_NODE_ID`. Optional settings are `BLASTO_NODE_REPO`, `BLASTO_NODE_LABELS`, `BLASTO_NODE_MAX_JOBS` and `CORE_PROVIDERS`. Existing `FOREMAN_*` names still work when the new settings are absent.

The local dashboard and deployments without a binding record an offline entry and show a setup hint. Use a fresh node name after enabling the binding. Revoke old nodes under Coding → Machines in Blasto Vibe. Each worker fetches assigned credentials after claiming a task. Disconnecting a provider prevents future fetches. Running tasks retain any credentials they already received.
