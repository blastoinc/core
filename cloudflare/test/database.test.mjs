import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { Miniflare } from "./licensed.mjs"

const url = process.env.MYSQL_TEST_URL

test("the default entry runs D1 and Hyperdrive with MySQL", { skip: !url && "MYSQL_TEST_URL is unset" }, async t => {
  const out = mkdtempSync(join(tmpdir(), "core-"))
  t.after(() => rmSync(out, { recursive: true }))
  execFileSync("npx", ["wrangler", "deploy", "--dry-run", "--outdir", out], { stdio: "inherit" })
  const script = readFileSync(join(out, "index.js"), "utf8")

  function core(t, bindings = {}) {
    const mf = new Miniflare({ script, modules: true, compatibilityDate: "2026-01-01", compatibilityFlags: ["nodejs_compat"],
      bindings: { CORE_API_TOKEN: "admin-token", ...bindings }, d1Databases: ["DB"], hyperdrives: { HYPERDRIVE: url },
      durableObjects: { CORE_STATE: { className: "ForemanState", useSQLite: true } } })
    t.after(() => mf.dispose())
    return async (path, body, method = body ? "POST" : "GET") => {
      const response = await mf.dispatchFetch("https://core.test/api/" + path, { method, body: JSON.stringify(body),
        headers: { Authorization: "Bearer admin-token", "Content-Type": "application/json" } })
      const result = await response.json()
      assert.equal(response.status, 200, path + " " + JSON.stringify(result))
      return result
    }
  }

  async function checkpoint(api, scope_id) {
    for (const context_summary of ["first", "It's \"second\" \\ ñ"]) {
      await api("state/checkpoints", { scope_id, context_summary })
      assert.equal((await api("state/checkpoints/" + scope_id + "/latest")).context_summary, context_summary)
    }
  }

  const choices = { hyperdrive_mysql: { database: "hyperdrive", dialect: "mysql" }, d1: { database: "d1" } }
  for (const [choice, config] of Object.entries(choices)) {
    await t.test(choice + " saved from the dashboard", async t => {
      const api = core(t)
      await api("storage/test", config)
      const saved = (await api("storage/config", config, "PUT")).config
      assert.equal(saved.database, config.database)
      assert.equal(saved.dialect, config.dialect)
      await checkpoint(api, "dashboard-" + choice)
    })

    await t.test(choice + " applied by BLASTO_DATABASE", async t => {
      const api = core(t, { BLASTO_DATABASE: choice })
      await api("capabilities")
      let saved = {}
      for (let i = 0; i < 50 && saved.database !== config.database; i++) {
        await sleep(200)
        saved = (await api("storage/config")).config
      }
      assert.equal(saved.database, config.database)
      assert.equal(saved.dialect, config.dialect)
      await checkpoint(api, "setup-" + choice)
    })
  }
})
