// Puts a GitHub project back to how it was before one merged pull request. blasto/vcs.blasto owns the rules.
// Nothing is rewritten: the older files come back in a new commit on top, through a pull request of their own.
import { ask, decide, verdict } from "./blasto-policy"

type Data = Record<string, any>
type Answer = { ok: boolean, status: number, data: any }
type Call = (path: string, body?: Data, method?: string) => Promise<Answer>

export const githubCall = (token: string): Call => async (path, body, method = body ? "POST" : "GET") => {
  const result = await fetch("https://api.github.com/" + path, {
    method, redirect: "manual",
    headers: { Authorization: "Bearer " + token, Accept: "application/json",
      "User-Agent": "blasto-node", "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  })
  return { ok: result.ok, status: result.status, data: await result.json().catch(() => null) }
}

const refPath = (branch: string) => "git/ref/heads/" + branch.split("/").map(encodeURIComponent).join("/")

/** fail names a refusal by its status, title is the localized title of the new pull request. */
export function restorer(repo: string, number: number, call: Call, fail: (status: number) => Error, title: string) {
  const read = async (path: string) => {
    const { ok, data } = await call("repos/" + repo + "/" + path)
    if (!ok || !data) throw fail(400)
    return data
  }
  const commit = (sha: string) => read("git/commits/" + sha)
  const pullsOf = (sha: string): Promise<Data[]> => read("commits/" + sha + "/pulls?per_page=100")

  /** The state of the project around the pull request, and what a restore needs. */
  async function look() {
    const pull = await read("pulls/" + number)
    const none = { view: verdict<Data>("restoreState", {}), head: "", tree: "", base: "" }
    const base = pull.base?.ref, merge = pull.merge_commit_sha
    if (pull.merged !== true || typeof base !== "string" || typeof merge !== "string") return none
    const [kept, ref] = await Promise.all([commit(merge), read(refPath(base))])
    const parent = kept.parents?.[0]?.sha, head = ref.object?.sha
    if (typeof parent !== "string" || typeof head !== "string") return none
    // After a rebase the commit before the last one still belongs to the pull request.
    const rebased = kept.parents.length === 1 && pull.commits > 1 && (await pullsOf(parent)).some(row => row.number === number)
    const [before, now, compare] = await Promise.all([commit(parent), commit(head), read("compare/" + merge + "..." + head + "?per_page=1")])
    const state = verdict<Data>("restoreState", { merged: true, rebased, before: before.tree.sha, kept: kept.tree.sha, now: now.tree.sha,
      order: compare.status, later: compare.ahead_by })
    // The pull request that went back can itself be taken back.
    const by = state.state === "undone" ? (await pullsOf(head)).find(row => row.merged_at &&
      ask("restoreBranchName", String(row.head?.ref ?? "")) === "true")?.number ?? null : null
    return { view: { ...state, sha: head, by }, head, tree: before.tree.sha as string, base }
  }

  async function restore(seen: unknown) {
    const { view, head, tree, base } = await look()
    if (decide("restoreAllowed", { state: view.state, seen, head }) !== "true") throw fail(409)
    const branch = decide("restoreBranch", { number, head })
    const made = await call("repos/" + repo + "/git/commits", { message: title, tree, parents: [head] })
    if (!made.ok) throw fail(400)
    let sha = made.data.sha
    const ref = await call("repos/" + repo + "/git/refs", { ref: "refs/heads/" + branch, sha })
    if (!ref.ok) {
      if (ref.status !== 422) throw fail(400)
      // An earlier try got this far and its answer was lost. Only the same step is continued.
      sha = (await read(refPath(branch))).object.sha
      const earlier = await commit(sha)
      if (earlier.tree.sha !== tree || earlier.parents[0]?.sha !== head) throw fail(409)
    }
    const owner = repo.split("/")[0]
    let [pull] = await read("pulls?state=open&head=" + encodeURIComponent(owner + ":" + branch))
    if (!pull) {
      const opened = await call("repos/" + repo + "/pulls", { title, body: "Blasto restore of #" + number, head: branch, base })
      if (!opened.ok) throw fail(400)
      pull = opened.data
    }
    // GitHub needs a moment before it knows that a new pull request can be merged.
    for (let tries = 1; ; tries++) {
      const merged = await call("repos/" + repo + "/pulls/" + pull.number + "/merge", { sha }, "PUT")
      const next = decide("restoreNext", { merged: merged.ok && merged.data?.merged === true, refused: String(merged.status), tries })
      if (next !== "again") return { restored: next === "done", number: pull.number, url: pull.html_url }
      await new Promise(done => setTimeout(done, 1000))
    }
  }
  return { view: async () => (await look()).view, restore }
}
