import assert from "node:assert/strict"
import test from "node:test"
import { buildSync } from "esbuild"
import { fileURLToPath } from "node:url"
import { alias } from "./fixtures/sql.mjs"
import "./fixtures/program.mjs"

const bundle = buildSync({
  stdin: { resolveDir: fileURLToPath(new URL("../src/", import.meta.url)),
    contents: 'export * from "./vcs"; export { Fleet } from "./fleet"' },
  bundle: true, write: false, format: "esm", alias,
})
const { repository, execute, providers, products, Fleet } =
  await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"))

const repo = "blastoinc/core"

test("a provider redirect is refused before decoding its response", async t => {
  const sent = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(new URL(url).origin, "https://api.github.com")
    assert.equal(options.redirect, "manual")
    return new Response("redirect", { status: 302, headers: { Location: "https://other.example/redirect" } })
  })
  await assert.rejects(execute("github", repo, "test-token", "GET", "prs", {}), /VCS request failed/)
  assert.equal(sent.mock.callCount(), 1)
})

function mockApi(t, provider) {
  const calls = []
  let response
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.headers.Authorization, "Bearer test-token")
    assert.equal(options.redirect, "manual")
    calls.push({ url, method: options.method, body: options.body && JSON.parse(options.body) })
    return new Response(JSON.stringify(response))
  })
  return {
    calls,
    get(path, result) {
      response = result
      return execute(provider, repo, "test-token", "GET", path, {}, "https://origin.example/v1")
    },
    async post(path, data = {}) {
      response = undefined
      await execute(provider, repo, "test-token", "POST", path, data)
      return calls.at(-1)
    },
  }
}

test("repository detection rejects ambiguous or untrusted paths", () => {
  for (const [url, provider] of [
    ["https://github.com/", "github"], ["git@bitbucket.org:", "bitbucket"],
    ["origin://", "origin"], ["https://origin.grok.com/", "origin"], ["https://origin.cursor.com/", "origin"],
  ]) assert.deepEqual(repository(url + repo + ".git"), { repo, provider })
  assert.throws(() => repository("origin://" + repo, "github"))
  assert.throws(() => repository("https://other.example/" + repo))
  assert.throws(() => repository("a/.."))
})

