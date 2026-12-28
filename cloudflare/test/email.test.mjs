import assert from "node:assert/strict"
import { licenseEnv, licenseStorage } from "./licensed.mjs"
import test from "node:test"
import { readFileSync } from "node:fs"
import { buildSync } from "esbuild"
import { alias } from "./fixtures/sql.mjs"
import { faultBlastoOps } from "./fixtures/blasto_fault.mjs"

globalThis.BLASTO_PROGRAM = new WebAssembly.Module(readFileSync("generated/blasto/program.wasm"))
const source = buildSync({ stdin: { contents: 'export * from "./src/email";export * from "./src/auth"', resolveDir: process.cwd() },
  bundle: true, format: "esm", write: false, alias }).outputFiles[0].text
const { account, mailRoute, notifier, outbox, send, signedIn, smtpDeliver, transport } =
  await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"))

function workspace() {
  const store = new Map()
  const fleet = { get: key => structuredClone(store.get(key) ?? null),
    put: (key, value) => store.set(key, structuredClone(value)), trust: (_u, _o, fn) => fn({ gate: () => ({}), paused: () => false }), storageReady: true, connected: () => true }
  const notify = notifier({}, () => {})
  const call = (path, data, method = data ? "POST" : "GET") =>
    mailRoute(fleet, { BLASTO_CONNECTOR_KEY: "test-encryption" }, fleet.get("owner"), method, "/api/" + path, data ?? {}, notify)
  return { fleet, notify, call }
}

test("owner codes expire, are rate limited and single use, and reset signs out old sessions", async () => {
  const { fleet, notify, call } = workspace()
  const email = "owner@example.org"
  const result = await account(fleet, null, "/auth/setup", "POST", { invite_code: "TEST", username: "owner", password: "initial", email },
    false, false, undefined, false, notify, { BLASTO_INVITE_CODES: "TEST" })
  const request = new Request("https://core.example.org", { headers: { Cookie: result.headers.get("Set-Cookie") } })
  assert.ok(await signedIn(fleet.get("owner"), request))
  const session = request.headers.get("Cookie").split(";")[0]
  assert.match(session, /^blasto_core=/)
  const legacy = session.replace("blasto_core=", "foreman=")
  request.headers.set("Cookie", legacy)
  assert.ok(await signedIn(fleet.get("owner"), request))
  request.headers.set("Cookie", legacy + "; blasto_core=invalid")
  assert.equal(await signedIn(fleet.get("owner"), request), false)
  request.headers.set("Cookie", session)
  const logout = await account(fleet, fleet.get("owner"), "/auth/logout", "POST", {}, true, true)
  assert.deepEqual(logout.headers.getSetCookie().map(value => value.split("=")[0]), ["blasto_core", "foreman"])
  assert.deepEqual(outbox.map(m => m.kind), ["welcome_signup", "email_verification"])
  const verify = "auth/verify-email/confirm", token = outbox.at(-1).text.split(" ").at(-1)
  assert.ok((await call(verify, { token })).ok)
  assert.equal((await call(verify, { token })).status, 400)
  assert.ok((await (await call("email/status")).json()).verified)
  const forgot = "auth/forgot-password"
  const unknown = await (await call(forgot, { email: "unknown@example.org" })).json()
  const known = await (await call(forgot, { email })).json()
  assert.deepEqual(unknown, known)
  assert.equal(known.ok, true)
  assert.equal(typeof known.mail_configured, "boolean")
  assert.equal(known.recovery_email_set, true)
  await call(forgot, { email })
  assert.equal(outbox.length, 3)
  const data = { token: outbox.at(-1).text.split(" ").at(-1), password: "changed" }
  const reset = "auth/reset-password", owner = fleet.get("owner")
  assert.ok(!JSON.stringify(owner).includes(data.token))
  assert.equal(owner.password_reset.expires - owner.password_reset.issued, 1800000)
  fleet.put("owner", { ...owner, password_reset: { ...owner.password_reset, expires: Date.now() } })
  assert.equal((await call(reset, data)).status, 400)
  fleet.put("owner", owner)
  const responses = await Promise.all([call(reset, data), call(reset, data)])
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 400])
  assert.equal((await call(reset, data)).status, 400)
  assert.equal(outbox.at(-1).kind, "security_alert")
  assert.equal(await signedIn(fleet.get("owner"), request), false)
})

