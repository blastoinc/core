export const providers = ["github", "bitbucket", "origin"]
export const products = ["core", "vibe", "bots", "blasto"]
const hosts: Record<string, string> = {
  "github.com": "github", "bitbucket.org": "bitbucket",
  "origin.cursor.com": "origin", "origin.grok.com": "origin",
}
const strategies = new Map([["merge", "merge_commit"], ["squash", "squash"], ["rebase", "fast_forward"]])
type Data = Record<string, any>

export function repository(repo: string, provider?: string) {
  let detected
  const match = repo.match(/^(?:(?:https?|ssh):\/\/)?(?:git@)?([^/:]+\.[^/:]+)[:/](.+\/.+)$/)
  if (repo.startsWith("origin://")) {
    detected = "origin"
    repo = repo.slice(9)
  } else if (match) {
    detected = hosts[match[1].toLowerCase()]
    if (!detected) throw Error("Invalid host")
    repo = match[2]
  }
  repo = repo.replace(/\/+$/, "").replace(/\.git$/, "")
  provider ||= detected || "github"
  if (!providers.includes(provider) || detected && provider !== detected ||
      !/^[\w.-]+\/[\w.-]+$/.test(repo) || repo.includes("..") || repo.split("/").includes("."))
    throw Error("Invalid repository")
  return { provider, repo }
}

export const detectProvider = (repo: string, provider?: string) => repository(repo, provider).provider

export async function execute(provider: string, repo: string, token: string, method: string, path: string,
                              data: Data, originUrl = "https://api.origin.cursor.com/v1") {
  const bb = provider === "bitbucket", origin = provider === "origin"
  const root = bb ? "https://api.bitbucket.org/2.0/repositories" : origin ?
    originUrl.replace(/\/+$/, "") + "/origin/repos" : "https://api.github.com/repos"
  if (!root.startsWith("https://") || !token || repository(repo, provider).repo !== repo)
    throw Error("Invalid VCS configuration")

  function required(key: string): string {
    if (typeof data[key] !== "string" || !data[key].trim()) throw Error(key)
    return data[key]
  }
  async function call(route: string, body?: Data, verb = method): Promise<any> {
    const response = await fetch(root + "/" + repo + "/" + route, {
      method: verb, redirect: "error", body: JSON.stringify(body),
      headers: { Authorization: "Bearer " + token, Accept: "application/json",
        "Content-Type": "application/json", "User-Agent": "agent-foreman" },
    })
    if (!response.ok) throw Error("VCS request failed")
    return JSON.parse(await response.text() || '{"ok":true}')
  }
  async function listing(route: string, key: string) {
    const result = await call(route)
    return Array.isArray(result) ? result : result[bb ? "values" : key]
  }

  const pulls = bb ? "pullrequests" : "pulls", runs = bb ? "pipelines" : "actions/runs"
  if (path === "prs") {
    if (method === "GET") return listing(pulls, "pullRequests")
    if (method === "POST") {
      const title = required("title"), head = required("head"), base = required("base"), body = data.body ?? ""
      return call(pulls, bb ? { title, description: body, source: { branch: { name: head } },
        destination: { branch: { name: base } } } : { title, head, base, body })
    }
  }
  const match = path.match(/^prs\/([1-9][0-9]*)(?:\/(reviews|comments|merge-status|merge))?$/)
  if (match) {
    const [, number, action] = match, pr = pulls + "/" + number
    const comments = (bb || origin ? pr : "issues/" + number) + "/comments"
    if (method === "GET") {
      if (!action) return call(pr)
      if (action === "reviews") return bb ? (await call(pr)).participants : listing(pr + "/reviews", "reviews")
      if (action === "comments") return listing(comments, "comments")
      if (action === "merge-status") {
        if (bb) {
          const details = await call(pr + "/mergeability/checks")
          const flags = (details.values ?? []).map((c: Data) => c.blocking)
          const complete = flags.length && !details.next && flags.every((flag: unknown) => flag === false)
          return { mergeable: flags.some(Boolean) ? false : complete ? true : null, details }
        }
        const details = await call(pr + (origin ? "/mergeability" : ""))
        const blocked = (details.state ?? "open").toLowerCase() !== "open" || details.draft
        return { mergeable: blocked ? false : details.mergeable ?? null, details }
      }
    }
    if (method === "POST") {
      if (action === "comments") {
        const body = required("body")
        return call(comments, bb ? { content: { raw: body } } : { body })
      }
      if (action === "reviews") {
        const event = required("event").toUpperCase()
        if (!["APPROVE", "REQUEST_CHANGES", "COMMENT"].includes(event)) throw Error("Invalid review")
        if (!bb) return call(pr + "/reviews", { event, body: data.body ?? "" })
        if (event === "COMMENT") return call(comments, { content: { raw: required("body") } })
        return call(pr + (event === "APPROVE" ? "/approve" : "/request-changes"))
      }
      if (action === "merge") {
        const strategy = data.method ?? "merge", mapped = strategies.get(strategy)
        if (!mapped) throw Error("Invalid merge method")
        if (bb) return call(pr + "/merge", { merge_strategy: mapped })
        if (origin) return call(pr + "/merge", { mergeMethod: strategy, expectedHeadSha: data.sha })
        return call(pr + "/merge", { merge_method: strategy, sha: data.sha }, "PUT")
      }
    }
  }
  if (method === "GET" && path === "actions") return listing(runs, origin ? "workflowRuns" : "workflow_runs")
  if (method === "POST" && path === "actions/trigger") {
    const ref = required("ref")
    if (bb) {
      const target: Data = { type: "pipeline_ref_target", ref_type: "branch", ref_name: ref }
      if (data.workflow) target.selector = { type: "custom", pattern: data.workflow }
      return call(runs, { target })
    }
    const workflow = required("workflow")
    if (!/^[\w.-]+$/.test(workflow) || [".", ".."].includes(workflow)) throw Error("Invalid workflow")
    return call("actions/workflows/" + workflow + "/dispatches", { ref, inputs: data.inputs ?? {} })
  }
  const step = decodeURIComponent(path).match(/^actions\/([\w{}-]+)\/steps\/([\w{}-]+)(\/trigger)?$/)
  if (bb && step) {
    const route = "pipelines/" + encodeURIComponent(step[1]) + "/steps/" + encodeURIComponent(step[2])
    if (method === "POST" && step[3]) return call(route + "/start")
    if (method === "GET" && !step[3]) return call(route)
  }
  const run = decodeURIComponent(path).match(/^actions\/([\w{}-]+)\/(cancel|steps)$/)
  if (run) {
    const route = runs + "/" + encodeURIComponent(run[1])
    if (method === "POST" && run[2] === "cancel") return call(route + (bb ? "/stopPipeline" : "/cancel"))
    if (method === "GET" && run[2] === "steps") return listing(route + (bb ? "/steps" : "/jobs"), "jobs")
  }
  throw Error("Invalid VCS operation")
}