for (const provider of providers) {
  test(provider + " PRs, reviews, comments, status and explicit merge", async t => {
    const { calls, get, post } = mockApi(t, provider)
    const bb = provider === "bitbucket", origin = provider === "origin"
    const list = key => bb ? { values: [1] } : origin ? { [key]: [1] } : [1]
    assert.deepEqual(await get("prs", list("pullRequests")), [1])
    if (origin) assert.match(calls[0].url, /^https:\/\/origin.example\/v1\/origin\/repos\//)
    assert.deepEqual(await get("prs/1", { id: 1 }), { id: 1 })
    assert.deepEqual(await get("prs/1/reviews", bb ? { participants: [1] } : list("reviews")), [1])
    assert.deepEqual(await get("prs/1/comments", list("comments")), [1])
    assert.equal((await get("prs/1/merge-status", { state: "OPEN" })).mergeable, null)
    const pass = bb ? { values: [{ status: "FAILED", blocking: false }] } : { mergeable: true }
    assert.equal((await get("prs/1/merge-status", pass)).mergeable, true)
    if (bb) {
      assert.ok(calls.at(-1).url.endsWith("/mergeability/checks"))
      assert.equal((await get("prs/1/merge-status", { values: [{ blocking: true }] })).mergeable, false)
    }
    assert.ok(calls.every(c => c.method === "GET" && !c.url.endsWith("/merge")))
    const pr = await post("prs", { title: "Fix", head: "fix", base: "main" })
    assert.equal(bb ? pr.body.source.branch.name : pr.body.head, "fix")
    const review = await post("prs/1/reviews", { event: "request_changes", body: "fix" })
    assert.ok(review.url.endsWith(bb ? "/request-changes" : "/reviews"))
    const comment = await post("prs/1/comments", { body: "ok" })
    assert.equal(bb ? comment.body.content.raw : comment.body.body, "ok")
    for (const [method, mapped] of [["merge", "merge_commit"], ["squash", "squash"], ["rebase", "fast_forward"]]) {
      const result = await post("prs/1/merge", { method })
      assert.equal(result.method, provider === "github" ? "PUT" : "POST")
      assert.deepEqual(result.body, bb ? { merge_strategy: mapped } : origin ? { mergeMethod: method } : { merge_method: method })
    }
    await assert.rejects(post("prs/1/merge", { method: "unknown" }))
    await assert.rejects(get("prs/1/merge"))
  })

  test(provider + " runs, steps, dispatch and cancellation", async t => {
    const { get, post, calls } = mockApi(t, provider)
    const bb = provider === "bitbucket"
    assert.deepEqual(await get("actions", { values: [1], workflow_runs: [1], workflowRuns: [1] }), [1])
    assert.deepEqual(await get("actions/1/steps", { values: [2], jobs: [2] }), [2])
    const dispatch = await post("actions/trigger", { ref: "main", workflow: "ci.yml" })
    assert.equal(bb ? dispatch.body.target.ref_name : dispatch.body.ref, "main")
    const cancel = await post(bb ? "actions/%7Babc%7D/cancel" : "actions/1/cancel")
    assert.ok(cancel.url.endsWith(bb ? "/pipelines/%7Babc%7D/stopPipeline" : "/runs/1/cancel"))
    await assert.rejects(post("actions/../cancel"))
    assert.equal(calls.length, 4)
    if (bb) {
      const step = await post("actions/1/steps/%7Babc%7D/trigger")
      assert.ok(step.url.endsWith("/pipelines/1/steps/%7Babc%7D/start"))
    }
  })
}

test("bindings persist per project, enforce repository scope and select the matching account", async t => {
  const { calls } = mockApi(t, "origin")
  const store = new Map()
  const fleet = new Fleet({ exec: () => ({ toArray: () => [] }) }, {})
  fleet.get = k => store.get(k)
  fleet.put = (k, v) => store.set(k, v)
  fleet.read = () => ({ s: { projects: { a: { repos: [repo] }, b: { repos: [] } } } })
  store.set("connections", [{ id: "one", provider: "origin", projects: ["a"], env: { ORIGIN_TOKEN: "test-token" } }])
  await fleet.loadConnections()
  const api = (path, body, pid = "a", method = body ? "POST" : "GET") =>
    fleet.vcs(new URL("https://example.org/api/vcs/" + path), method, body || {}, pid)
  const metadata = await (await api("providers")).json()
  assert.deepEqual(metadata.providers, ["github", "bitbucket", "origin"])
  assert.deepEqual(metadata.products, ["core", "vibe", "bots", "blasto"])
  assert.equal(metadata.api_version, "2026-12")
  assert.deepEqual(metadata.capabilities.vcs_providers, metadata.providers)
  for (const feature of ["actions", "pulls", "reviews", "merge_management", "cross_product_bindings"])
    assert.equal(metadata.capabilities[feature], true, feature)

  for (const product of products) {
    await api("bindings", { product, repo, provider: "origin" })
    await api("prs/1?product=" + product)
    assert.ok(calls.at(-1).url.includes("/origin/repos/" + repo))
  }
  assert.deepEqual(await (await api("bindings", null, "b")).json(), {})
  await assert.rejects(api("bindings", { product: "core", repo: "blastoinc/other" }))
  assert.equal((await api("prs?repo=" + repo)).status, 403)
  await api("bindings", { product: "core" }, "a", "DELETE")
  assert.equal((await (await api("bindings")).json()).core, undefined)
})

test("dashboard binds one GitHub repository and offers no pull request or pipeline controls", async () => {
  const { readFileSync } = await import("node:fs")
  const { runInNewContext } = await import("node:vm")
  const controls = path => readFileSync(new URL(path, import.meta.url), "utf8")
    .split("function sourceControl(){")[1].split("\nsourceControl()")[0]
  const script = controls("../src/ui.ts")
  assert.equal(script, controls("../../blasto_node/ui.py"))
  const elements = new Map(), calls = []
  const element = id => {
    if (!elements.has(id)) elements.set(id, {
      value: "", hidden: false, checked: id === "vRepoPrivate", children: [],
      replaceChildren() { this.children = [] }, setAttribute() {},
    })
    return elements.get(id)
  }
  const listed = [
    { full_name: "blastoinc/core" }, { full_name: "blastoinc/vibe" },
  ]
  runInNewContext("function sourceControl(){" + script + "\nsourceControl()", {
    $: element, add: (parent, tag, text) => {
      const item = element(text || tag)
      parent.children?.push(item)
      return item
    }, URLSearchParams, setTimeout,
    onAction: (button, work) => { button.onclick = work },
    t: ((messages) => (key, vars = {}) =>
      (messages[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_, name) => vars[name]))(
      JSON.parse(readFileSync(new URL("../../blasto_node/locales/en.json", import.meta.url), "utf8"))),
    api: async (path, body) => {
      calls.push({ path, body })
      if (path === "github/repos" && !body) return listed
      if (path === "github/repos") return { full_name: "blastoinc/" + body.name, repo: { full_name: "blastoinc/" + body.name } }
      return {}
    },
  })
  element("vRepo").value = repo
  element("vProvider").value = "github"
  await element("vBind").onclick()
  assert.equal(calls.at(-1).path, "vcs/bindings")
  assert.deepEqual({ ...calls.at(-1).body }, { repo, provider: "github", product: "core" })
  assert.doesNotMatch(readFileSync(new URL("../src/ui.ts", import.meta.url), "utf8"), /vPrs|vRuns|vResults/)
  element("vRepo").value = "vib"
  await element("vRepo").onfocus()
  assert.equal(calls.some(call => call.path === "github/repos"), true)
  assert.equal(element("vRepoList").hidden, false)
  assert.equal(element("vRepoList").children.some(item => item.value === "" && true), true)
  const create = element("vRepoList").children.find(item => String(item).includes("Create") || item.textContent === "+ Create new repository")
    ?? element("+ Create new repository")
  create.onclick()
  assert.equal(element("vRepoCreate").hidden, false)
  element("vRepoName").value = "fresh"
  await element("vRepoCreateBtn").onclick()
  assert.equal(calls.at(-1).path, "github/repos")
  assert.equal(calls.at(-1).body.name, "fresh")
  assert.equal(element("vRepo").value, "blastoinc/fresh")
  assert.equal(element("vProvider").value, "github")
  element("vProvider").value = "bitbucket"
  element("vRepo").oninput()
  const before = calls.filter(call => call.path === "github/repos" && !call.body).length
  await element("vRepo").onfocus()
  assert.equal(calls.filter(call => call.path === "github/repos" && !call.body).length, before)
})
