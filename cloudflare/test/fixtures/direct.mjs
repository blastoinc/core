// Runs src/db/store_test_worker.ts in Miniflare on D1 and, when MYSQL_TEST_URL is set, on MySQL
// through a Hyperdrive binding. Both databases get the committed migrations and the same tests.
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Miniflare } from "../licensed.mjs"

export const url = process.env.MYSQL_TEST_URL

/** The secret that opens the steps of the move in the tests of the whole Worker. */
export const secret = "migration-secret-".padEnd(40, "x")
let whole
/** The whole Worker as Wrangler builds it for a deployment, built once. */
export function bundle() {
  if (whole) return whole
  const out = mkdtempSync(join(tmpdir(), "core-worker-"))
  try {
    execFileSync("npx", ["wrangler", "deploy", "--dry-run", "--outdir", out], { stdio: ["ignore", "ignore", "inherit"] })
    return whole = readFileSync(join(out, "index.js"), "utf8")
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
}
const migrations = new URL("../../../migrations/", import.meta.url)

/** The statements of one dialect's migrations, in file order. */
export function schema(dialect) {
  const directory = new URL(dialect + "/", migrations)
  return readdirSync(directory).filter(name => name.endsWith(".sql")).sort()
    .flatMap(name => readFileSync(new URL(name, directory), "utf8").replace(/^--.*$/gm, "").split(";"))
    .map(statement => statement.trim()).filter(Boolean)
}

// Wrangler bundles the Worker as it does for a deployment, so mysql2 gets the same Node compatibility layer.
let bundled
function script() {
  if (bundled) return bundled
  const out = mkdtempSync(join(tmpdir(), "core-direct-"))
  try {
    execFileSync("npx", ["wrangler", "deploy", "--dry-run", "--config", "test/fixtures/direct.wrangler.jsonc", "--outdir", out],
      { stdio: ["ignore", "ignore", "inherit"] })
    return bundled = readFileSync(join(out, "store_test_worker.js"), "utf8")
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
}

async function migrateMySQL() {
  const { createConnection } = await import("mysql2/promise")
  const connection = await createConnection(url)
  try {
    for (const statement of schema("mysql")) await connection.query(statement)
  } finally {
    await connection.end()
  }
}

/**
 * Start the test Worker on one database. `call(op, input)` answers `{ status, result, error, fault, retryAfter }`.
 * `ok(op, input)` asserts success and returns the result. `hyperdrive: null` and `d1: false` leave a binding out.
 * `outbound` answers the requests the Worker sends out.
 */
export async function start(t, backend, { bindings = {}, hyperdrive = url, d1 = true, outbound } = {}) {
  if (backend === "mysql") await migrateMySQL()
  const selected = { BLASTO_DATABASE: backend === "mysql" ? "hyperdrive_mysql" : "d1", ...bindings }
  if (selected.BLASTO_DATABASE === undefined) delete selected.BLASTO_DATABASE
  const mf = new Miniflare({ script: script(), compatibilityDate: "2026-01-01", compatibilityFlags: ["nodejs_compat"], bindings: selected, outboundService: outbound,
    ...(d1 ? { d1Databases: ["DB"] } : {}), ...(hyperdrive ? { hyperdrives: { HYPERDRIVE: hyperdrive } } : {}) })
  t.after(() => mf.dispose())
  if (backend === "d1" && d1) {
    const db = await mf.getD1Database("DB")
    for (const statement of schema("d1")) await db.prepare(statement).run()
  }
  async function call(op, input) {
    const response = await mf.dispatchFetch("https://core.test/", { method: "POST", body: JSON.stringify({ op, input }) })
    return { status: response.status, retryAfter: response.headers.get("Retry-After"), ...await response.json() }
  }
  async function ok(op, input) {
    const answer = await call(op, input)
    assert.equal(answer.status, 200, op + " " + JSON.stringify(answer))
    return answer.result
  }
  return { call, ok, mf }
}

/** The databases under test. MySQL is skipped, with the reason, when no test database is configured. */
export const backends = [["d1", false], ["mysql", !url && "MYSQL_TEST_URL is unset"]]

/** A name no other run or test file uses, so suites can share one MySQL database. */
export const unique = prefix => prefix + "-" + randomBytes(6).toString("hex")
