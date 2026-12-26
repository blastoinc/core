import "./fixtures/program.mjs"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import test from "node:test"
import { buildSync } from "esbuild"
import { Miniflare } from "./licensed.mjs"
import { faultBlastoOps, watchBlastoOps } from "./fixtures/blasto_fault.mjs"
import { alias } from "./fixtures/sql.mjs"

const build = entry => buildSync({ entryPoints: [entry], bundle: true, format: "esm", write: false,
  alias, external: ["cloudflare:workers"] }).outputFiles[0].text
const load = entry => import("data:text/javascript;base64," + Buffer.from(build(entry)).toString("base64"))
const { compressMessages, expandText, expandMessage, StreamExpander } = await load("src/prompt_compression.ts")
const help = await load("src/help_docs.ts")
// tests/test_prompt_compression.py checks the Python runtime against the same file.
const cases = JSON.parse(readFileSync("../tests/prompt_compression_cases.json", "utf8"))
const LEGEND = "Aliases, use the full text in replies:", NAME = "blasto-worker-03", ROUTE = "/api/nodes/ai-chat"
const system = { role: "system", content: `Answer  briefly about ${NAME}.  \n\n\n` }
const log = `INFO worker=${NAME} path=${ROUTE} status=ok  \n`.repeat(12)
const user = content => ({ role: "user", content })

test("the Worker program and the Python runtime compress alike", () => {
  for (const { name, messages, sent, aliases, changed } of cases.prompts) {
    const input = structuredClone(messages)
    const result = compressMessages(input)
    assert.deepEqual(input, messages, name)
    assert.deepEqual([result.messages.map(m => m.content), result.aliases], [sent, aliases], name)
    assert.equal(result.messages !== input, changed, name)
    assert.deepEqual(result.messages.map(m => m.role), messages.map(m => m.role), name)
  }
  for (const { name, pieces, aliases, length, sha256, changed } of cases.large) {
    const text = pieces.map(([part, count]) => part.repeat(count)).join("")
    assert.ok(Buffer.byteLength(text) > 65536, name)
    const result = compressMessages([cases.prompts[0].messages[0], user(text)])
    const sent = result.messages[1].content
    assert.deepEqual([[...sent].length, result.aliases, sent !== text], [length, aliases, changed], name)
    assert.equal(createHash("sha256").update(sent).digest("hex"), sha256, name)
  }
  for (const { text, aliases, expanded } of cases.replies) assert.equal(expandText(text, aliases), expanded)
})

test("every line with text survives and aliases round trip", () => {
  const messages = [system, user("Logs:\n" + log), { role: "tool", content: log }]
  const { messages: sent, aliases } = compressMessages(messages)
  assert.deepEqual([...aliases].sort(), [ROUTE, NAME])
  assert.deepEqual(sent[0], system)
  assert.ok(sent[1].content.startsWith(LEGEND))
  const bodies = [sent[1].content.slice(sent[1].content.indexOf("\n") + 1), sent[2].content]
  assert.ok(!bodies.join().includes(LEGEND))
  bodies.forEach((body, i) => assert.equal(expandText(body, aliases),
    messages[i + 1].content.split("\n").map(line => line.trimEnd()).join("\n")))
})

test("replies split anywhere expand", () => {
  for (const { text, aliases, expanded } of cases.replies) for (let size = 1; size < 10; size++) {
    const stream = new StreamExpander(aliases)
    let out = ""
    for (let i = 0; i < text.length; i += size) out += stream.feed(text.slice(i, i + size)) // Can split an emoji
    assert.equal(out + stream.flush(), expanded, size + " " + text)
    assert.equal(stream.flush(), "")
  }
  const stream = new StreamExpander([NAME])
  assert.deepEqual(["on ~", "1", "~ now", " ~x"].map(c => stream.feed(c)), ["on ", "", NAME + " now", " ~x"])
})

test("large replies expand and text that cannot change stays", () => {
  const text = "é ~1~\n".repeat(20_000)
  assert.equal(expandText(text, [NAME]), text.replaceAll("~1~", NAME))
  // None of these may reach a program limit, because a program failure fails the request.
  for (const odd of [[user("a  \n\n\n\ud800")], Array(513).fill(user("a  \n\n\nb")), [user(null)], [null], []])
    assert.deepEqual(compressMessages(odd), { messages: odd, aliases: [] })
  const parts = { role: "user", content: [{ type: "text", text: "\ud800" }] }
  assert.deepEqual(compressMessages([parts, user("a  ")]).messages, [parts, user("a")])
  for (const same of ["~1~" + "x".repeat(900_000), "~1~".repeat(5000) + "x".repeat(880_000), "~1~\ud800"])
    assert.equal(expandText(same, ["n".repeat(200)]), same)
  assert.deepEqual(expandMessage({ content: "~1~\ud800" }, [NAME]), { content: NAME + "\ud800" })
})

