import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import test from "node:test"
import { backends, start, unique } from "./fixtures/direct.mjs"

const scopeFor = (userId, identity = "selected GitHub account") => ({
  userId, connectionKey: createHash("sha256").update(identity).digest("hex"),
})

for (const [backend, skip] of backends) {
  test(`${backend} GitHub cache isolates owners, keeps order and honors both cache windows`, { skip }, async t => {
    const { ok } = await start(t, backend)
    const scope = scopeFor(unique("github-cache"))
    const now = 1_700_000_000_000
    const otherOwner = scopeFor(unique("github-cache"))
    const otherConnection = scopeFor(scope.userId, "another account")
    const read = (now, selected = scope) => ok("githubCacheRead", { scope: selected, now })
    const claim = now => ok("githubCacheClaim", { scope, now })
    assert.deepEqual(await read(now), { state: "cold", repos: [], generation: "0", leaseUntil: null, lastError: null })
    const claims = (await Promise.all(Array.from({ length: 3 }, () => claim(now)))).filter(Boolean)
    assert.equal(claims.length, 1)
    assert.equal(claims[0].expiresAt, now + 60_000)
    assert.equal((await read(now)).leaseUntil, claims[0].expiresAt)

    const repos = [{ full_name: "owner/z", private: true, default_branch: "main" }, { full_name: "owner/a", owner: "owner" }]
    const fetched = now + 1
    assert.equal(await ok("githubCachePublish", { lease: claims[0], repos: [{ ...repos[0], token: "fixture" }, repos[1]], now: fetched }), true)
    assert.deepEqual(await read(fetched + 299_999), { state: "fresh", repos, generation: "1", leaseUntil: null, lastError: null })
    assert.equal(await claim(fetched + 299_999), null)
    assert.equal((await read(fetched, otherOwner)).state, "cold")
    assert.equal((await read(fetched, otherConnection)).state, "cold")
    await ok("githubCacheInvalidate", { scope: otherOwner })
    await ok("githubCacheInvalidate", { scope: otherConnection })

    const stale = fetched + 300_000
    assert.deepEqual(await read(stale), { state: "stale", repos, generation: "1", leaseUntil: null, lastError: null })
    const refresh = await claim(stale)
    assert.equal(await ok("githubCacheFail", { lease: refresh, status: 502, now: stale + 1 }), true)
    assert.deepEqual(await read(stale + 1), { state: "stale", repos, generation: "1", leaseUntil: null, lastError: "502" })
    const retry = await claim(stale + 1)
    const updated = [{ full_name: "owner/updated" }]
    const { published, whileStaged } = await ok("githubCachePublish", { lease: retry, repos: updated, now: stale + 2, observeAfterStage: true })
    assert.equal(published, true)
    assert.deepEqual(whileStaged, { state: "stale", repos, generation: "1", leaseUntil: retry.expiresAt, lastError: "502" })
    assert.deepEqual(await read(stale + 2), { state: "fresh", repos: updated, generation: "2", leaseUntil: null, lastError: null })
    const empty = await claim(stale + 300_002)
    assert.equal(await ok("githubCachePublish", { lease: empty, repos: [], now: stale + 300_002 }), true)
    assert.deepEqual(await read(stale + 300_002), { state: "fresh", repos: [], generation: "3", leaseUntil: null, lastError: null })
  })

  test(`${backend} GitHub cache fences expired and invalidated refreshes`, { skip }, async t => {
    const { ok } = await start(t, backend)
    const scope = scopeFor(unique("github-cache"))
    const now = 1_700_000_000_000
    const repos = [{ full_name: "owner/repo" }]
    const claim = now => ok("githubCacheClaim", { scope, now })
    const read = now => ok("githubCacheRead", { scope, now })

    const expired = await claim(now)
    assert.equal(await ok("githubCachePublish", { lease: expired, repos, now: expired.expiresAt }), false)
    assert.equal(await ok("githubCacheFail", { lease: expired, now: expired.expiresAt }), false)
    const holder = await claim(expired.expiresAt)
    assert.ok(holder)
    assert.equal(await ok("githubCachePublish", { lease: expired, repos, now: expired.expiresAt }), false)
    assert.equal((await read(expired.expiresAt)).leaseUntil, holder.expiresAt)

    assert.equal(await ok("githubCachePublish", { lease: holder, repos, now: expired.expiresAt + 1, invalidateAfterStage: true }), false)
    assert.deepEqual(await read(expired.expiresAt + 1), { state: "cold", repos: [], generation: "1", leaseUntil: null, lastError: null })
    const replacement = await claim(expired.expiresAt + 1)
    const candidates = [repos, [{ full_name: "owner/other" }]]
    const results = await Promise.all(candidates.map(repos =>
      ok("githubCachePublish", { lease: replacement, repos, now: expired.expiresAt + 2 })))
    assert.equal(results.filter(Boolean).length, 1)
    assert.deepEqual((await read(expired.expiresAt + 2)).repos, candidates[results.indexOf(true)])
    await ok("githubCacheInvalidate", { scope })
    assert.deepEqual(await read(expired.expiresAt + 2), { state: "cold", repos: [], generation: "3", leaseUntil: null, lastError: null })
  })
}

test("D1 GitHub cache publishes one complete snapshot across parameter and batch limits", async t => {
  const { ok } = await start(t, "d1")
  const scope = scopeFor(unique("github-cache"))
  const now = 1_700_000_000_000
  const repos = Array.from({ length: 2501 }, (_, index) => ({ full_name: `owner/repo-${index}`, html_url: `https://github.com/owner/repo-${index}` }))
  const lease = await ok("githubCacheClaim", { scope, now })
  assert.equal(await ok("githubCachePublish", { lease, repos, now }), true)
  assert.deepEqual((await ok("githubCacheRead", { scope, now })).repos, repos)
})