test("walkthrough, preferences, test delivery and binding format", async () => {
  const { fleet, call } = workspace()
  fleet.put("owner", { email: "owner@example.org" })
  const guide = "setup/walkthrough"
  await call(guide + "/progress", { client: "vibe-app", dismissed: true })
  const result = await (await call(guide)).json()
  assert.equal(result.progress.dismissed, true)
  assert.deepEqual(result.steps.map(s => s.status), ["complete","complete","pending","complete","optional","complete"])
  for (const client of ["bots-mobile", "vibe-mobile", "bots-app"]) {
    const progress = await (await call(guide + "/progress", { client })).json()
    assert.ok(progress.progress.clients.includes(client))
  }
  const prefs = "notifications/email/preferences"
  await call(prefs, { activity: false, security: false }, "PUT")
  assert.equal((await (await call(prefs)).json()).activity, false)
  for (const event of ["project_invite", "milestone", "2fa_disabled"]) await call("email/event", { event })
  assert.equal((await (await call("email/test", {})).json()).mode, "outbox")
  assert.deepEqual(outbox.slice(-3).map(m => m.kind), ["invite","security_alert","notification"])
  for (const m of outbox) assert.ok(m.text.includes("Blasto") && m.html.includes("Blasto"))
  let delivered
  await send({ EMAIL: { send: async m => delivered = m } }, "owner@example.org", "notification", "<test>")
  assert.ok(delivered.from.email && delivered.from.name && delivered.replyTo)
  assert.ok(delivered.html.includes("&lt;test&gt;") && delivered.text.includes("<test>"))
})

test("Worker router protects administrative mail operations and permits public recovery", async () => {
  const script = buildSync({ entryPoints: ["src/core_do.ts"], bundle: true, format: "esm",
    alias, external: ["cloudflare:workers"], write: false }).outputFiles[0].text
    .replace('import { DurableObject } from "cloudflare:workers";', "class DurableObject {}")
  const { ForemanState } = await import("data:text/javascript;base64," + Buffer.from(script).toString("base64"))
  const { fleet } = workspace()
  fleet.put("owner", { email: "owner@example.org" })
  const state = Object.assign(Object.create(ForemanState.prototype), {
    env: { CORE_API_TOKEN: "test-admin", ...licenseEnv }, ctx: { storage: licenseStorage() }, fleet, initialize() {},
    access: { identify: (digest, bearer) => bearer ? { user: { id: "owner" }, kind: "service" } : null, authorize() {} },
    // Core is not frozen and these are not migration calls.
    cutover: { inFlight: 0, answer: async () => null, held: () => null },
  })
  const call = (path, method, token) => state.fetch(new Request("https://core.example.org/api/" + path, {
    method, headers: token ? { Authorization: "Bearer " + token } : {},
  }))
  assert.equal((await call("email/status", "GET")).status, 401)
  assert.equal((await call("email/test", "POST", "node-token")).status, 401)
  state.env.FOREMAN_API_TOKEN = "legacy-admin"
  assert.equal((await call("email/test", "POST", "legacy-admin")).status, 401)
  assert.equal((await call("email/test", "POST", "test-admin")).status, 200)
  delete state.env.CORE_API_TOKEN
  assert.equal((await call("email/test", "POST", "legacy-admin")).status, 200)
  const forgotBody = await (await call("auth/forgot-password", "POST")).json()
  assert.equal(forgotBody.ok, true)
  assert.equal(typeof forgotBody.mail_configured, "boolean")
  assert.equal(forgotBody.recovery_email_set, true)
})

test("provider config is encrypted, redacted and selectable", async () => {
  const { fleet, call } = workspace()
  fleet.put("owner", { email: "owner@example.org" })
  const secret = "gmail-secret-token"
  const saved = await (await call("email/config", { provider: "gmail", token: secret, transport: "api",
    from: "owner@example.org" }, "PUT")).json()
  assert.equal(saved.ok, true)
  assert.equal(saved.mode, "gmail")
  assert.equal(saved.config.has_token, true)
  assert.equal(JSON.stringify(saved).includes(secret), false)
  const stored = fleet.get("email_provider")
  assert.ok(stored.sealed)
  assert.equal(JSON.stringify(stored).includes(secret), false)
  const status = await (await call("email/status")).json()
  assert.equal(status.mode, "gmail")
  assert.equal(status.provider, "gmail")
  assert.equal(status.configured, true)
  assert.equal(JSON.stringify(status).includes(secret), false)
  assert.equal("token" in status.config, false)
  const config = await (await call("email/config")).json()
  assert.deepEqual(config.providers, ["cloudflare", "gmail", "microsoft", "apple", "smtp"])
  const guide = await (await call("setup/walkthrough")).json()
  assert.equal(guide.steps[2].title, "Email delivery")
})