test("a program failure is never taken for text that stays", () => {
  const failure = { name: "BlastoRuntimeError" }, reply = { content: "~1~", tool_calls: [{ id: "~1~" }] }
  assert.deepEqual(expandMessage(reply, [NAME]), { content: NAME, tool_calls: [{ id: NAME }] })
  const restore = faultBlastoOps(["compressPrompt", "expandReply"])
  try {
    assert.throws(() => compressMessages([system, user(log)]), failure)
    assert.throws(() => expandText("~1~", [NAME]), failure)
    assert.throws(() => expandMessage(reply, [NAME]), failure)
    assert.throws(() => new StreamExpander([NAME]).feed("~1~"), failure)
    // Nothing to expand needs no program.
    assert.deepEqual([expandText("~1~", []), expandText("a", [NAME]), expandMessage(reply, [])], ["~1~", "a", reply])
  } finally { restore() }
})

function server(t, reply, bindings = {}, faults = []) {
  const calls = []
  const mf = new Miniflare({ script: `${watchBlastoOps}\n(${faultBlastoOps})(${JSON.stringify(faults)});\n` + build("src/index.ts"), modules: true, compatibilityDate: "2026-01-01",
    bindings: { CORE_API_TOKEN: "admin", BLASTO_CONNECTOR_KEY: "test-encryption", ...bindings },
    durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } },
    outboundService: async request => {
      calls.push(await request.json())
      return Response.json({ choices: [{ message: reply }] })
    } })
  t.after(() => mf.dispose())
  const api = async (path, data, { method = data ? "POST" : "GET", token = "admin", status = 200 } = {}) => {
    const response = await mf.dispatchFetch("https://core.test/api/" + path, { method, body: data && JSON.stringify(data),
      headers: { Authorization: "Bearer " + token, Origin: "https://core.test" } })
    assert.equal(response.status, status, path)
    return response.json()
  }
  return { api, calls }
}

async function chat({ api, calls }, path, request, token) {
  const messages = [system, user(log)]
  const { choices: [{ message }] } = await api(path, { ...request, messages }, { token })
  assert.deepEqual(message, { content: `${ROUTE} and ${NAME} or ~3~`,
    tool_calls: [{ function: { arguments: `{"id":"${NAME}"}` } }] })
  const sent = calls.at(-1)
  assert.deepEqual(Object.keys(sent).sort(), ["messages", "model"])
  assert.deepEqual(sent.messages, compressMessages(messages).messages)
  assert.deepEqual(sent.messages[0], system)
  assert.ok(sent.messages[1].content.startsWith(`${LEGEND} ~1~=${ROUTE} ~2~=${NAME}\nINFO worker=~2~`))
  // A chat with the marker sign goes out as it is.
  const marked = [system, user(log + "~")]
  assert.equal((await api(path, { ...request, messages: marked }, { token })).choices[0].message.content, "~1~ and ~2~ or ~3~")
  assert.deepEqual(calls.at(-1).messages, marked)
  // So does one with the marker sign only in a tool call, which the provider could repeat.
  const tool = [system, user(log), { role: "assistant", content: "Reading.",
    tool_calls: [{ id: "call", type: "function", function: { name: "read", arguments: '{"path":"~1~"}' } }] }]
  assert.equal((await api(path, { ...request, messages: tool }, { token })).choices[0].message.content, "~1~ and ~2~ or ~3~")
  assert.deepEqual(calls.at(-1).messages, tool)
  const audit = JSON.stringify(await api("trust/audit"))
  assert.ok(!audit.includes(LEGEND))
  assert.ok(audit.includes(`${ROUTE} and ${NAME} or ~3~`))
}
const aliased = { content: "~1~ and ~2~ or ~3~", tool_calls: [{ function: { arguments: '{"id":"~2~"}' } }] }

test("ai-chat sends the shorter copy and keeps the stored prompt", async t => {
  const core = server(t, aliased), { api } = core, model = "gpt-6.3-astra"
  await api("ai/keys/global/openai", { api_key: "shared-2000" }, { method: "PUT" })
  await api("config", { allow_paid_fallback: true, providers: { chat: { type: "openai_compatible", model,
    options: { base_url: "https://api.openai.com/v1", api_key_env: "OPENAI_API_KEY" } } } }, { method: "PUT" })
  const prompt = "Stored  \n\n\n\n" + log
  await api("tasks/submit", { id: "job", prompt, provider: "chat", model })
  const { token } = await api("nodes/tokens", {})
  await api("nodes/register", { node_id: "cpu", providers: ["chat"], ai_proxy: true,
    requires_env: { chat: "OPENAI_API_KEY" } }, { token })
  const { lease_id, task } = await api("nodes/cpu/claim", {}, { token })
  assert.equal(task.prompt, prompt)
  await chat(core, "nodes/ai-chat", { provider: "chat", model, lease_id }, token)
  assert.equal((await api("jobs/job")).prompt, prompt)
})

