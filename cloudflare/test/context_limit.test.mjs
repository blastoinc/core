import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { buildSync } from "esbuild"
import { Miniflare } from "./licensed.mjs"
import { alias } from "./fixtures/sql.mjs"

const build = entry => buildSync({ entryPoints: [entry], bundle: true, format: "esm",
  alias, external: ["cloudflare:workers"], write: false }).outputFiles[0].text
const limit = await import("data:text/javascript;base64," +
  Buffer.from(build("src/context_limit.ts")).toString("base64"))
const script = build("src/index.ts")
const catalog = lang => JSON.parse(readFileSync("../blasto_node/locales/" + lang + ".json", "utf8"))

test("model windows and configured windows", () => {
  for (const [model, kind, expected] of [
    ["claude-opus-5-6", "openai_compatible", 200_000], ["sonnet", "claude", 200_000], ["default", "claude", 200_000],
    ["anthropic/claude-sonnet-5.6", "openrouter", 200_000], ["gemini-2.5-pro", "gemini_cli", 200_000],
    ["gemini-2.0-flash", "", 200_000], ["gpt-4.1", "", 200_000], ["gpt-5-mini", "codex", 200_000],
    ["gpt-6.3-astra", "codex", 200_000], ["gemini-4-fable", "gemini_cli", 200_000],
    ["openai/o3", "openrouter", 200_000], ["o4-mini", "", 200_000], ["grok-4.3", "grok", 128_000],
    ["qwen3", "ollama", 32_000], ["custom", "model_server", 32_000], ["@cf/zai-org/glm-5.3", "workers_ai", 32_000],
    ["phi-4", "", 32_000], ["unknown", "", 128_000], [null, "", 128_000],
  ]) assert.equal(limit.contextLimits("", model, kind).context_window, expected, kind + "/" + model)
  assert.equal(limit.contextLimits("", "qwen3", "ollama", { context_window: 64_000 }).context_window, 64_000)
  assert.equal(limit.contextLimits("", "qwen3", "ollama", { max_context_tokens: 50_000 }).context_window, 50_000)
})

test("reply budget, token estimate and ceiling", () => {
  for (const [window, expected] of [[200_000, 16_384], [128_000, 16_384], [32_000, 6_400], [10_000, 4_096], [4_000, 2_000]])
    assert.equal(limit.contextLimits("", "", "", { context_window: window }).reply_budget, expected)
  for (const [text, expected] of [["", 0], ["a", 1], ["a".repeat(40), 11], ["é".repeat(10), 11], ["😀".repeat(5), 11]])
    assert.equal(limit.contextLimits(text).estimated_tokens, expected)
  const options = { context_window: 10_000 } // 5,904 tokens for the prompt
  limit.enforceContext("a".repeat(21_469), "m", "", options)
  assert.throws(() => limit.enforceContext("a".repeat(21_470), "m", "", options), { code: "CONTEXT_LIMIT_EXCEEDED",
    details: { model: "m", estimated_tokens: 5_905, max_input_tokens: 5_904, context_window: 10_000, reply_budget: 4_096 } })
})

test("attachment metadata stays bounded", () => {
  const bound = attachments => {
    const item = { attachments }
    limit.boundAttachments(item)
    return item
  }
  for (const files of [null, []]) assert.deepEqual(bound(files), {})
  for (const files of ["x", {}, ["x"], [null]]) assert.throws(() => bound(files))
  const many = bound(Array.from({ length: limit.MAX_ATTACHMENTS + 2 }, (_, i) => ({ id: String(i) })))
  assert.deepEqual([many.attachments.length, many.attachments_omitted], [limit.MAX_ATTACHMENTS, 2])
  assert.deepEqual(bound([{ text: "x".repeat(limit.MAX_ATTACHMENT_CHARS) }, { id: "a" }]),
    { attachments: [{ id: "a" }], attachments_omitted: 1 })
  assert.deepEqual(bound([{ id: "a", image_data_url: "data:image/png;base64,AA==" }]), { attachments: [{ id: "a" }] })
  for (const download_path of ["/api/attachments/a", "files/notes..md"])
    assert.deepEqual(bound([{ download_path }]), { attachments: [{ download_path }] })
  for (const download_path of ["../a", "/a/../b", "/a/..", "..\\a", "//host/a", "https://host/a", null, 1])
    assert.deepEqual(bound([{ download_path }]), { attachments: [], attachments_omitted: 1 })
})

