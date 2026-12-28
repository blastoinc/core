import { allows, ask, holds, verdict } from "./blasto-policy"

export const providers = ["github", "bitbucket", "origin"]
export const products = ["core", "vibe", "bots", "blasto"]
type Data = Record<string, any>

type ProviderRequest = { url: string; method: string; token: string; body: string | undefined }
type Dispatch = (request: ProviderRequest, perform: () => Promise<any>) => Promise<any>
export type VcsRequestEffect = (scope: { user: string; project: string; account: string },
  request: ProviderRequest, perform: () => Promise<any>) => Promise<any>

export function repository(repo: string, provider?: string) {
  const { error, ...target } = verdict<{ provider: string, repo: string, error?: string }>("vcsRepository", { repo, provider })
  if (error) throw Error(error)
  return target
}

export const detectProvider = (repo: string, provider?: string) => repository(repo, provider).provider

export async function execute(provider: string, repo: string, token: string, method: string, path: string,
                              data: Data, originUrl = "https://api.origin.cursor.com/v1", dispatch?: Dispatch) {
  const bb = provider === "bitbucket", origin = provider === "origin"
  const root = bb ? "https://api.bitbucket.org/2.0/repositories" : origin ?
    originUrl.replace(/\/+$/, "") + "/origin/repos" : "https://api.github.com/repos"
  if (!allows("vcsEndpoint", { root, token: !!token }) || repository(repo, provider).repo !== repo)
    throw Error("Invalid VCS configuration")

  function required(key: string): string {
    if (typeof data[key] !== "string" || !data[key].trim()) throw Error(key)
    return data[key]
  }
  async function call(route: string, body?: Data, verb = method): Promise<any> {
    const request = { url: root + "/" + repo + "/" + route, method: verb, token, body: JSON.stringify(body) }
    const perform = async () => {
      const response = await fetch(request.url, {
        // Workerd supports manual redirects. The status check below rejects them without forwarding the token.
        method: request.method, redirect: "manual", body: request.body,
        headers: { Authorization: "Bearer " + request.token, Accept: "application/json",
          "Content-Type": "application/json", "User-Agent": "blasto-node" },
      })
      if (!allows("providerHttpSuccess", response.status)) throw Error("VCS request failed")
      return JSON.parse(await response.text() || '{"ok":true}')
    }
    return dispatch ? dispatch(request, perform) : perform()
  }
  async function listing(route: string, key: string) {
    const result = await call(route)
    return Array.isArray(result) ? result : result[bb ? "values" : key]
  }

  const pulls = bb ? "pullrequests" : "pulls", runs = bb ? "pipelines" : "actions/runs"
  const { action, id, step } = verdict<Record<"action" | "id" | "step", string>>("vcsRoute",
    { provider, method, path, decoded: path.startsWith("prs") ? path : decodeURIComponent(path) })
  const pr = pulls + "/" + id, comments = (bb || origin ? pr : "issues/" + id) + "/comments"
  const run = "/" + encodeURIComponent(id), stage = "pipelines" + run + "/steps/" + encodeURIComponent(step)
  switch (action) {
    case "list": return listing(pulls, "pullRequests")
    case "create": {
      const title = required("title"), head = required("head"), base = required("base"), body = data.body ?? ""
      return call(pulls, bb ? { title, description: body, source: { branch: { name: head } },
        destination: { branch: { name: base } } } : { title, head, base, body })
    }
    case "read": return call(pr)
    case "reviews": return bb ? (await call(pr)).participants : listing(pr + "/reviews", "reviews")
    case "comments": return listing(comments, "comments")
    case "merge-status": {
      if (bb) {
        const details = await call(pr + "/mergeability/checks")
        const checks = [...new Set((details.values ?? []).map((c: Data) => c.blocking ?? null))]
        return { mergeable: verdict<boolean | null>("vcsMergeable", { checks, more: !!details.next }), details }
      }
      const details = await call(pr + (origin ? "/mergeability" : ""))
      const open = verdict<boolean | null>("vcsMergeable", { state: details.state ?? "open", draft: !!details.draft })
      return { mergeable: open ?? details.mergeable ?? null, details }
    }
    case "comment": {
      const body = required("body")
      return call(comments, bb ? { content: { raw: body } } : { body })
    }
    case "review": {
      const event = ask("vcsReview", required("event"))
      if (!event) throw Error("Invalid review")
      if (!bb) return call(pr + "/reviews", { event, body: data.body ?? "" })
      if (event === "COMMENT") return call(comments, { content: { raw: required("body") } })
      return call(pr + (event === "APPROVE" ? "/approve" : "/request-changes"))
    }
    case "merge": {
      const strategy = data.method ?? "merge", mapped = typeof strategy === "string" && ask("vcsMerge", strategy)
      if (!mapped) throw Error("Invalid merge method")
      if (bb) return call(pr + "/merge", { merge_strategy: mapped })
      if (origin) return call(pr + "/merge", { mergeMethod: strategy, expectedHeadSha: data.sha })
      return call(pr + "/merge", { merge_method: strategy, sha: data.sha }, "PUT")
    }
    case "runs": return listing(runs, origin ? "workflowRuns" : "workflow_runs")
    case "trigger": {
      const ref = required("ref")
      if (bb) {
        const target: Data = { type: "pipeline_ref_target", ref_type: "branch", ref_name: ref }
        if (data.workflow) target.selector = { type: "custom", pattern: data.workflow }
        return call(runs, { target })
      }
      const workflow = required("workflow")
      if (!holds("vcsWorkflow", workflow)) throw Error("Invalid workflow")
      return call("actions/workflows/" + workflow + "/dispatches", { ref, inputs: data.inputs ?? {} })
    }
    case "step": return call(stage)
    case "start": return call(stage + "/start")
    case "cancel": return call(runs + run + (bb ? "/stopPipeline" : "/cancel"))
    case "jobs": return listing(runs + run + (bb ? "/steps" : "/jobs"), "jobs")
  }
  throw Error("Invalid VCS operation")
}
