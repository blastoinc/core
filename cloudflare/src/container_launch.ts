import type { Env } from "./index"

/** A second delivery addresses the same ContainerWorker. It ignores start when already running. */
export async function launchWorkerContainer(env: Env, node: Record<string, any>, origin: string, token: string) {
  const binding = env.CORE_CONTAINER ?? env.FOREMAN_CONTAINER
  if (!binding) throw new Error("container binding unavailable")
  await binding.get(binding.idFromName(node.node_id)).launch({
    CORE_URL: origin, BLASTO_NODE_WORKER_TOKEN: token, BLASTO_NODE_ID: node.node_id,
    BLASTO_NODE_LABELS: node.labels.join(","), CORE_PROVIDERS: node.providers.join(","),
    BLASTO_NODE_MAX_JOBS: String(node.max_concurrency), BLASTO_NODE_REPO: node.repo || "",
  })
}

export async function stopWorkerContainer(env: Env, node: string) {
  const binding = env.CORE_CONTAINER ?? env.FOREMAN_CONTAINER
  if (!binding) throw new Error("container binding unavailable")
  await binding.get(binding.idFromName(node)).stop()
}