test("submission enforces the ceiling and keeps attachments", async t => {
  const mf = new Miniflare({
    script, modules: true, compatibilityDate: "2026-01-01",
    durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } },
    bindings: { CORE_API_TOKEN: "installation-test" },
  })
  t.after(() => mf.dispose())
  const api = async (path, data, { method = data ? "POST" : "GET", status = 200, token = "installation-test" } = {}) => {
    const res = await mf.dispatchFetch("https://core.test/api/" + path, {
      method, body: data && JSON.stringify(data), headers: { Authorization: "Bearer " + token, Origin: "https://core.test" },
    })
    assert.equal(res.status, status, path)
    return res.json()
  }
  const configure = (options, status) => api("config", { providers: {
    codex: {}, small: { type: "openai_compatible", model: "m", cost: "free",
      options: { base_url: "http://localhost:1/v1", ...options } },
  } }, { method: "PUT", status })
  for (const options of [{ context_window: 0 }, { context_window: "9" }, { max_context_tokens: "secret" }])
    await configure(options, 400)
  await configure({ max_context_tokens: 10_000 })

  await api("tasks/submit", { id: "fits", prompt: "a".repeat(21_469), provider: "small" })
  const long = "a".repeat(21_470)
  assert.deepEqual(await api("tasks/submit", { id: "long", prompt: long, provider: "small" }, { status: 413 }), {
    ok: false, api_version: "v1", code: "CONTEXT_LIMIT_EXCEEDED", error: catalog("en").trust_CONTEXT_LIMIT_EXCEEDED,
    model: "m", estimated_tokens: 5_905, max_input_tokens: 5_904, context_window: 10_000, reply_budget: 4_096,
  })
  // One long task leaves the whole batch out.
  await api("tasks/submit", { provider: "small", tasks: [{ id: "short", prompt: "x" }, { id: "long", prompt: long }] },
    { status: 413 })
  const result = await api("tasks/submit", { id: "plain", prompt: long, provider: "codex" })
  assert.deepEqual(result.task_ids, ["plain"])
  assert.deepEqual((await api("state")).jobs.map(j => j.task_id).sort(), ["fits", "plain"])
  const plain = await api("jobs/plain")
  assert.ok(!("attachments" in plain) && !("attachments_omitted" in plain))

  const files = [{ id: "a", name: "notes.md", outline: ["Plan"], download_path: "/api/attachments/a" }]
  await api("tasks/submit", { attachments: files, provider: "codex", labels: ["files"], tasks: [
    { id: "shared", prompt: "x" }, { id: "own", prompt: "x", attachments: [{ id: "b" }] }] })
  assert.deepEqual((await api("jobs/shared")).attachments, files)
  assert.deepEqual((await api("jobs/own")).attachments, [{ id: "b" }])
  assert.ok((await api("state")).jobs.every(j => !("attachments" in j)))
  const { token } = await api("nodes/tokens", {})
  await api("nodes/register", { node_id: "one", providers: ["codex"], labels: ["files"], max_concurrency: 3 }, { token })
  const leased = []
  for (let i = 0; i < 3; i++) leased.push((await api("nodes/one/claim", {}, { token })).task)
  assert.deepEqual(leased.find(job => job.id === "shared").attachments, files)

  await api("preferences", { preferred_language: "es" })
  assert.equal((await api("tasks/submit", { prompt: long, provider: "small" }, { status: 413 })).error,
    catalog("es").trust_CONTEXT_LIMIT_EXCEEDED)
})