test("gmail, graph, apple and smtp sending paths", async () => {
  const { fleet, call } = workspace()
  fleet.put("owner", { email: "owner@example.org" })
  const posts = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    posts.push({ url: String(url), auth: init.headers.Authorization, body: JSON.parse(init.body) })
    return new Response("{}", { status: 200 })
  }
  try {
    await call("email/config", { provider: "gmail", token: "gmail-token", transport: "api", from: "owner@example.org" }, "PUT")
    assert.deepEqual(await (await call("email/test", {})).json(), { ok: true, mode: "gmail" })
    assert.equal(posts.at(-1).url, "https://www.googleapis.com/gmail/v1/users/me/messages/send")
    assert.equal(posts.at(-1).auth, "Bearer gmail-token")
    assert.ok(posts.at(-1).body.raw)
    await call("email/config", { provider: "microsoft", token: "graph-token", transport: "graph", from: "owner@example.org" }, "PUT")
    assert.equal((await (await call("email/test", {})).json()).mode, "microsoft")
    assert.equal(posts.at(-1).url, "https://graph.microsoft.com/v1.0/me/sendMail")
    assert.equal(posts.at(-1).body.message.toRecipients[0].emailAddress.address, "owner@example.org")
  } finally {
    globalThis.fetch = original
  }
  const delivered = []
  transport.smtp = async (config, payload) => delivered.push({ provider: config.provider, host: config.smtp_host, to: payload.to }) || true
  await call("email/config", { provider: "apple", username: "owner@icloud.com", password: "icloud-secret",
    from: "owner@icloud.com" }, "PUT")
  assert.equal((await (await call("email/test", {})).json()).mode, "apple")
  assert.equal(delivered.at(-1).provider, "apple")
  await call("email/config", { provider: "smtp", smtp_host: "smtp.example.org", smtp_port: 587,
    username: "owner@example.org", password: "smtp-secret", from: "owner@example.org" }, "PUT")
  assert.equal((await (await call("email/test", {})).json()).mode, "smtp")
  assert.equal(delivered.at(-1).host, "smtp.example.org")
  assert.equal(JSON.stringify(fleet.get("email_provider")).includes("smtp-secret"), false)
})

// A mail server that answers each line. It records what it got before and after encryption, and can split its replies.
function mailServer({ replies = {}, split = false, close = false } = {}) {
  const got = { address: null, options: null, plain: [], secret: [], closed: 0 }
  const answers = { EHLO: "250-mail.example.org\r\n250-SIZE 1000\r\n250 AUTH LOGIN\r\n", STARTTLS: "220 go\r\n", AUTH: "334 VXNlcm5hbWU6\r\n",
    MAIL: "250 ok\r\n", RCPT: "250 ok\r\n", DATA: "354 go\r\n", BODY: "250 queued\r\n", QUIT: "221 bye\r\n", USER: "334 UGFzc3dvcmQ6\r\n", PASS: "235 ok\r\n", ...replies }
  const wire = (lines, greeting) => {
    let out, text = "", next = "", ended = false
    const say = reply => {
      const bytes = new TextEncoder().encode(reply)
      if (split) for (const byte of bytes) out.enqueue(Uint8Array.of(byte))
      else if (bytes.length) out.enqueue(bytes)
    }
    return {
      readable: new ReadableStream({ start(controller) { out = controller; say(greeting) } }),
      writable: new WritableStream({ write(chunk) {
        text += new TextDecoder().decode(chunk)
        const end = next === "BODY" ? "\r\n.\r\n" : "\r\n"
        for (let at; !ended && (at = text.indexOf(end)) >= 0;) {
          const line = text.slice(0, at)
          text = text.slice(at + end.length)
          lines.push(line)
          const verb = next || line.split(" ")[0]
          next = { AUTH: "USER", USER: "PASS", DATA: "BODY" }[verb] || ""
          if (close === verb) { ended = true; out.close() } else say(answers[verb])
        }
      } }),
      startTls: () => wire(got.secret, ""),
      close: async () => { got.closed++ },
    }
  }
  return { got, connect: (address, options) => { Object.assign(got, { address, options }); return wire(got.plain, "220 ready\r\n") } }
}
const smtpConfig = { provider: "smtp", smtp_host: "smtp.example.org", smtp_port: 2525, username: "sam", password: "test_secret" }
const letter = { to: "ana@example.org", from: { email: "core@example.org", name: "Core" }, replyTo: "help@example.org",
  subject: "Hello", html: "<p>Hi</p>", text: "Hi\n.\n.hidden" }

