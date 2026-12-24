import assert from "node:assert/strict"
import test from "node:test"
import { buildSync } from "esbuild"
import { Miniflare } from "./licensed.mjs"
import { alias } from "./fixtures/sql.mjs"
import { faultBlastoOps } from "./fixtures/blasto_fault.mjs"
import "./fixtures/program.mjs"

const build = entry => buildSync({ entryPoints: [entry], bundle: true, format: "esm", write: false,
  alias, external: ["cloudflare:workers"] }).outputFiles[0].text
const script = build("src/index.ts")
const help = await import("data:text/javascript;base64," + Buffer.from(build("src/help_docs.ts")).toString("base64"))

test("frozen article parity and BM25", () => {
  const [en, es] = ["en", "es"].map(lang => help.docs(lang, "owner").articles)
  assert.equal(en.length, 6)
  assert.deepEqual(en.map(a => a.id), es.map(a => a.id))
  assert.ok(en.every((a, i) => a.body !== es[i].body))
  assert.equal(help.retrieve(es, "¿Cómo uso la boveda?")[0].id, "vault")
  assert.equal(help.retrieve(en, "the").length, 3)
})

test("authenticated help, provider isolation and custom product grounding", async t => {
  const scope = "service:owner", secret = "BLASTO_AI_" + Buffer.from(scope).toString("hex")
  const calls = []
  const mf = new Miniflare({ script, modules: true, compatibilityDate: "2026-01-01",
    bindings: { CORE_API_TOKEN: "admin", [secret]: JSON.stringify({ provider: "openai", api_key: "private", model: "example" }) },
    durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } },
    outboundService: async request => {
      calls.push(await request.json())
      return Response.json({ choices: [{ message: { content: "Choose Export. [report]" } }] })
    } })
  t.after(() => mf.dispose())
  async function api(path, data, token = "admin", status = 200, user = token === "admin" ? "sam" : scope) {
    const response = await mf.dispatchFetch("https://blasto.dev/api/" + path, {
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "X-Blasto-User-Id": user },
      method: data ? "POST" : "GET", body: data && JSON.stringify(data) })
    assert.equal(response.status, status, path)
    return response.json()
  }
  await api("help/docs", undefined, "wrong", 401)
  const { capabilities } = await api("capabilities")
  assert.ok(capabilities.help_assistant && capabilities.in_app_docs)
  const docs = await api("help/docs?lang=es")
  assert.equal(docs.language, "es")
  assert.equal(docs.user_id, scope)
  const question = { role: "user", content: "Reports" }
  for (const messages of [[], Array(25).fill(question), [{ ...question, content: " " }],
    [{ ...question, content: "x".repeat(4001) }], [{ ...question, role: "assistant" }]]) {
    await api("help/ask", { messages }, "admin", 400)
  }
  const body = { product: "bots", messages: [question], docs: [{ id: "report", title: "Reports", body: "Choose Export." }] }
  const answer = await api("help/ask", body)
  assert.equal(calls.length, 1)
  assert.ok(answer.ai_configured)
  assert.deepEqual(JSON.parse(calls[0].messages[1].content).index, [["report", "Reports"]])
  assert.ok(!JSON.stringify(answer).includes("private"))
  await api("users", { id: "sam", username: "sam" })
  const { token } = await api("users/sam/token", {})
  const other = await api("help/ask", { ...body, user_id: scope }, token)
  assert.equal(other.ai_configured, false)
  assert.deepEqual(other.citations, [{ id: "report", title: "Reports", category: "" }])
  assert.match(other.answer, /Choose Export/)
  await api("preferences", { preferred_language: "es" }, "admin", 200, "owner")
  assert.equal((await api("help/docs?lang=en")).language, "es")
  assert.equal((await api("help/docs", undefined, token)).language, "en")
  await api("preferences", { preferred_language: "es" })
  const fallback = await api("help/ask", { messages: [{ ...question, content: "OAuth" }] }, token)
  assert.match(fallback.answer, /fragmentos/)
  assert.equal(fallback.citations[0].id, "vault")
  assert.equal(calls.length, 1)
})

test("policy runtime failures in help answers propagate instead of a documentation fallback", async () => {
  const scope = "service:owner", secret = "BLASTO_AI_" + Buffer.from(scope).toString("hex")
  const env = { [secret]: JSON.stringify({ provider: "openai", api_key: "private", model: "example" }) }
  const body = { product: "bots", messages: [{ role: "user", content: "Reports" }], docs: [{ id: "report", title: "Reports", body: "Choose Export." }] }
  const original = globalThis.fetch
  globalThis.fetch = async () => Response.json({ choices: [{ message: { content: "Choose Export. [report]" } }] })
  try {
    assert.equal((await help.ask(env, scope, "en", body)).ai_configured, true)
    const restore = faultBlastoOps(["helpProvider"])
    try {
      await assert.rejects(help.ask(env, scope, "en", body), error => error.name === "BlastoRuntimeError")
    } finally { restore() }
    // An ordinary provider failure still falls back to documentation excerpts.
    globalThis.fetch = async () => { throw new Error("offline") }
    assert.equal((await help.ask(env, scope, "en", body)).ai_configured, false)
  } finally { globalThis.fetch = original }
})
