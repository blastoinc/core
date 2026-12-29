// The outbox: work that follows a change and reaches outside Core. It reads the saved state, so on
// MySQL it runs on its own, with the tables empty.
import assert from "node:assert/strict"
import test from "node:test"
import { Response } from "miniflare"
import { backends, start } from "./fixtures/direct.mjs"
import { TABLES } from "./fixtures/legacy_source.mjs"

const address = "dana@example.test"
const email = message => ({ topic: "email", payload: { to: address, kind: "notification", message } })

for (const [backend, skip] of backends) test("work that follows a change, on " + backend, { skip }, async t => {
  // The mail provider is Cloudflare's API, answered here.
  const sent = [], mail = { fail: false }
  const renewals = [], provider = {}
  const outbound = async request => {
    if (["https://api.linear.app/oauth/token", "https://github.com/login/oauth/access_token"].includes(request.url)) {
      if (request.url.includes("github")) renewals.push(await request.json())
      else renewals.push(Object.fromEntries(new URLSearchParams(await request.text())))
      await provider.meanwhile?.()
      if (provider.status) return Response.json({ error: "refused" }, { status: provider.status })
      return Response.json({ access_token: "access-" + renewals.length, refresh_token: "refresh-" + renewals.length, expires_in: 3600 })
    }
    if (request.url !== "https://api.cloudflare.com/client/v4/accounts/acct/email/sending/send") return Response.error()
    const message = await request.json()
    await mail.meanwhile?.(message)
    if (mail.fail) return Response.json({ success: false }, { status: 500 })
    sent.push(message)
    return Response.json({ success: true })
  }
  // Other MySQL suites use the same database without this fixture's encryption key.
  let clearCredentials
  if (backend === "mysql") t.after(() => clearCredentials?.())
  const { ok } = await start(t, backend, { outbound, bindings: { EMAIL_PROVIDER: "cloudflare", CLOUDFLARE_ACCOUNT_ID: "acct",
    CLOUDFLARE_EMAIL_API_TOKEN: "mail-token", EMAIL_FROM: "core@example.test",
    BLASTO_CONNECTOR_KEY: "test-encryption", BLASTO_OAUTH_GITHUB_CLIENT_ID: "github-client", BLASTO_OAUTH_GITHUB_CLIENT_SECRET: "github-secret",
    BLASTO_OAUTH_LINEAR_CLIENT_ID: "linear-client", BLASTO_OAUTH_LINEAR_CLIENT_SECRET: "linear-secret" } })
  for (const table of [...TABLES, "core_locks", "core_outbox"]) await ok("run", ["DELETE FROM " + table])
  clearCredentials = () => ok("run", ["DELETE FROM core_secrets WHERE original_key IN (?,?)", ["connectors", "connections"]])
  const rows = () => ok("query", ["SELECT id, topic, dedupe_key, status, attempts, lease_until FROM core_outbox ORDER BY due_at, id", []])
  const queue = (effect, key) => ok("outboxQueue", { effect, key })
  const drain = ids => ok("outboxDrain", { ids })
  const free = () => ok("run", ["UPDATE core_outbox SET lease_until=1 WHERE lease_until IS NOT NULL"])

  await t.test("an email is sent, and its row is gone", async () => {
    const id = await queue(email("Review the task"), "k-1")
    assert.deepEqual((await rows()).map(row => [row.id, row.topic, row.status, Number(row.attempts)]), [[id, "email", "pending", 0]])
    assert.equal(sent.length, 0)
    assert.equal(await drain([id]), 1)
    assert.deepEqual(sent.map(message => [message.to, message.from.address]), [[[address], "core@example.test"]])
    assert.match(sent[0].text, /Review the task/)
    assert.deepEqual(await rows(), [])
    // Nothing waits, so nothing is done.
    assert.equal(await drain(), 0)
  })

  await t.test("the same work is queued once while it waits", async () => {
    const first = await queue(email("Once"), "k-2"), second = await queue(email("Once"), "k-2")
    assert.deepEqual((await rows()).map(row => row.id), [first])
    assert.equal(await drain([second]), 0)
    // Without names, the pass takes what is due.
    assert.equal(await drain(), 1)
    assert.equal(sent.length, 2)
  })

  await t.test("work that fails stays, and is taken again after its lease", async () => {
    mail.fail = true
    const id = await queue(email("Later"), "k-3"), before = Date.now()
    assert.equal(await drain([id]), 0)
    const [held] = await rows()
    assert.deepEqual([held.status, Number(held.attempts)], ["leased", 1])
    assert.ok(Number(held.lease_until) >= before + 59_000 && Number(held.lease_until) <= Date.now() + 60_001, String(held.lease_until))
    // Older rows can still hold a lease while their status is pending.
    await ok("run", ["UPDATE core_outbox SET status='pending' WHERE id=?", [id]])
    // While the lease runs nobody else takes it, whether Blasto's mail provider works again or not.
    mail.fail = false
    assert.equal(await drain(), 0)
    assert.equal(Number((await rows())[0].attempts), 1)
    await free()
    assert.equal(await drain(), 1)
    assert.deepEqual([sent.length, await rows()], [3, []])
  })

  await t.test("of two that take the same work, one does it", async () => {
    const id = await queue(email("Only once"), "k-4")
    const done = await Promise.all([drain([id]), drain([id]), drain()])
    assert.equal(done.reduce((sum, count) => sum + count, 0), 1)
    assert.deepEqual([sent.length, await rows()], [4, []])
  })

  await t.test("after five tries it is given up, and can be queued again", async () => {
    mail.fail = true
    const id = await queue(email("Never"), "k-5")
    for (let attempt = 1; attempt <= 5; attempt++) {
      assert.equal(await drain(), 0)
      assert.deepEqual((await rows()).map(row => [row.status, Number(row.attempts)]), [["leased", attempt]])
      await free()
    }
    assert.equal(await drain(), 0)
    assert.deepEqual((await rows()).map(row => [row.status, Number(row.attempts), row.dedupe_key]), [["dead", 5, "dead:" + id]])
    // It is not tried again, and the provider was asked five times.
    mail.fail = false
    assert.equal(await drain([id]), 0)
    assert.equal(sent.length, 4)
    const again = await queue(email("Never"), "k-5")
    assert.equal(await drain([again]), 1)
    assert.deepEqual([sent.length, (await rows()).map(row => row.status)], [5, ["dead"]])
    await ok("run", ["DELETE FROM core_outbox"])
  })

  await t.test("work of a kind Core does not know is left alone", async () => {
    await ok("run", ["INSERT INTO core_outbox (id, topic, dedupe_key, status, due_at, attempts, payload) VALUES ('x-1', 'telemetry', 'x-1', 'pending', 1, 0, '{}')"])
    assert.equal(await drain(), 0)
    assert.deepEqual((await rows()).map(row => [row.id, Number(row.attempts), row.lease_until]), [["x-1", 0, null]])
    await ok("run", ["DELETE FROM core_outbox"])
  })

  const renew = () => queue({ topic: "oauth", payload: { origin: "https://core.test", user: "owner" } }, "oauth:owner")
  const saved = async () => (await ok("oauthSaved", {})).map(account => [account.env.LINEAR_API_KEY, account.oauth.refresh_token])
  const stale = (access, refresh) => ok("oauthSave", { provider: "linear", grant: { access_token: access, refresh_token: refresh, expires_at: 1 } })

  await t.test("a renewal with no account to renew is done", async () => {
    assert.equal(await drain([await renew()]), 1)
    assert.deepEqual([await rows(), renewals], [[], []])
  })

  await t.test("a token that is due is renewed at its provider and saved", async () => {
    await stale("access-0", "refresh-0")
    assert.deepEqual(await saved(), [["access-0", "refresh-0"]])
    assert.equal(await drain([await renew()]), 1)
    assert.deepEqual(renewals.map(sent => [sent.grant_type, sent.refresh_token, sent.client_id]), [["refresh_token", "refresh-0", "linear-client"]])
    assert.deepEqual(await saved(), [["access-1", "refresh-1"]])
    // It is not due any more, so the provider is not asked again.
    assert.equal(await drain([await renew()]), 1)
    assert.deepEqual([renewals.length, await rows()], [1, []])
  })

  await t.test("a renewal is tried again when the provider is down, and not when it refuses", async () => {
    const before = renewals.length
    await stale("access-old", "refresh-old")
    provider.status = 503
    assert.equal(await drain([await renew()]), 0)
    assert.deepEqual((await rows()).map(row => [row.status, Number(row.attempts)]), [["leased", 1]])
    provider.status = undefined
    await free()
    assert.equal(await drain(), 1)
    assert.deepEqual([renewals.length - before, await rows()], [2, []])
    assert.deepEqual(await saved(), [["access-" + renewals.length, "refresh-" + renewals.length]])
    // The user has to sign in again, so asking once more would not help.
    await stale("access-gone", "refresh-gone")
    provider.status = 400
    assert.equal(await drain([await renew()]), 1)
    provider.status = undefined
    assert.deepEqual([await rows(), await saved()], [[], [["access-gone", "refresh-gone"]]])
  })

  await t.test("requests that need a user's tokens at once renew them once", async () => {
    const before = renewals.length, last = () => String(renewals.length)
    await stale("access-old", "refresh-old")
    provider.meanwhile = () => new Promise(resolve => setTimeout(resolve, 600))
    // Each returns when the renewal is saved, whoever did it.
    const seen = await Promise.all([1, 2, 3].map(async () => (await ok("renewFirst", {}), saved())))
    provider.meanwhile = undefined
    assert.equal(renewals.length - before, 1)
    assert.deepEqual(seen, Array(3).fill([["access-" + last(), "refresh-" + last()]]))
    // Nothing is due any more, so nothing is queued or asked.
    await ok("renewFirst", {})
    assert.deepEqual([renewals.length - before, await rows()], [1, []])
  })

  await t.test("a request goes on with the saved token when the provider is down", async () => {
    await stale("access-kept", "refresh-kept")
    provider.status = 503
    const began = Date.now()
    await ok("renewFirst", {})
    assert.ok(Date.now() - began < 4000, "it waited for its own failure")
    provider.status = undefined
    assert.deepEqual([await saved(), (await rows()).length], [[["access-kept", "refresh-kept"]], 1])
    await free()
    assert.equal(await drain(), 1)
  })

  await t.test("a GitHub sign-in is renewed the same way", async () => {
    const github = async () => (await ok("githubSaved", {})).map(saved => [saved.access_token, saved.refresh_token])
    const due = (access, refresh) => ok("githubSave", { credentials: { access_token: access, refresh_token: refresh, expires_at: 1 } })
    await due("gh-old", "gh-refresh")
    const before = renewals.length
    await Promise.all([ok("renewFirst", {}), ok("renewFirst", {})])
    assert.deepEqual(renewals.slice(before).map(sent => [sent.refresh_token, sent.client_id]), [["gh-refresh", "github-client"]])
    assert.deepEqual(await github(), [["access-" + renewals.length, "refresh-" + renewals.length]])
    // The user signs in again while GitHub answers.
    await due("gh-2", "gh-refresh-2")
    provider.meanwhile = () => due("theirs", "gh-theirs")
    await ok("renewFirst", {})
    provider.meanwhile = undefined
    assert.deepEqual([await github(), await rows()], [[["theirs", "gh-theirs"]], []])
  })

  await t.test("each row in a claimed batch gets its whole lease at dispatch", async () => {
    const slow = await queue(email("Slow fixture"), "k-slow")
    const after = await queue(email("After fixture"), "k-after")
    const leases = [], started = Date.now()
    mail.meanwhile = async message => {
      const id = message.text.includes("Slow fixture") ? slow : after
      const row = (await rows()).find(candidate => candidate.id === id)
      leases.push(Number(row.lease_until))
      await new Promise(resolve => setTimeout(resolve, 1500))
    }
    assert.equal(await drain(), 2)
    mail.meanwhile = undefined
    assert.equal(leases.length, 2)
    assert.ok(leases.every(until => until >= started + 59_900), String(leases))
  })

  // The first extension comes after 20 seconds, so this one takes its time.
  await t.test("work that takes long keeps its lease", { skip: backend === "mysql" && "the wait is tested on D1" }, async () => {
    await queue(email("Long"), "k-long")
    let left
    mail.meanwhile = async () => {
      await new Promise(resolve => setTimeout(resolve, 22_000))
      left = Number((await rows())[0].lease_until) - Date.now()
    }
    assert.equal(await drain(), 1)
    mail.meanwhile = undefined
    assert.ok(left > 50_000, String(left))
    assert.deepEqual(await rows(), [])
  })

  await t.test("an account that changed while its provider was asked keeps the change", async () => {
    await stale("access-1", "refresh-1")
    // The account is connected anew while the provider answers the renewal.
    provider.meanwhile = () => stale("theirs", "refresh-theirs")
    assert.equal(await drain([await renew()]), 1)
    provider.meanwhile = undefined
    assert.deepEqual(await saved(), [["theirs", "refresh-theirs"]])
  })

  await t.test("a one-time code is sealed in storage and opened for delivery", async () => {
    const code = "one-time-code-7342"
    const id = await queue({ topic: "email", payload: { to: address, kind: "password_reset", message: code } }, "password-reset")
    const [row] = await ok("query", ["SELECT payload FROM core_outbox WHERE id=?", [id]])
    assert.doesNotMatch(row.payload, /one-time-code-7342|dana@example\.test/)
    assert.ok(JSON.parse(row.payload).sealed.data)
    assert.equal(await drain([id]), 1)
    assert.match(sent.at(-1).text, /one-time-code-7342/)
  })

  await t.test("mail already queued before encryption can still be delivered", async () => {
    const id = "older-email"
    await ok("run", ["INSERT INTO core_outbox (id, topic, dedupe_key, status, due_at, attempts, payload) VALUES (?,?,?,'pending',?,0,?)",
      [id, "email", id, Date.now(), JSON.stringify(email("Queued before the upgrade").payload)]])
    assert.equal(await drain([id]), 1)
    assert.match(sent.at(-1).text, /Queued before the upgrade/)
  })
})
