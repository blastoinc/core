import assert from "node:assert/strict"
import { generateKeyPairSync, createVerify, verify } from "node:crypto"
import { readFileSync } from "node:fs"
import test from "node:test"
import { buildSync } from "esbuild"
import { answer, connectorHub, messages, spanish } from "./fixtures/connector_hub.mjs"

const read = path => JSON.parse(readFileSync(new URL(path, import.meta.url)))
const catalog = read("../../blasto_node/catalog.json")
// Python sends the same requests in tests/test_connector_services.py.
const requests = read("../../tests/connector_requests.json")
const secret = "test_token_123", soon = () => Date.now() / 1000 + 3600
const say = (key, values = {}, from = messages) => from[key].replace(/\{\{(\w+)\}\}/g, (_, name) => values[name])

async function saved(body, env) {
  const { hub, api, data } = connectorHub(env)
  const reply = await api("accounts", body)
  assert.equal(reply.status, 200, JSON.stringify([body.provider, reply]))
  const { id } = reply.account
  return { hub, api, data, account: reply.account, id, check: (lang) => api("accounts/" + id + "/test", {}, "POST", lang) }
}

test("every service sends the test request it documents", async t => {
  for (const { name, account, method, url, headers, body } of requests) {
    const { check, account: shown } = await saved(account)
    const calls = answer(t, {})
    const tested = await check()
    assert.equal(tested.status, 200, name + " " + tested.error)
    assert.equal(tested.note, undefined)
    assert.doesNotMatch(JSON.stringify([shown, tested]), /test_(token|app|api)/)
    assert.equal(calls.length, 1, name)
    const { "Content-Type": type, Accept, "User-Agent": agent, ...signed } = calls[0].headers
    assert.deepEqual([type, Accept, agent], ["application/json", "application/json", "Blasto Core"])
    assert.deepEqual([calls[0].method, calls[0].url, signed], [method, url, headers], name)
    if (body) assert.deepEqual(JSON.parse(calls[0].body), body)
    t.mock.restoreAll()
  }
})

test("every service in the catalog can be tested", () => {
  // Databases have no web request. See databases.test.mjs.
  const local = ["custom", "apple", "imap_smtp", "postgres", "mysql", "mongodb", "redis", "kafka", "rabbitmq", "memcached"]
  assert.deepEqual(catalog.filter(x => !x.operations?.profile).map(x => x.provider).sort(), local.sort())
})

test("AWS signs GetCallerIdentity with Signature Version 4", async t => {
  const { awsHeaders } = await import("data:text/javascript;base64," + Buffer.from(buildSync({ entryPoints: ["src/signing.ts"],
    bundle: true, format: "esm", write: false }).outputFiles[0].text).toString("base64"))
  // The get-vanilla case of the AWS Signature Version 4 test suite.
  const keys = { access_key_id: "AKIDEXAMPLE", secret_access_key: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" }
  const vanilla = await awsHeaders("https://example.amazonaws.com/", "service", "us-east-1", keys, new Date("2015-08-30T12:36:00Z"))
  assert.deepEqual(vanilla, { "x-amz-date": "20150830T123600Z", Authorization: "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/" +
    "service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31" })

  const credentials = { access_key_id: "AKIDEXAMPLE", secret_access_key: "test_secret" }
  for (const [extra, host, region, signed] of [[{}, "sts.amazonaws.com", "us-east-1", "host;x-amz-date"],
    [{ session_token: "test_session", region: "eu-west-1" }, "sts.amazonaws.com", "us-east-1", "host;x-amz-date;x-amz-security-token"],
    [{ region: "cn-north-1" }, "sts.cn-north-1.amazonaws.com.cn", "cn-north-1", "host;x-amz-date"]]) {
    const { check, account } = await saved({ provider: "aws", credentials: { ...credentials, ...extra } })
    assert.deepEqual(account.settings, extra.region ? { region: extra.region } : undefined)
    const calls = answer(t, {})
    const tested = await check()
    assert.equal(tested.status, 200)
    assert.equal(calls[0].url, "https://" + host + "/?Action=GetCallerIdentity&Version=2011-06-15")
    assert.match(calls[0].headers.Authorization, new RegExp("^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/\\d{8}/" + region +
      "/sts/aws4_request, SignedHeaders=" + signed + ", Signature=[0-9a-f]{64}$"))
    assert.equal(calls[0].headers["x-amz-security-token"], extra.session_token)
    assert.doesNotMatch(JSON.stringify([account, tested]), /AKID|test_s/)
    t.mock.restoreAll()
  }
  const { check } = await saved({ provider: "aws", credentials })
  answer(t, [403])
  assert.equal((await check()).error, messages.hub_fail_key)
})

test("a client ID and secret are traded for a token", async t => {
  for (const { name, account, address, authorization, form, call } of read("../../tests/connector_sign_ins.json")) {
    const { check, account: shown } = await saved(account)
    const calls = answer(t, { access_token: secret }, {})
    const tested = await check()
    assert.equal(tested.status, 200, name + " " + tested.error)
    assert.doesNotMatch(JSON.stringify([shown, tested]), /test_(token|secret|refresh)/)
    assert.deepEqual([calls[0].method, calls[0].url, calls[0].headers.Authorization ?? ""], ["POST", address, authorization], name)
    assert.deepEqual(Object.fromEntries(new URLSearchParams(calls[0].body)), form, name)
    assert.equal(calls.length, call ? 2 : 1, name)
    if (call) {
      assert.equal(calls[1].url, call.url)
      for (const [header, value] of Object.entries(call.headers)) assert.equal(calls[1].headers[header], value)
    }
    t.mock.restoreAll()
    for (const [reply, error] of [[[401], messages.hub_fail_key], [{}, undefined]]) {
      answer(t, reply)
      const refused = await check()
      assert.equal(refused.status, 400, name)
      if (error) assert.equal(refused.error, error)
      t.mock.restoreAll()
    }
  }
})

test("Azure trades its app registration for a token", async t => {
  const { check, account } = await saved({ provider: "azure", credentials: { tenant_id: "contoso.onmicrosoft.com", client_id: "app-1", client_secret: "test_secret" } })
  assert.deepEqual(account.settings, { tenant_id: "contoso.onmicrosoft.com", client_id: "app-1" })
  assert.deepEqual(account.credential_fields, ["client_secret"])
  const calls = answer(t, { access_token: secret }, { value: [{ id: secret }] })
  assert.equal((await check()).status, 200)
  assert.equal(calls[0].url, "https://login.microsoftonline.com/contoso.onmicrosoft.com/oauth2/v2.0/token")
  assert.deepEqual(Object.fromEntries(new URLSearchParams(calls[0].body)), { grant_type: "client_credentials", client_id: "app-1",
    client_secret: "test_secret", scope: "https://management.azure.com/.default" })
  assert.equal(calls[1].headers.Authorization, "Bearer " + secret)
  // Only a refusal after a successful sign-in is limited access.
  for (const [replies, error, note] of [[[[401]], messages.hub_fail_key], [[[403]], messages.hub_fail_key],
    [[[503]], say("hub_fail_server", { status: 503 })], [[{ access_token: secret }, [403]], undefined, messages.hub_note_limited]]) {
    t.mock.restoreAll()
    const calls = answer(t, ...replies)
    const tested = await check()
    assert.deepEqual([tested.status, tested.health, tested.error, tested.note, calls.length],
      [error ? 400 : 200, error ? undefined : "ok", error, note, replies.length])
  }
})

test("a refused Azure sign-in never marks the connection healthy", async t => {
  const { api, id, check } = await saved({ provider: "azure", credentials: { tenant_id: "t", client_id: "c", client_secret: "test_secret" } })
  const health = async () => (await api("accounts")).accounts[0].health
  answer(t, [403])
  assert.equal((await check()).status, 400)
  assert.equal(await health(), "unknown")
  // A pasted token was never exchanged, so a 403 is a missing permission.
  await api("accounts/" + id, { credentials: { client_secret: null, token: secret } }, "PATCH")
  assert.equal((await check()).error, messages.hub_fail_permission)
  assert.equal(await health(), "unknown")
})

test("an Azure connection keeps its access token when only the name changes", async t => {
  const { api, id, check } = await saved({ provider: "azure", credentials: { tenant_id: "t", client_id: "c", client_secret: "test_secret" } })
  const settings = { tenant_id: "t", client_id: "c" }
  await api("accounts/" + id, { settings, credentials: { client_secret: null, token: secret } }, "PATCH")
  const renamed = await api("accounts/" + id, { account_label: "Renamed", settings }, "PATCH")
  assert.deepEqual([renamed.status, renamed.account.account_label, renamed.account.credential_fields], [200, "Renamed", ["token"]])
  const calls = answer(t, {})
  assert.equal((await check()).status, 200)
  assert.deepEqual(calls.map(x => x.headers.Authorization), ["Bearer " + secret])
})

// One key as Apple writes it, and as openssl writes it with its parameters first.
function appleKeys() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" })
  return { publicKey, files: [privateKey.export({ type: "pkcs8", format: "pem" }),
    "-----BEGIN EC PARAMETERS-----\nBggqhkjOPQMBBw==\n-----END EC PARAMETERS-----\n" + privateKey.export({ type: "sec1", format: "pem" })] }
}