test("smtp mail signs in only after encryption and reads replies that arrive in pieces", async () => {
  for (const split of [false, true]) {
    const { got, connect } = mailServer({ split })
    assert.equal(await smtpDeliver(smtpConfig, letter, connect), true)
    assert.deepEqual(got.address, { hostname: "smtp.example.org", port: 2525 })
    assert.equal(got.options.secureTransport, "starttls")
    assert.deepEqual(got.plain, ["EHLO blasto.core", "STARTTLS"])
    assert.deepEqual(got.secret.slice(0, 7), ["EHLO blasto.core", "AUTH LOGIN", btoa("sam"), btoa("test_secret"),
      "MAIL FROM:<core@example.org>", "RCPT TO:<ana@example.org>", "DATA"])
    // A line that is only a dot would end the message, so it gets a second one.
    assert.match(got.secret[7], /\r\n\r\nHi\r\n\.\.\r\n\.\.hidden\r\n--blasto\r\n/)
    assert.deepEqual(got.secret.slice(8), ["QUIT"])
    assert.equal(got.closed, 1)
  }
})

test("smtp mail stops when the server refuses a step, and never signs in without encryption", async () => {
  const stops = [["STARTTLS", "454 not now\r\n", 2, 0], ["STARTTLS", "220 go\r\n250 injected\r\n", 2, 0], ["PASS", "535 no\r\n", 2, 4],
    ["RCPT", "550 unknown\r\n", 2, 6], ["BODY", "554 spam\r\n", 2, 8]]
  for (const [step, reply, plain, secret] of stops) {
    const { got, connect } = mailServer({ replies: { [step]: reply } })
    await assert.rejects(smtpDeliver(smtpConfig, letter, connect), { message: "smtp" }, step)
    assert.deepEqual([got.plain.length, got.secret.length, got.closed], [plain, secret, 1], step)
  }
  const gone = mailServer({ close: "AUTH" })
  await assert.rejects(smtpDeliver(smtpConfig, letter, gone.connect), { message: "smtp" })
  // The server already has the message when it hangs up on the goodbye.
  const quit = mailServer({ close: "QUIT" })
  assert.equal(await smtpDeliver(smtpConfig, letter, quit.connect), true)
})

test("a policy that fails while mail is sent is a server error, not a refused message", async () => {
  const { fleet, call } = workspace()
  fleet.put("owner", { email: "owner@example.org" })
  await call("email/config", { ...smtpConfig, from: "owner@example.org" }, "PUT")
  transport.smtp = (config, payload) => smtpDeliver(config, payload, mailServer().connect)
  assert.equal((await (await call("email/test", {})).json()).ok, true)
  const restore = faultBlastoOps(["mailStep"])
  try {
    await assert.rejects(call("email/test", {}), error => error.name === "BlastoRuntimeError")
  } finally { restore() }
})

test("password reset accepts the owner user email when it differs from the saved recovery email", async () => {
  const { fleet, call } = workspace()
  fleet.put("owner", { email: "recovery@example.org" })
  fleet.put("users", { owner: { id: "owner", email: "signin@example.org" } })
  outbox.length = 0
  const body = await (await call("auth/forgot-password", { email: "signin@example.org" })).json()
  assert.equal(body.ok, true)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(outbox.length, 1)
  assert.equal(outbox[0].to, "signin@example.org")
  assert.equal(outbox[0].kind, "password_reset")
  const unknown = await (await call("auth/forgot-password", { email: "stranger@example.org" })).json()
  assert.equal(unknown.ok, true)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(outbox.length, 1)
})

test("policy runtime failures while saving email config propagate instead of HTTP 400", async () => {
  const { fleet, call } = workspace()
  fleet.put("owner", { email: "owner@example.org" })
  const smtp = { provider: "smtp", smtp_host: "smtp.example.org", smtp_port: 587, username: "u", password: "p", from: "owner@example.org" }
  const restore = faultBlastoOps(["mailPort"])
  try {
    await assert.rejects(call("email/config", smtp, "PUT"), error => error.name === "BlastoRuntimeError")
  } finally { restore() }
  // An invalid configuration is still refused with 400, and a valid one still saves.
  assert.equal((await call("email/config", { ...smtp, smtp_host: "" }, "PUT")).status, 400)
  assert.equal((await call("email/config", smtp, "PUT")).status, 200)
})