test("workers-ai sends the shorter copy and refuses an expanded credential", async t => {
  const reply = { ...aliased }
  const core = server(t, reply), { api } = core, secret = "cloudflare-secret-token-1234"
  await api("workers-ai/connect", { account_id: "demo", token: secret })
  await api("config", { allow_paid_fallback: true, providers: { workers_ai: { model: "@cf/test" } } }, { method: "PUT" })
  const { token } = await api("nodes/tokens", {})
  await api("nodes/register", { node_id: "cpu", providers: ["workers_ai"] }, { token })
  await chat(core, "nodes/workers-ai", { model: "@cf/test" }, token)
  const messages = [user(`use ${secret} `.repeat(20))]
  await api("nodes/workers-ai", { model: "@cf/test", messages }, { token, status: 502 })
  assert.match(core.calls.at(-1).messages[0].content, /~1~=cloudflare-secret-token-1234/)
})

for (const [op, sent] of [["compressPrompt", 0], ["expandReply", 1]]) test(`a failure in ${op} gives 503`, async t => {
  const { api, calls } = server(t, aliased, {}, [op]), model = "gpt-6.3-astra", messages = [system, user(log)]
  const unavailable = { error: "Blasto runtime unavailable" }
  await api("ai/keys/global/openai", { api_key: "shared-2000" }, { method: "PUT" })
  await api("workers-ai/connect", { account_id: "demo", token: "cloudflare-token" })
  await api("config", { allow_paid_fallback: true, providers: { workers_ai: { model: "@cf/test" },
    chat: { type: "openai_compatible", model,
      options: { base_url: "https://api.openai.com/v1", api_key_env: "OPENAI_API_KEY" } } } }, { method: "PUT" })
  await api("tasks/submit", { id: "job", prompt: "Go", provider: "chat", model })
  const { token } = await api("nodes/tokens", {})
  await api("nodes/register", { node_id: "cpu", providers: ["chat", "workers_ai"], ai_proxy: true,
    requires_env: { chat: "OPENAI_API_KEY" } }, { token })
  const { lease_id } = await api("nodes/cpu/claim", {}, { token })
  assert.deepEqual(await api("nodes/ai-chat", { provider: "chat", model, lease_id, messages }, { token, status: 503 }), unavailable)
  assert.equal(calls.length, sent)
  assert.deepEqual(await api("nodes/workers-ai", { model: "@cf/test", messages }, { token, status: 503 }), unavailable)
  assert.equal(calls.length, 2 * sent)
})

const scope = "service:owner", secret = "BLASTO_AI_" + Buffer.from(scope).toString("hex")
const provider = { [secret]: JSON.stringify({ provider: "openai", api_key: "private", model: "gpt-6.3-astra" }) }
const docs = [{ id: "report", title: "Reports", body: `Choose  Export on ${NAME}.  \n\n\n\nDone.` }]
const question = user(`Reports on ${NAME} and ${ROUTE}?  \n\n\n\nThanks`)
const turns = [...Array(6).fill([question, { role: "assistant", content: `See ${NAME} and ${ROUTE}.` }]).flat(), question]
const prefix = JSON.stringify({ index: [["report", "Reports"]],
  articles: [{ ...docs[0], category: "", summary: "" }] }).slice(0, -1) + ',"conversation":'

test("help keeps its articles and shortens only the conversation", async t => {
  const { api, calls } = server(t, { content: "Export ~2~ [report]" }, provider)
  const body = { product: "bots", messages: turns, docs }
  assert.equal((await api("help/ask", body)).answer, `Export ${NAME} [report]`)
  const [{ messages: [instructions, { content }] }] = calls
  assert.match(instructions.content, /^Answer the last question/)
  assert.ok(content.startsWith(prefix))
  const { conversation } = JSON.parse(content)
  assert.equal(conversation[0].content, `${LEGEND} ~1~=${ROUTE} ~2~=${NAME}\nReports on ~2~ and ~1~?\n\nThanks`)
  assert.equal(conversation[1].content, "See ~2~ and ~1~.")
  await api("help/ask", { ...body, docs: [{ ...docs[0], body: "See ~/reports" }] })
  assert.deepEqual(JSON.parse(calls[1].messages[1].content).conversation, turns)
  assert.equal(calls[1].messages[0].content, instructions.content)
})

test("help gives excerpts when the expanded answer is too long, as it does without aliases", async t => {
  const { api } = server(t, { content: "~2~".repeat(1000) }, provider)
  const { ai_configured, answer } = await api("help/ask", { product: "bots", messages: turns, docs })
  assert.equal(ai_configured, false)
  assert.ok(answer.length <= 4000)
})

test("help fails instead of answering when the program fails", async () => {
  const original = globalThis.fetch
  let sent = 0
  globalThis.fetch = async () => {
    sent++
    return Response.json({ choices: [{ message: { content: "Export ~2~ [report]" } }] })
  }
  try {
    for (const [op, count] of [["compressPrompt", 0], ["expandReply", 1]]) {
      const restore = faultBlastoOps([op])
      try {
        await assert.rejects(help.ask(provider, scope, "en", { product: "bots", messages: turns, docs }),
          { name: "BlastoRuntimeError" })
      } finally { restore() }
      assert.equal(sent, count)
    }
  } finally { globalThis.fetch = original }
})