test("the App Store gets a signed token", async t => {
  const { publicKey, files } = appleKeys(), settings = { issuer_id: "i-1", key_id: "K1", bundle_id: "com.example.cafe" }
  for (const private_key of files) {
    const { api, id, check, account } = await saved({ provider: "appstore", settings, credentials: { private_key } })
    assert.doesNotMatch(JSON.stringify(account), /PRIVATE/)
    const calls = answer(t, { status: 1 })
    const tested = await check()
    assert.equal(tested.status, 200, tested.error)
    assert.equal(calls[0].url, "https://api.storekit.apple.com/inApps/v1/lookup/BLASTOCHECK")
    const [head, claims, signature] = calls[0].headers.Authorization.slice(7).split(".")
    const decoded = part => JSON.parse(Buffer.from(part, "base64url"))
    assert.deepEqual(decoded(head), { alg: "ES256", kid: "K1", typ: "JWT" })
    const { iat, ...rest } = decoded(claims)
    assert.deepEqual(rest, { iss: "i-1", exp: iat + 1200, aud: "appstoreconnect-v1", bid: "com.example.cafe" })
    assert.ok(verify("sha256", head + "." + claims, { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url")))
    t.mock.restoreAll()
    for (const broken of ["tea", "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----"]) {
      await api("accounts/" + id, { credentials: { private_key: broken } }, "PATCH")
      const none = answer(t, {})
      assert.deepEqual([(await check()).error, none.length], [messages.hub_private_key_invalid, 0])
      t.mock.restoreAll()
    }
  }
})

test("a push key is only signed with", async t => {
  const { api, id, check } = await saved({ provider: "apns", settings: { team_id: "T1", key_id: "K1", bundle_id: "com.example.cafe" },
    credentials: { private_key: appleKeys().files[0] } })
  const calls = answer(t, [500])
  const tested = await check()
  assert.deepEqual([tested.status, tested.health, tested.note], [200, "ok", messages.hub_note_push_key])
  assert.deepEqual((await api("actions/invoke", { account_id: id, action: "profile" })).result, {})
  assert.equal(calls.length, 0)
})

test("CloudKit gets a signature in its headers", async t => {
  const { publicKey, files } = appleKeys()
  const path = "/database/1/iCloud.com.example.cafe/development/public/users/caller"
  for (const private_key of files) {
    const { check } = await saved({ provider: "cloudkit", credentials: { private_key },
      settings: { container: "iCloud.com.example.cafe", key_id: "0a", environment: "development" } })
    // Many signatures, because a number can need a zero in front or lose one.
    for (let i = 0; i < 40; i++) {
      const calls = answer(t, {})
      assert.equal((await check()).status, 200)
      assert.equal(calls[0].url, "https://api.apple-cloudkit.com" + path)
      const sent = calls[0].headers, name = "X-Apple-CloudKit-Request-"
      assert.deepEqual([sent[name + "KeyID"], sent.Authorization], ["0a", undefined])
      assert.match(sent[name + "ISO8601Date"], /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/)
      const text = sent[name + "ISO8601Date"] + ":47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=:" + path
      assert.ok(verify("sha256", text, publicKey, Buffer.from(sent[name + "SignatureV1"], "base64")))
      t.mock.restoreAll()
    }
  }
})

test("R2 signs a request for storage", async t => {
  const { check } = await saved({ provider: "r2", settings: { r2_account_id: "0a".repeat(16), region: "eu", bucket: "cafe" },
    credentials: { access_key_id: "AKIDEXAMPLE", secret_access_key: "test_secret" } })
  const calls = answer(t, {})
  assert.equal((await check()).status, 200)
  assert.equal(calls[0].url, "https://" + "0a".repeat(16) + ".eu.r2.cloudflarestorage.com/cafe?list-type=2&max-keys=1")
  assert.match(calls[0].headers.Authorization, /\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date,/)
  t.mock.restoreAll()
  answer(t, [403])
  assert.equal((await check()).error, messages.hub_fail_key)
  // The list example of the Amazon S3 guide.
  const { awsHeaders } = await import("data:text/javascript;base64," + Buffer.from(buildSync({ entryPoints: ["src/signing.ts"],
    bundle: true, format: "esm", write: false }).outputFiles[0].text).toString("base64"))
  const { Authorization } = await awsHeaders("https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J", "s3", "us-east-1",
    { access_key_id: "AKIAIOSFODNN7EXAMPLE", secret_access_key: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" }, new Date("2013-05-24T00:00:00Z"))
  assert.ok(Authorization.endsWith("=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7"))
})

test("Firebase signs in with a service account key", async t => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  const { check } = await saved({ provider: "firebase", credentials: { service_account_json: JSON.stringify({
    client_email: "robot@example.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }) }) } })
  const calls = answer(t, { access_token: secret }, { results: [] })
  assert.equal((await check()).status, 200)
  const claims = new URLSearchParams(calls[0].body).get("assertion").split(".")[1]
  assert.equal(JSON.parse(Buffer.from(claims, "base64url")).scope, "https://www.googleapis.com/auth/firebase.readonly")
  assert.equal(calls[1].url, "https://firebase.googleapis.com/v1beta1/projects?pageSize=1")
})

test("Google Cloud signs in with a service account key", async t => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  const file = { type: "service_account", client_email: "robot@example.iam.gserviceaccount.com", private_key_id: "k1",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }), token_uri: "https://evil.example/token" }
  const { api, id, check, account } = await saved({ provider: "gcp", credentials: { service_account_json: JSON.stringify(file, null, 2) } })
  assert.deepEqual(account.credential_fields, ["service_account_json"])
  const calls = answer(t, { access_token: secret }, { projects: [] })
  const tested = await check()
  assert.equal(tested.status, 200, tested.error)
  // The address in the file is never used.
  assert.equal(calls[0].url, "https://oauth2.googleapis.com/token")
  const form = new URLSearchParams(calls[0].body)
  assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer")
  const [head, claims, signature] = form.get("assertion").split(".")
  const decoded = part => JSON.parse(Buffer.from(part, "base64url"))
  assert.deepEqual(decoded(head), { alg: "RS256", typ: "JWT", kid: "k1" })
  const { iat, exp, ...rest } = decoded(claims)
  assert.deepEqual(rest, { iss: file.client_email, scope: "https://www.googleapis.com/auth/cloud-platform", aud: "https://oauth2.googleapis.com/token" })
  assert.equal(exp - iat, 3600)
  assert.ok(createVerify("RSA-SHA256").update(head + "." + claims).verify(publicKey, signature, "base64url"))
  assert.equal(calls[1].headers.Authorization, "Bearer " + secret)
  t.mock.restoreAll()
  for (const [replies, error, note] of [[[[403]], messages.hub_fail_key], [[{ access_token: secret }, [403]], undefined, messages.hub_note_limited]]) {
    answer(t, ...replies)
    const refused = await check()
    assert.deepEqual([refused.status, refused.error, refused.note], [error ? 400 : 200, error, note])
    t.mock.restoreAll()
  }
  const without = extra => JSON.stringify({ ...file, ...extra })
  for (const broken of ["{", "{}", "null", "[]", "5", without({ client_email: undefined }), without({ client_email: "" }), without({ client_email: 5 }),
    without({ private_key: undefined }), without({ private_key: ["PRIVATE KEY"] }), without({ private_key: "AAAA" }),
    without({ private_key: "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----" })]) {
    await api("accounts/" + id, { credentials: { service_account_json: broken } }, "PATCH")
    const calls = answer(t, { access_token: secret }, {})
    assert.deepEqual([(await check()).error, calls.length], [messages.hub_key_file_invalid, 0], broken)
    t.mock.restoreAll()
  }
  // The policy accepts the file without seeing it.
  const { watchBlastoOps } = await import("./fixtures/blasto_fault.mjs"), seen = []
  const restore = watchBlastoOps((op, evidence) => seen.push(op + " " + evidence))
  try {
    await api("accounts/" + id, { credentials: { service_account_json: JSON.stringify(file) } }, "PATCH")
    answer(t, { access_token: secret }, {})
    assert.equal((await check()).status, 200)
  } finally { restore() }
  assert.ok(seen.some(x => x.startsWith("connectorPlan ") && x.includes('"/key_file/pem":"t"')))
  assert.doesNotMatch(seen.join("\n"), /robot@|BEGIN|PRIVATE KEY/)
})

test("a sign-in server that answers without a token refuses the sign-in", async t => {
  const settings = { tenant_id: "t", client_id: "c" }
  for (const reply of [{}, { access_token: "" }, { access_token: " " }, { access_token: 5 }]) {
    const { check } = await saved({ provider: "azure", settings, credentials: { client_secret: secret } })
    const calls = answer(t, reply, {})
    assert.deepEqual([(await check()).error, calls.length], [messages.hub_fail_key, 1])
    t.mock.restoreAll()
  }
})

test("white space stays in mail passwords and leaves pasted keys", async t => {
  const mail = { provider: "imap_smtp", preset: "fastmail", email: "a@example.com" }, sent = []
  const env = { MAIL_ADAPTER: { fetch: async (_, { body }) => (sent.push(JSON.parse(body).account.credentials), Response.json({})) } }
  const stored = async ({ hub, id }) => { await hub.load(); return hub.db.accounts[id].credentials }
  for (const name of ["password", "app_password"])
    for (const password of [" test pass \t", "   "]) {
      const connection = await saved({ ...mail, credentials: { username: " a ", [name]: password } }, env), { api, id, check } = connection
      const { watchBlastoOps } = await import("./fixtures/blasto_fault.mjs"), seen = []
      const restore = watchBlastoOps((op, evidence) => seen.push(evidence))
      try {
        const renamed = await api("accounts/" + id, { account_label: "Renamed" }, "PATCH")
        assert.deepEqual([renamed.status, renamed.account.account_label], [200, "Renamed"])
      } finally { restore() }
      assert.doesNotMatch(seen.join("\n"), /test pass/)
      assert.deepEqual(await stored(connection), { username: " a ", [name]: password })
      assert.equal((await check()).status, 200)
      assert.equal(sent.pop()[name], password)
      // A new password is saved as it is, and an empty one still removes the saved one.
      await api("accounts/" + id, { [name]: " test_new " }, "PATCH")
      assert.equal((await stored(connection))[name], " test_new ")
      for (const empty of ["", null]) {
        await api("accounts/" + id, { credentials: { [name]: empty } }, "PATCH")
        assert.deepEqual(await stored(connection), { username: " a " })
      }
    }
  for (const [provider, given, kept] of [["github", { token: " " + secret + "\n" }, { token: secret }],
    ["datadog", { api_key: secret + "\r\n", application_key: "\ttest_app " }, { api_key: secret, application_key: "test_app" }],
    ["aws", { access_key_id: " test_id", secret_access_key: "test_key ", session_token: "  " }, { access_key_id: "test_id", secret_access_key: "test_key" }],
    ["twilio", { api_key_secret: " test_key " }, { api_key_secret: "test_key" }]]) {
    assert.deepEqual(await stored(await saved({ provider, credentials: given })), kept)
    // One that an older app saved with spaces is trimmed by the next edit.
    const { api, id, kept: after } = await legacy(provider, given)
    await api("accounts/" + id, { account_label: "Renamed" }, "PATCH")
    assert.deepEqual(await after(), kept)
  }
  // A sign-in keeps its grant as it is.
  const grant = { access_token: " test_access ", refresh_token: " test_refresh " }
  const signedIn = await saved({ provider: "google", auth_mode: "oauth", credentials: grant })
  await signedIn.api("accounts/" + signedIn.id, { account_label: "Renamed" }, "PATCH")
  assert.deepEqual(await stored(signedIn), grant)
})

test("details are checked, shown and editable, and secrets are not", async t => {
  const { api, id, account, check } = await saved({ provider: "datadog", credentials: { api_key: secret, application_key: "test_app", site: "eu" } })
  assert.deepEqual([account.settings, account.credential_fields], [{ site: "datadoghq.eu" }, ["api_key", "application_key"]])
  const edit = async body => (await api("accounts/" + id, body, "PATCH")).account
  assert.deepEqual((await edit({ settings: { site: "us3" } })).settings, { site: "us3.datadoghq.com" })
  assert.deepEqual((await edit({ account_label: "Work" })).settings, { site: "us3.datadoghq.com" })
  assert.deepEqual((await edit({ credentials: { application_key: null } })).credential_fields, ["api_key"])
  assert.equal((await edit({ settings: { site: "" } })).settings, undefined)
  const listed = (await api("accounts")).accounts
  assert.doesNotMatch(JSON.stringify(listed), /test_/)
  // A key from an older app replaces the saved one.
  await edit({ token: "test_other" })
  const calls = answer(t, {})
  await check()
  assert.equal(calls[0].headers["DD-API-KEY"], "test_other")
  for (const [provider, settings, field] of [["jira", { site: "http://10.0.0.1" }, "field_site"], ["shopify", { domain: "evil.example" }, "field_domain"],
    ["zendesk", { subdomain: "a.b" }, "field_subdomain"], ["quickbooks", { realm_id: "../1" }, "field_realm_id"], ["datadog", { site: "evil.example" }, "field_site"],
    ["twilio", { account_sid: "../x" }, "field_account_sid"], ["azure", { tenant_id: "a/b" }, "field_tenant_id"], ["aws", { region: "x.evil.example" }, "field_region"]])
    for (const [lang, from] of [["en", messages], ["es", spanish]]) {
      const refused = await api("accounts", { provider, token: secret, settings }, "POST", lang)
      assert.deepEqual([refused.status, refused.error], [400, say("hub_detail_invalid", { field: from[field] }, from)])
    }
})

/** A connection from an older app, which saved every key as a token, or one with these credentials. */
async function legacy(provider, credentials = { token: secret }, settings) {
  const connection = await saved({ provider, credentials, settings }), { hub, id } = connection
  // The hub reads its sealed records again for every request.
  const stored = async () => { await hub.load(); return hub.db.accounts[id] }
  ;(await stored()).credentials = { ...credentials }
  await hub.save()
  return { ...connection, kept: async () => (await stored()).credentials }
}

/** The dialog of the dashboard, which is the same in both runtimes. */
async function dialog() {
  const { runInNewContext } = await import("node:vm")
  const fields = path => readFileSync(new URL(path, import.meta.url), "utf8").match(/ const fieldInputs=[\s\S]*?(?= const manual=)/)[0]
  const script = fields("../src/ui.ts")
  assert.equal(script, fields("../../blasto_node/ui.py"))
  const { fieldInputs, readFields } = runInNewContext(script + ";({fieldInputs,readFields})", {
    $: () => ({ replaceChildren() {} }), add: () => ({ value: "", focus() {}, append() {} }), t: key => key, fieldLabel: (p, name) => name, messages: {}, Option: class {} })
  // Open the dialog for a saved connection, type into it and read what would be sent.
  return (provider, account, typed = {}) => {
    const p = catalog.find(x => x.provider === provider), inputs = fieldInputs(p, account)
    for (const f of inputs) if (f.name in typed) f.input.value = typed[f.name]
    return JSON.parse(JSON.stringify(readFields(p, inputs)))
  }
}

test("a key saved as a token by an older app is shown and kept as api_key", async t => {
  for (const [provider, header] of [["datadog", "DD-API-KEY"], ["newrelic", "API-Key"]]) {
    const { api, id, check, kept } = await legacy(provider)
    const key = async () => {
      const calls = answer(t, {})
      assert.equal((await check()).status, 200)
      t.mock.restoreAll()
      return calls[0].headers[header]
    }
    const listed = await api("accounts")
    assert.deepEqual(listed.accounts[0].credential_fields, ["api_key"], provider)
    assert.doesNotMatch(JSON.stringify(listed), /test_/)
    assert.equal(await key(), secret)
    const edit = async body => (await api("accounts/" + id, body, "PATCH")).account
    // The dashboard sends the settings with a new name, and older apps can send an empty token.
    for (const body of [{ account_label: "Renamed", settings: {} }, { account_label: "Renamed", token: "" }]) {
      const renamed = await edit(body)
      assert.deepEqual([renamed.account_label, renamed.credential_fields], ["Renamed", ["api_key"]])
      assert.deepEqual(await kept(), { api_key: secret })
      assert.equal(await key(), secret)
    }
  }
  for (const body of [{ token: "test_other" }, { credentials: { token: "test_other" } }, { credentials: { api_key: "test_other" } }]) {
    const { api, id, kept } = await legacy("datadog")
    assert.equal((await api("accounts/" + id, body, "PATCH")).status, 200)
    assert.deepEqual(await kept(), { api_key: "test_other" })
  }
  // Trello has a token of its own, and it is not the API key.
  const { api, id, kept } = await legacy("trello")
  assert.deepEqual((await api("accounts")).accounts[0].credential_fields, ["token"])
  await api("accounts/" + id, { account_label: "Renamed" }, "PATCH")
  assert.deepEqual(await kept(), { token: secret })
})

const twilio = { account_sid: "AC" + "0a".repeat(16), api_key_sid: "SK" + "0a".repeat(16) }

test("a Twilio connection with an API key secret can be renamed and its secret replaced", async t => {
  const read = await dialog()
  const open = async credentials => {
    const connection = await legacy("twilio", credentials, twilio), { api, id, check } = connection
    const shown = async () => {
      const listed = await api("accounts")
      assert.doesNotMatch(JSON.stringify(listed), /test_/)
      return listed.accounts[0]
    }
    return { ...connection, shown, patch: async body => {
      const reply = await api("accounts/" + id, body, "PATCH")
      assert.equal(reply.status, 200, reply.error)
      assert.doesNotMatch(JSON.stringify(reply), /test_/)
      return reply.account
    }, signed: async () => {
      const calls = answer(t, {})
      assert.equal((await check()).status, 200)
      t.mock.restoreAll()
      return Buffer.from(calls[0].headers.Authorization.replace("Basic ", ""), "base64").toString()
    } }
  }
  const key = twilio.api_key_sid + ":"
  const { shown, patch, signed, kept } = await open({ api_key_secret: secret })
  assert.deepEqual((await shown()).credential_fields, ["auth_token"])
  // A new label alone keeps the secret.
  const renamed = await patch({ account_label: "Renamed", ...read("twilio", await shown()) })
  assert.deepEqual([renamed.account_label, renamed.credential_fields, await kept()], ["Renamed", ["auth_token"], { api_key_secret: secret }])
  assert.equal(await signed(), key + secret)
  // The secret typed in the dialog replaces the saved one.
  await patch(read("twilio", await shown(), { auth_token: "test_other" }))
  assert.deepEqual(await kept(), { auth_token: "test_other" })
  assert.equal(await signed(), key + "test_other")
  // API clients can still send the secret under its own name, next to the auth token of the account.
  await patch({ credentials: { api_key_secret: "test_third" } })
  assert.deepEqual(await kept(), { auth_token: "test_other", api_key_secret: "test_third" })
  assert.equal(await signed(), key + "test_third")
  await patch({ account_label: "Again", ...read("twilio", await shown()) })
  assert.deepEqual(await kept(), { auth_token: "test_other", api_key_secret: "test_third" })
  // Without the API key, the auth token of the account signs again.
  await patch(read("twilio", await shown(), { api_key_sid: "" }))
  assert.equal(await signed(), twilio.account_sid + ":test_other")

  // A replacement also ends a secret that no API key uses, so it cannot return with the next one.
  const other = await open({ api_key_secret: secret })
  await other.patch(read("twilio", await other.shown(), { api_key_sid: "", auth_token: "test_other" }))
  assert.deepEqual(await other.kept(), { auth_token: "test_other" })
  // Removing the field that is shown removes the secret, and a connection needs one.
  const last = await open({ api_key_secret: secret })
  assert.equal((await last.api("accounts/" + last.id, { credentials: { auth_token: null } }, "PATCH")).status, 400)
})

test("a token saved as access_token or api_key is shown, kept and replaced as the token", async t => {
  const read = await dialog()
  const sent = async check => {
    const calls = answer(t, {})
    assert.equal((await check()).status, 200)
    t.mock.restoreAll()
    return JSON.stringify(calls[0].headers)
  }
  for (const [provider, alias, field, extra = {}, settings] of [["shopify", "access_token", "token", {}, { domain: "acme" }],
    ["shopify", "api_key", "token", {}, { domain: "acme" }], ["bitbucket", "access_token", "token"], ["railway", "api_key", "token"],
    ["azure", "access_token", "token"], ["gcp", "api_key", "token"], ["trello", "access_token", "token", { api_key: "test_app" }],
    ["datadog", "access_token", "api_key"], ["newrelic", "access_token", "api_key"], ["github", "access_token"], ["stripe", "api_key"]]) {
    const { api, id, check, kept } = await legacy(provider, { ...extra, [alias]: secret }, settings)
    const shown = async () => (await api("accounts")).accounts[0]
    const names = catalog.find(x => x.provider === provider).fields && [...Object.keys(extra), field]
    assert.deepEqual((await shown()).credential_fields, names, provider)
    assert.match(await sent(check), new RegExp(secret))
    // Services without fields have one box, which sends a token.
    const edit = async typed => {
      const body = names ? read(provider, await shown(), typed && { [field]: typed }) : typed ? { credentials: { token: typed } } : {}
      const reply = await api("accounts/" + id, { account_label: "Renamed", ...body }, "PATCH")
      assert.deepEqual([reply.status, reply.account?.account_label, reply.account?.credential_fields], [200, "Renamed", names], provider)
    }
    await edit()
    assert.deepEqual(await kept(), { ...extra, [field || "token"]: secret }, provider)
    assert.match(await sent(check), new RegExp(secret))
    await edit("test_other")
    assert.deepEqual(await kept(), { ...extra, [field || "token"]: "test_other" }, provider)
    assert.match(await sent(check), /test_other/)
    // A replacement also wins when it is the first edit.
    const first = await legacy(provider, { ...extra, [alias]: secret }, settings)
    await first.api("accounts/" + first.id, { credentials: { [field || "token"]: "test_other" } }, "PATCH")
    assert.deepEqual(await first.kept(), { ...extra, [field || "token"]: "test_other" }, provider)
  }
  // App details replace an access token saved under any name.
  const { api, id, kept } = await legacy("azure", { access_token: secret })
  await api("accounts/" + id, read("azure", (await api("accounts")).accounts[0], { tenant_id: "t", client_id: "c", client_secret: "test_secret" }), "PATCH")
  assert.deepEqual(await kept(), { client_secret: "test_secret" })
  // A sign-in keeps the names of its grant.
  const grant = { access_token: secret, refresh_token: "test_refresh" }
  for (const provider of ["datadog", "shopify", "github"]) {
    const signedIn = await saved({ provider, auth_mode: "oauth", credentials: grant })
    assert.equal(signedIn.account.credential_fields, undefined)
    await signedIn.api("accounts/" + signedIn.id, { account_label: "Renamed" }, "PATCH")
    await signedIn.hub.load()
    assert.deepEqual(signedIn.hub.db.accounts[signedIn.id].credentials, grant)
  }
})

test("a test names the detail that is missing", async t => {
  const calls = answer(t, {})
  for (const [provider, body, field] of [["twilio", { token: secret }, "field_account_sid"], ["trello", { token: secret }, "field_api_key"],
    ["shopify", { token: secret }, "field_domain"], ["zendesk", { token: secret }, "field_subdomain"], ["quickbooks", { token: secret }, "field_realm_id"],
    ["jira", { token: secret, settings: { site: "acme" } }, "field_email"], ["aws", { credentials: { access_key_id: "AKID" } }, "field_secret_access_key"],
    ["azure", { credentials: { client_secret: secret } }, "field_tenant_id"]]) {
    const { check } = await saved({ provider, ...body })
    for (const [lang, from] of [["en", messages], ["es", spanish]])
      assert.equal((await check(lang)).error, say("hub_fields_needed", { field: from[field] }, from))
  }
  assert.equal(calls.length, 0)
})

test("a store address on the connection wins over the server setting", async t => {
  const env = { BLASTO_OAUTH_SHOPIFY_TENANT: "global" }
  for (const [settings, host] of [[{ domain: "own" }, "own"], [{}, "global"]]) {
    const { check } = await saved({ provider: "shopify", token: secret, settings }, env)
    const calls = answer(t, {})
    await check()
    assert.equal(new URL(calls[0].url).hostname, host + ".myshopify.com")
    t.mock.restoreAll()
  }
})

test("an edit keeps the store address of the server setting", async t => {
  for (const [provider, name, domain] of [["shopify", "domain", ".myshopify.com"], ["zendesk", "subdomain", ".zendesk.com"]]) {
    const { api, id, check } = await saved({ provider, token: secret }, { [`BLASTO_OAUTH_${provider.toUpperCase()}_TENANT`]: "global" })
    for (const [body, host] of [[{ account_label: "Renamed", settings: {} }, "global"],
      [{ settings: {}, credentials: { token: "test_token_new" } }, "global"], [{ settings: { [name]: "own" } }, "own"]]) {
      const { status, account } = await api("accounts/" + id, body, "PATCH")
      assert.deepEqual([status, account.account_label, !!account.settings], [200, "Renamed", host === "own"])
      const calls = answer(t, {})
      await check()
      assert.equal(new URL(calls[0].url).hostname, host + domain)
      t.mock.restoreAll()
    }
  }
})

test("other requests use the saved site too", async t => {
  const { api, id } = await saved({ provider: "jira", token: secret, settings: { site: "acme", email: "a@example.com" } })
  const calls = answer(t, { issues: [{ id: "1", fields: { summary: "Fix" } }] })
  const { items } = await api("tasks?account_id=" + id)
  assert.equal(items[0].title, "Fix")
  assert.equal(calls[0].url, "https://acme.atlassian.net/rest/api/3/search/jql")
  assert.match(calls[0].headers.Authorization, /^Basic /)
  const origin = await saved({ provider: "origin", token: secret }, { ORIGIN_API_URL: "https://origin.example/v1/" })
  await origin.check()
  assert.equal(calls[1].url, "https://origin.example/v1/origin/rate_limit")
})

test("a sending-only Resend key passes with a note", async t => {
  const { check } = await saved({ provider: "resend", token: secret })
  for (const [status, body] of [[401, { statusCode: 401, name: "restricted_api_key", message: "This API key is restricted to only send emails" }],
    [403, { message: "This API key is restricted to only send emails." }]]) {
    answer(t, [status, body])
    const tested = await check("es")
    assert.deepEqual([tested.status, tested.ok, tested.health, tested.note], [200, true, "ok", spanish.hub_note_sending_only])
    t.mock.restoreAll()
  }
  answer(t, [401, { name: "missing_api_key", message: "Missing API key" }])
  assert.equal((await check()).error, messages.hub_fail_key)
})

test("failures say what to do, in both languages, without leaking anything", async t => {
  const { check } = await saved({ provider: "github", token: secret })
  for (const [reply, key, status] of [[[401, { message: secret }], "hub_fail_key"], [[403], "hub_fail_permission"], [[404], "hub_fail_address"],
    [[301], "hub_fail_address"], [[429], "hub_fail_busy"], [[502, secret], "hub_fail_server", 502], [[418], "hub_fail_status", 418],
    [new TypeError("bad " + secret), "hub_fail_unreachable"], [{ errors: [{ message: secret }] }, "hub_fail_reply"],
    [new Response("<html>", { status: 503 }), "hub_fail_server", 503]])
    for (const [lang, from] of [["en", messages], ["es", spanish]]) {
      answer(t, reply)
      const tested = await check(lang)
      assert.deepEqual([tested.status, tested.error], [400, say(key, { status }, from)])
      assert.doesNotMatch(JSON.stringify(tested), /test_token/)
      t.mock.restoreAll()
    }
  const broken = await saved({ provider: "github", token: "test\u2011token" })
  assert.equal((await broken.check()).error, messages.hub_fail_key)
})

test("new messages are plain in both languages", () => {
  const keys = Object.keys(messages).filter(key => /^(hub|hint|field|option|key)_/.test(key))
  assert.ok(keys.length > 150)
  for (const from of [messages, spanish])
    for (const key of keys) assert.doesNotMatch(from[key], /[\u2013\u2014]|confirm_send|GH_TOKEN|\bMCP\b|\bIAM\b|bearer|portador/i, key)
})

test("mail connections explain a server without a mail service", async t => {
  for (const [lang, from] of [["en", messages], ["es", spanish]]) {
    const { api, id, check } = await saved({ provider: "apple", email: "a@example.com", credentials: { app_password: "test_pass" } })
    assert.deepEqual([(await check(lang)).error, (await api("mail/messages?account_id=" + id, undefined, "GET", lang)).error],
      [from.hub_mail_unavailable, from.hub_mail_unavailable])
  }
  const sent = []
  const env = { MAIL_ADAPTER: { fetch: async (url, { body }) => (sent.push(JSON.parse(body)), Response.json({})) } }
  assert.equal((await (await saved({ provider: "apple", email: "a@example.com", credentials: { app_password: "test_pass" } }, env)).check()).status, 200)
  assert.equal(sent[0].route, "test")
})

const google = { BLASTO_PUBLIC_URL: "https://core.test", BLASTO_OAUTH_GOOGLE_CLIENT_ID: "client", BLASTO_OAUTH_GOOGLE_CLIENT_SECRET: "test-secret" }
const signedIn = (more, env = google) => saved({ provider: "google", auth_mode: "oauth",
  credentials: { access_token: "test_old", refresh_token: "test_refresh", ...more } }, env)

test("a sign-in about to end is renewed before the request, and saved", async t => {
  const { api, id, check } = await signedIn({ expires_at: Date.now() / 1000 + 30 })
  const calls = answer(t, call => call.url.includes("token") ? { access_token: "test_new", expires_in: 3600 } : { messages: [{ id: "42" }] })
  assert.equal((await api("mail/messages?account_id=" + id)).items[0].id, "42")
  const form = new URLSearchParams(calls[0].body)
  assert.deepEqual([form.get("grant_type"), form.get("refresh_token")], ["refresh_token", "test_refresh"])
  assert.equal((await check()).status, 200)
  // One renewal serves both requests.
  assert.deepEqual(calls.map(x => x.headers.Authorization).slice(1), ["Bearer test_new", "Bearer test_new"])
})

test("a renewal without an end is not repeated", async t => {
  // null, zero and text are not an end either.
  for (const reply of [{}, { expires_in: null }, { expires_in: 0 }, { expires_in: "soon" }]) {
    const { api, id, check } = await signedIn({ expires_at: Date.now() / 1000 + 30 })
    const calls = answer(t, call => call.url.includes("token") ? { access_token: "test_new", ...reply } : { messages: [] })
    for (let i = 0; i < 2; i++) assert.equal((await api("mail/messages?account_id=" + id)).status, 200)
    assert.equal((await check()).status, 200)
    assert.equal(calls.filter(x => x.url.includes("token")).length, 1, JSON.stringify(reply))
    assert.deepEqual(calls.slice(1).map(x => x.headers.Authorization), Array(3).fill("Bearer test_new"))
    t.mock.restoreAll()
  }
})

test("a renewal with an end uses the new one", async t => {
  // Numbers and numeric text both count. An end within a minute is renewed again.
  for (const [expires_in, renewals] of [[3600, 1], ["3600", 1], [30, 2]]) {
    const { check } = await signedIn({ expires_at: Date.now() / 1000 + 30 })
    const calls = answer(t, call => call.url.includes("token") ? { access_token: "test_new", expires_in } : {})
    await check(); await check()
    assert.equal(calls.filter(x => x.url.includes("token")).length, renewals, String(expires_in))
    t.mock.restoreAll()
  }
})

test("a sign-in with time left is not renewed", async t => {
  const { check } = await signedIn({ expires_at: soon() })
  const calls = answer(t, {})
  await check()
  assert.deepEqual(calls.map(x => x.headers.Authorization), ["Bearer test_old"])
})

test("a refused sign-in is renewed once", async t => {
  const { check } = await signedIn()
  const calls = answer(t, call => call.url.includes("token") ? { access_token: "test_new" } : [call.headers.Authorization === "Bearer test_new" ? 200 : 401])
  assert.equal((await check()).status, 200)
  assert.equal(calls.length, 3)
  t.mock.restoreAll()
  const again = answer(t, call => call.url.includes("token") ? { access_token: "test_newer" } : [401])
  assert.equal((await check()).error, messages.hub_reconnect)
  assert.equal(again.length, 3)
})

test("only a 401 from the service itself renews a refused sign-in", async t => {
  for (const [reply, key, status] of [[[400], "hub_fail_status", 400], [[403], "hub_fail_permission"], [[404], "hub_fail_address"],
    [[429], "hub_fail_busy"], [[500], "hub_fail_server", 500], [new TypeError(), "hub_fail_unreachable"]]) {
    const { check } = await signedIn()
    const calls = answer(t, reply)
    assert.deepEqual([(await check()).error, calls.length], [say(key, { status }), 1])
    t.mock.restoreAll()
  }
  // A refusal inside a successful reply is another stage.
  const slack = await saved({ provider: "slack", auth_mode: "oauth", credentials: { access_token: "test_old", refresh_token: "test_refresh" } },
    { BLASTO_PUBLIC_URL: "https://core.test", BLASTO_OAUTH_SLACK_CLIENT_ID: "client", BLASTO_OAUTH_SLACK_CLIENT_SECRET: "test-secret" })
  const replied = answer(t, { ok: false, error: "invalid_auth" })
  assert.deepEqual([(await slack.check()).error, replied.length], [messages.hub_reconnect, 1])
  t.mock.restoreAll()
  // A 401 from the sign-in server ends the renewal.
  const { check } = await signedIn()
  const calls = answer(t, [401])
  assert.equal((await check()).error, messages.hub_reconnect)
  assert.deepEqual(calls.map(x => x.url.includes("token")), [false, true])
  t.mock.restoreAll()
  // The policy decides after a refusal too, so nothing is renewed without it.
  const { faultBlastoOps } = await import("./fixtures/blasto_fault.mjs")
  let restore
  const unruled = answer(t, () => { restore = faultBlastoOps(["connectorRefresh"]); return [401] })
  try {
    await assert.rejects(check(), error => error.name === "BlastoRuntimeError")
  } finally { restore?.() }
  assert.equal(unruled.length, 1)
})

test("a Jira access token stays one through an edit", async t => {
  const { api, id, account, check } = await saved({ provider: "jira", credentials: { token: secret } })
  assert.deepEqual([account.settings, account.credential_fields], [undefined, ["token"]])
  for (const [body, token] of [[{ account_label: "Renamed", settings: {} }, secret], [{ settings: {}, credentials: { token: "test_token_new" } }, "test_token_new"]]) {
    const edited = await api("accounts/" + id, body, "PATCH")
    assert.deepEqual([edited.status, edited.account.account_label, edited.account.settings], [200, "Renamed", undefined])
    const calls = answer(t, [200, [{ id: "cloud" }]])
    assert.equal((await check()).status, 200)
    assert.deepEqual([calls[0].url, calls[0].headers.Authorization], ["https://api.atlassian.com/oauth/token/accessible-resources", "Bearer " + token])
    t.mock.restoreAll()
  }
})

test("a sign-in that cannot be renewed asks to reconnect", async t => {
  const past = Date.now() / 1000 - 5
  for (const [more, env, replies, key, status] of [[{ expires_at: past }, google, [[400, { error: "invalid_grant" }]], "hub_reconnect"],
    [{ expires_at: past }, google, [{ error: "bad_refresh_token" }], "hub_reconnect"],
    [{ expires_at: past }, google, [[503]], "hub_fail_server", 503],
    [{ expires_at: past, refresh_token: "" }, google, [{}], "hub_reconnect"], [{ expires_at: past }, {}, [{}], "hub_reconnect"]]) {
    const { check } = await signedIn(more, env)
    answer(t, ...replies)
    const tested = await check("es")
    assert.deepEqual([tested.status, tested.error], [400, say(key, { status }, spanish)])
    assert.doesNotMatch(JSON.stringify(tested), /test_/)
    t.mock.restoreAll()
  }
  // The token still works for a few seconds, so a failed renewal does not stop the request.
  const { check } = await signedIn({ expires_at: Date.now() / 1000 + 30 })
  answer(t, call => call.url.includes("token") ? [503] : {})
  assert.equal((await check()).status, 200)
})

test("a QuickBooks sign-in keeps its company", async t => {
  const env = { BLASTO_PUBLIC_URL: "https://core.test", BLASTO_OAUTH_QUICKBOOKS_CLIENT_ID: "client", BLASTO_OAUTH_QUICKBOOKS_CLIENT_SECRET: "test-secret" }
  for (const [realmId, settings] of [["9130357", { realm_id: "9130357" }], ["../1", undefined]]) {
    const { api } = connectorHub(env)
    const calls = answer(t, { access_token: secret, refresh_token: "test_refresh", expires_in: 3600 }, {})
    const { state } = await api("oauth/quickbooks/start", {})
    const { account } = await api("oauth/quickbooks/callback", { state, code: "code", realmId })
    assert.deepEqual(account.settings, settings)
    const tested = await api("accounts/" + account.id + "/test", {})
    if (settings) assert.equal(calls[1].url, "https://quickbooks.api.intuit.com/v3/company/9130357/companyinfo/9130357")
    else assert.equal(tested.error, say("hub_fields_needed", { field: messages.field_realm_id }))
    t.mock.restoreAll()
  }
})

async function custom(body) {
  const { api } = connectorHub()
  const { connector } = await api("custom", { url: "https://example.org/hook", ...body })
  return { api, id: connector.id, check: () => api("custom/" + connector.id + "/test", {}) }
}

test("a Web API that refuses HEAD is tested with GET", async t => {
  for (const [replies, methods, error, note] of [[[[204]], ["HEAD"]], [[[405], {}], ["HEAD", "GET"]], [[[501], {}], ["HEAD", "GET"]],
    [[[405], [405]], ["HEAD", "GET"], undefined, messages.hub_note_post_only], [[[405], [401]], ["HEAD", "GET"], messages.hub_fail_key],
    [[[404]], ["HEAD"], messages.hub_fail_address]]) {
    const { check } = await custom({ type: "rest" })
    const calls = answer(t, ...replies)
    const tested = await check()
    assert.deepEqual([calls.map(x => x.method), tested.error, tested.note], [methods, error, note])
    t.mock.restoreAll()
  }
})

test("a custom sign-in renews itself", async t => {
  const { api, id } = await custom({ type: "rest", auth_mode: "oauth2_pkce", credentials: { client_id: "app", authorize_url: "https://example.org/auth",
    token_url: "https://example.org/token", access_token: "test_old", refresh_token: "test_refresh", expires_at: 5 } })
  const calls = answer(t, { access_token: "test_new", expires_in: 60 }, {})
  assert.equal((await api("custom/" + id + "/test", {})).status, 200)
  assert.deepEqual(calls.map(x => [x.method, x.url]), [["POST", "https://example.org/token"], ["HEAD", "https://example.org/hook"]])
  assert.equal(calls[1].headers.Authorization, "Bearer test_new")
})

test("AI tools open a session first", async t => {
  const { api, id, check } = await custom({ type: "mcp", token: secret })
  const hello = [200, { jsonrpc: "2.0", id: 0, result: { protocolVersion: "2025-06-18", capabilities: {} } }, { "Mcp-Session-Id": "session-1" }]
  const calls = answer(t, hello, [202], { result: { tools: [] } })
  assert.equal((await check()).status, 200)
  assert.deepEqual(calls.map(x => JSON.parse(x.body).method), ["initialize", "notifications/initialized", "tools/list"])
  assert.equal(JSON.parse(calls[0].body).params.protocolVersion, "2025-11-25")
  assert.equal(calls[0].headers["Mcp-Session-Id"], undefined)
  for (const { headers } of calls.slice(1))
    assert.deepEqual([headers["Mcp-Session-Id"], headers["MCP-Protocol-Version"], headers.Authorization], ["session-1", "2025-06-18", "Bearer " + secret])
  t.mock.restoreAll()
  const events = 'id: 1\ndata:\n\ndata: {"jsonrpc":"2.0","method":"notifications/message"}\n\ndata: {"jsonrpc":"2.0","id":1,"result":{"content":[{"text":"' + secret + ' hi"}]}}\n\n'
  const invoked = answer(t, hello, [202], new Response(events, { headers: { "Content-Type": "text/event-stream" } }))
  const { result } = await api("custom/" + id + "/invoke", { action: "search", input: { q: "x" } })
  assert.deepEqual(JSON.parse(invoked[2].body).params, { name: "search", arguments: { q: "x" } })
  assert.equal(result.result.content[0].text, "[REDACTED] hi")
  t.mock.restoreAll()
  // Without a result or an error, the first message that is not empty is the reply.
  answer(t, hello, [202], new Response('data:\n\ndata: {}\n\ndata: {"method":"a"}\n\ndata: {"method":"b"}\n\n', { headers: { "Content-Type": "text/event-stream" } }))
  assert.deepEqual((await api("custom/" + id + "/invoke", { action: "search", input: {} })).result, { method: "a" })
})

test("only a visible session ID returns to the server of AI tools", async t => {
  const { watchBlastoOps } = await import("./fixtures/blasto_fault.mjs"), { check } = await custom({ type: "mcp" })
  for (const [session, sent] of [["!session~1", "!session~1"], ["session 1", undefined], ["session\t1", undefined], ["session-\u00e9", undefined], [undefined, undefined]]) {
    const calls = answer(t, [200, { result: { protocolVersion: "2025-11-25" } }, session && { "Mcp-Session-Id": session }], [202], { result: { tools: [] } })
    const seen = [], restore = watchBlastoOps((op, evidence) => seen.push(evidence))
    try {
      assert.equal((await check()).status, 200)
    } finally { restore() }
    assert.deepEqual(calls.map(x => x.headers["Mcp-Session-Id"]), [undefined, sent, sent])
    // The policy learns the format of the ID, never the ID.
    if (session) assert.ok(!seen.some(x => x.includes(session)))
    t.mock.restoreAll()
  }
})

test("AI tools without sessions still pass, and real failures do not", async t => {
  for (const refused of [[400], [404], { error: { code: -32601 } }]) {
    const { check } = await custom({ type: "mcp" })
    const calls = answer(t, refused, { result: { tools: [] } })
    assert.equal((await check()).status, 200)
    const { method, params } = JSON.parse(calls[1].body)
    assert.deepEqual([method, calls[1].headers["Mcp-Method"], calls[1].headers["MCP-Protocol-Version"],
      params._meta["io.modelcontextprotocol/protocolVersion"]], ["tools/list", "tools/list", "2026-07-28", "2026-07-28"])
    t.mock.restoreAll()
  }
  for (const [replies, key, count] of [[[[401]], "hub_fail_key", 1], [[new TypeError()], "hub_fail_unreachable", 1],
    [[[400], { error: { code: -32601 } }], "hub_fail_reply", 2]]) {
    const { check } = await custom({ type: "mcp" })
    const calls = answer(t, ...replies)
    assert.deepEqual([(await check()).error, calls.length], [messages[key], count])
    t.mock.restoreAll()
  }
})

test("an error in the last reply fails a test of AI tools, and reaches the caller of a tool", async t => {
  const hello = { result: { protocolVersion: "2025-11-25" } }, refusal = { error: { code: -32603, message: "Bad key " + secret } }
  const { api, id, check } = await custom({ type: "mcp", token: secret })
  answer(t, hello, [202], refusal)
  const failed = await check()
  assert.deepEqual([failed.status, failed.error], [400, messages.hub_fail_reply])
  assert.doesNotMatch(JSON.stringify(failed), /32603|Bad key|test_/)
  t.mock.restoreAll()
  answer(t, hello, [202], { result: { tools: [] } })
  assert.deepEqual([(await check()).status, (await api("custom")).custom[0].health], [200, "ok"])
  t.mock.restoreAll()
  answer(t, hello, [202], refusal)
  const invoked = await api("custom/" + id + "/invoke", { action: "search", input: {} })
  assert.deepEqual([invoked.status, invoked.result.error], [200, { code: -32603, message: "Bad key [REDACTED]" }])
  t.mock.restoreAll()
  // The policy decides, so nothing passes without it.
  const restore = (await import("./fixtures/blasto_fault.mjs")).faultBlastoOps(["connectorToolsReply"])
  answer(t, hello, [202], { result: { tools: [] } })
  try {
    await assert.rejects(check(), error => error.name === "BlastoRuntimeError")
  } finally { restore() }
})

test("a policy failure is never reported as a refused connection", async t => {
  const { faultBlastoOps } = await import("./fixtures/blasto_fault.mjs")
  const mcp = await custom({ type: "mcp" }), rest = await custom({ type: "rest" }), key = await saved({ provider: "github", token: secret })
  const pending = connectorHub({ BLASTO_PUBLIC_URL: "https://core.test", BLASTO_OAUTH_GOOGLE_CLIENT_ID: "a", BLASTO_OAUTH_GOOGLE_CLIENT_SECRET: "b" })
  const cloud = await saved({ provider: "cloudflare", token: secret })
  answer(t, call => call.url.includes("oauth") || call.url.includes("token") && !call.url.includes("cloudflare") ? { access_token: secret } :
    call.url.includes("cloudflare") ? new Response("data: {}", { headers: { "Content-Type": "text/event-stream" } }) : [405])
  const { state } = await pending.api("oauth/google/start", {}), due = await signedIn({ expires_at: 5 })
  for (const [op, run] of [["connectorHandshake", mcp.check], ["connectorProbe", rest.check], ["connectorOutcome", key.check],
    ["connectorExpiry", due.check], ["connectorGrant", due.check], ["connectorStream", cloud.check],
    ["connectorCredentials", () => key.api("accounts/" + key.id, { account_label: "Renamed" }, "PATCH")],
    ["connectorSettings", () => key.api("accounts", { provider: "aws", token: secret, region: "us-east-1" })],
    ["clientField", () => pending.api("oauth/google/start", {})],
    ["callbackCompany", () => pending.api("oauth/google/callback", { state, code: "code" })]]) {
    const restore = faultBlastoOps([op])
    try {
      await assert.rejects(run(), error => error.name === "BlastoRuntimeError", op)
    } finally { restore() }
  }
})

test("project connections do not repeat a renewal without an end", async t => {
  const { Connections } = await import("data:text/javascript;base64," + Buffer.from(buildSync({
    entryPoints: [import.meta.dirname + "/../src/connections.ts"], bundle: true, format: "esm", write: false,
    alias: { "#blasto-program": "./test/fixtures/blasto.mjs", "#blasto-services": "./test/fixtures/services.mjs", "cloudflare:sockets": "./test/fixtures/sockets.mjs" },
  }).outputFiles[0].text).toString("base64"))
  const vault = new Connections([{ id: "a", provider: "google", auth_mode: "oauth", env: {},
    oauth: { access_token: "test_old", refresh_token: "test_refresh", expires_at: Date.now() / 1000 + 30 } }])
  const [account] = vault.accounts, renew = () => vault.refresh(google, "https://core.test")
  answer(t, { access_token: "test_new" })
  assert.deepEqual([await renew(), await renew()], [true, false])
  assert.deepEqual(account.oauth, { access_token: "test_new", refresh_token: "test_refresh" })
  // A policy failure is not a refused renewal.
  account.oauth.expires_at = 5
  const restore = (await import("./fixtures/blasto_fault.mjs")).faultBlastoOps(["connectorExpiry"])
  try {
    await assert.rejects(renew(), error => error.name === "BlastoRuntimeError")
  } finally { restore() }
})

test("editing a connection keeps the kind of credential in use", async () => {
  const read = await dialog(), ids = { tenant_id: "t", client_id: "c" }
  const edit = (provider, credential_fields, typed, settings = ids) =>
    read(provider, credential_fields && { settings, credential_fields }, typed)
  const missing = { message: "hub_field_missing" }
  assert.deepEqual(edit("azure", ["token"]), { settings: ids })
  assert.deepEqual(edit("azure", ["token"], { token: secret }), { settings: ids, credentials: { token: secret } })
  assert.deepEqual(edit("azure", ["token"], { tenant_id: "" }), { settings: { ...ids, tenant_id: "" } })
  // New app details switch back, and need all of them.
  assert.deepEqual(edit("azure", ["token"], { client_secret: secret }), { settings: ids, credentials: { client_secret: secret, token: null } })
  assert.throws(() => edit("azure", ["token"], { tenant_id: "other" }), missing)
  assert.deepEqual(edit("azure", ["client_secret"]), { settings: ids })
  assert.deepEqual(edit("azure", ["client_secret"], { token: secret }), { settings: ids, credentials: { client_secret: null, token: secret } })
  assert.throws(() => edit("azure", ["client_secret"], { tenant_id: "" }), missing)
  assert.throws(() => edit("azure", undefined, ids), missing)
  assert.deepEqual(edit("gcp", ["token"], {}, {}), { settings: {} })
  // Without the name of its saved key, a new label alone could not be sent.
  assert.deepEqual(edit("newrelic", ["api_key"], {}, { region: "eu" }), { settings: { region: "eu" } })
  assert.throws(() => edit("newrelic", [], {}, { region: "eu" }), missing)
  // A Jira access token needs no site and email, until one of them is filled in.
  const site = "acme.atlassian.net", email = "a@example.com"
  assert.deepEqual(edit("jira", ["token"], {}, undefined), { settings: {} })
  assert.deepEqual(edit("jira", ["token"], { token: secret }, undefined), { settings: {}, credentials: { token: secret } })
  assert.deepEqual(edit("jira", ["token"], { site, email }, undefined), { settings: { site, email } })
  for (const typed of [{ site }, { email }, { site, token: secret }]) assert.throws(() => edit("jira", ["token"], typed, undefined), missing)
  assert.deepEqual(edit("jira", ["token"], {}, { site, email }), { settings: { site, email } })
  assert.throws(() => edit("jira", ["token"], { site: "", email: "" }, { site, email }), missing)
  for (const names of [undefined, []]) assert.throws(() => edit("jira", names, { token: secret }, undefined), missing)
  // A Shopify or Zendesk address set on the server stays in use while the saved connection has none.
  for (const [provider, name] of [["shopify", "domain"], ["zendesk", "subdomain"]]) {
    assert.deepEqual(edit(provider, ["token"], {}, undefined), { settings: {} })
    assert.deepEqual(edit(provider, ["token"], { token: secret }, undefined), { settings: {}, credentials: { token: secret } })
    assert.deepEqual(edit(provider, ["token"], { [name]: "own" }, undefined), { settings: { [name]: "own" } })
    assert.deepEqual(edit(provider, ["token"], {}, { [name]: "own" }), { settings: { [name]: "own" } })
    assert.throws(() => edit(provider, ["token"], { [name]: "" }, { [name]: "own" }), missing)
    for (const names of [undefined, []]) assert.throws(() => edit(provider, names, { token: secret }, undefined), missing)
  }
  assert.deepEqual(edit("zendesk", ["token"], { email }, undefined), { settings: { email } })
  assert.deepEqual(edit("gcp", ["token"], { service_account_json: "{}" }, {}), { settings: {}, credentials: { service_account_json: "{}", token: null } })
})
