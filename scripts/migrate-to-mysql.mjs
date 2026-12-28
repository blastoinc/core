#!/usr/bin/env node
// Moves Blasto Core's data from the ForemanState Durable Object into the database the Worker
// selected with BLASTO_DATABASE: MySQL 8 through Hyperdrive, or D1. The Worker does the reading,
// mapping and writing. This script only drives it, one step at a time, through /api/migration/.
//
//   CORE_MIGRATION_SECRET=... node scripts/migrate-to-mysql.mjs --url https://core.example --target mysql
//
// See docs/data-migrations.md for the whole procedure. Needs Node 20 or later and no packages.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { setTimeout as sleep } from "node:timers/promises"

const HELP = `Usage: node scripts/migrate-to-mysql.mjs --url <core url> --target mysql|d1 [options]

  --target mysql|d1   The database to fill. It must be the one the Worker runs with.
  --dry-run           Show what would move and stop. Core is not frozen and nothing is written.
  --resume            Continue a move that stopped. Core must still be frozen.
  --verify            Only compare the database with the Durable Object. Core must be frozen.
  --reverse           Write the database back into the Durable Object. Not available in this release.
  --skip-backup       Do not write the encrypted backup to the object store first.
  --unfreeze          Let Core serve from the Durable Object again, then stop.
  --state <file>      Where progress is kept. Default: core-migration-state.json
  --drain <seconds>   How long to wait for requests in flight. Default: 120

The migration secret is read from CORE_MIGRATION_SECRET. It is never taken from the command line.`

const FLAGS = ["dry-run", "resume", "verify", "reverse", "skip-backup", "unfreeze", "help"]
const VALUES = ["url", "target", "state", "drain"]
const DATABASES = { mysql: "hyperdrive_mysql", d1: "d1" }

export function options(argv) {
  const found = {}
  for (let index = 0; index < argv.length; index++) {
    const name = argv[index].replace(/^--/, "")
    if (!argv[index].startsWith("--") || ![...FLAGS, ...VALUES].includes(name)) throw new Error("Unknown option: " + argv[index])
    if (FLAGS.includes(name)) found[name] = true
    else if (argv[index + 1] === undefined || argv[index + 1].startsWith("--")) throw new Error("--" + name + " needs a value")
    else found[name] = argv[++index]
  }
  return found
}

/** Run the move. `call(method, step, body)` answers `{ status, body }`. Returns the process exit code. */
export async function migrate(chosen, call, { log = console.log, wait = sleep, state = memory() } = {}) {
  const step = async (method, name, body, allowed = [200]) => {
    const answer = await call(method, name, body)
    if (!allowed.includes(answer.status)) throw new Error(name + " answered " + answer.status + ": " + JSON.stringify(answer.body))
    return answer.body
  }
  if (chosen.reverse) {
    log("--reverse is not available in this release: the Worker still serves from the Durable Object, so there is nothing to write back.")
    log("To go back before the next release, run with --unfreeze.")
    return 2
  }
  if (!DATABASES[chosen.target]) throw new Error("--target must be mysql or d1")
  let status = await step("GET", "status")
  if (status.database !== DATABASES[chosen.target])
    throw new Error("The Worker runs with BLASTO_DATABASE=" + status.database + ", not " + DATABASES[chosen.target] + ". Nothing was changed.")

  if (chosen.unfreeze) {
    await step("POST", "unfreeze")
    state.clear()
    log("Core serves from the Durable Object again.")
    return 0
  }
  if (chosen["dry-run"]) {
    report(await step("POST", "plan"), log)
    log("Dry run: Core was not frozen and nothing was written.")
    return 0
  }
  if ((chosen.resume || chosen.verify) && !status.frozen) throw new Error("Core is not frozen, so there is no move to continue or check.")

  if (!status.frozen) {
    status = await step("POST", "freeze")
    state.clear()
    log("Core is frozen. Requests get 503 with Retry-After until the move ends.")
  }
  const patience = Number(chosen.drain ?? 120)
  for (let waited = 0; status.in_flight > 0; waited++) {
    if (waited >= patience) throw new Error(status.in_flight + " requests are still in flight. Core stays frozen. Run again with --resume.")
    await wait(1000)
    status = await step("GET", "status")
  }

  const plan = await step("POST", "plan")
  report(plan, log)
  if (!chosen.verify) {
    // What an earlier run wrote down counts only for the same freeze. After a thaw and a new freeze the
    // data may have changed, so the copy starts over and the backup is written again.
    const read = chosen.resume ? state.read() : null
    const saved = read && read.frozen_at === status.frozen_at ? read : null
    // Rows keep their order while Core is frozen, so a stopped move continues where it was.
    let from = saved && saved.total === plan.total ? saved.next : 0
    if (!chosen["skip-backup"] && !saved?.backup) {
      if (!status.backup) throw new Error("No object store is bound for the backup. Bind one, or run again with --resume --skip-backup. Core stays frozen.")
      const backup = await step("POST", "export")
      log("Backup written to " + backup.prefix + " in " + backup.files + " encrypted files.")
    }
    const progress = next => state.write({ frozen_at: status.frozen_at, total: plan.total, next, backup: !chosen["skip-backup"] || !!saved?.backup })
    progress(from)
    for (let done = from >= plan.total; !done;) {
      const answer = await step("POST", "copy", { from })
      from = answer.next
      done = answer.done
      progress(from)
      log("Copied " + from + " of " + answer.total + " rows.")
    }
  }

  const wrong = []
  let counts = [], secrets = { checked: 0, unreadable: 0 }, marked
  for (let from = 0, done = false; !done;) {
    const answer = await step("POST", "verify", { from })
    wrong.push(...answer.wrong)
    from = answer.next
    done = answer.done
    if (done) ({ counts, secrets, marked } = answer)
  }
  const missing = counts.filter(row => row.stored < row.expected), extra = counts.filter(row => row.stored > row.expected)
  for (const row of wrong.slice(0, 20)) log("Differs: " + row.table + " " + JSON.stringify(row.key))
  for (const row of missing) log("Missing rows: " + row.table + " holds " + row.stored + " of " + row.expected)
  for (const row of extra) log("Note: " + row.table + " holds " + (row.stored - row.expected) + " rows the move did not write.")
  if (secrets.unreadable) log(secrets.unreadable + " of " + secrets.checked + " encrypted secrets could not be read back.")
  if (wrong.length || missing.length || secrets.unreadable) {
    log("The database does not match the Durable Object: " + wrong.length + " rows differ. Core stays frozen. Fix the cause and run again with --resume, or go back with --unfreeze.")
    return 1
  }
  log("Verified: " + plan.total + " rows match, and " + secrets.checked + " encrypted secrets read back.")
  if (marked === false) log("The database is not marked as holding Core's data, because it also holds rows the move did not write. A Worker will not answer from it. Move into an empty database to get the mark.")
  log("Core is still frozen. Deploy the release that serves from the database, or go back with --unfreeze.")
  return 0
}

/** Drive a reverse handoff with authenticated worker endpoints. The target receipts are durable progress. */
export async function reverseMigration(chosen, call, { log = console.log, wait = sleep } = {}) {
  const backend = chosen.target
  if (!Object.hasOwn(DATABASES, backend)) throw new Error("--target must be mysql or d1")
  if (chosen.unfreeze) throw new Error("Finish reverse verification before requesting a separate thaw.")
  const step = async (method, name, body) => {
    const answer = await call(method, name, body)
    if (answer.status !== 200) throw new Error(name.split("?")[0] + " answered HTTP " + answer.status + ".")
    return answer.body
  }
  const target = await step("GET", "status")
  if (target.database !== DATABASES[backend] || !target.frozen || target.in_flight !== 0 || !target.object_id ||
      !Number.isSafeInteger(target.frozen_at) || target.frozen_at <= 0) throw new Error("The verified original destination is unavailable.")
  const expected = { object_id: target.object_id, frozen_at: target.frozen_at }
  const query = new URLSearchParams({ backend, object_id: expected.object_id, forward_frozen_at: String(expected.frozen_at) })
  let gate = await step("GET", "reverse-freeze?" + query)
  const matches = () => gate.dialect === backend && gate.object_id === expected.object_id && gate.forward_frozen_at === expected.frozen_at
  if (!matches()) throw new Error("The database and the original destination do not have the same verified move.")
  if (chosen["dry-run"]) {
    log("The verified " + backend + " database is ready for reverse planning. Freeze state is " + gate.state + ".")
    return 0
  }
  if ((chosen.verify && gate.state !== "frozen") || (chosen.resume && gate.state === "open"))
    throw new Error("There is no matching reverse freeze to continue or verify.")
  if (!chosen.verify && !chosen.resume && gate.state !== "open") throw new Error("A reverse freeze is already in progress. Run again with --resume.")

  const id = gate.id ?? randomUUID(), patience = Number(chosen.drain ?? 120)
  if (!Number.isSafeInteger(patience) || patience < 0) throw new Error("--drain must be a nonnegative whole number of seconds.")
  for (let waited = 0; gate.state !== "frozen"; waited++) {
    gate = await step("POST", "reverse-freeze", { backend, expected, id })
    if (!matches() || gate.id !== id) throw new Error("The reverse freeze changed.")
    if (gate.state === "frozen") break
    if (gate.state !== "draining" || waited >= patience)
      throw new Error("The database still has activities in flight. The freeze is retained. Run again with --resume.")
    await wait(1000)
  }
  if (gate.id !== id || gate.in_flight !== 0 || !Number.isSafeInteger(gate.frozen_at) || gate.frozen_at < expected.frozen_at)
    throw new Error("The reverse freeze did not drain completely.")
  const proof = { backend, expected, freeze: { id, object_id: expected.object_id, frozen_at: gate.frozen_at } }
  if (chosen.verify) {
    const receipt = await step("POST", "reverse-verify", proof)
    if (!receipt?.plan_id || !Number.isSafeInteger(receipt.next_page) || receipt.next_page < 1 ||
        typeof receipt.last_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(receipt.last_sha256))
      throw new Error("The destination did not confirm verifying a rollback plan.")
    log("Verified " + receipt.next_page + " staged rollback pages. Both stores are still frozen.")
    return 0
  }

  const { envelope, pages } = await step("POST", "reverse-plan", proof)
  if (!envelope?.id || !envelope.salt || !envelope.manifest || !Number.isSafeInteger(pages) || pages < 1)
    throw new Error("The database returned an invalid encrypted rollback plan.")
  const receiptFor = (receipt, min, max) => receipt?.plan_id === envelope.id &&
    Number.isSafeInteger(receipt.next_page) && receipt.next_page >= min && receipt.next_page <= max &&
    typeof receipt.last_sha256 === "string" && /^[a-f0-9]{64}$/.test(receipt.last_sha256)
  for (let index = 0; index < pages;) {
    const page = await step("POST", "reverse-page", { ...proof, plan_id: envelope.id, index, salt: envelope.salt })
    if (page.index !== index || page.plan_id !== envelope.id || typeof page.ciphertext !== "string" || !page.ciphertext)
      throw new Error("The database returned a different rollback page.")
    const receipt = await step("POST", "reverse-stage", { ...proof, envelope, index, ciphertext: page.ciphertext })
    if (!receiptFor(receipt, index + 1, pages)) throw new Error("The destination returned an invalid rollback receipt.")
    index = receipt.next_page
    log("Staged " + index + " of " + pages + " rollback pages.")
  }
  const receipt = await step("POST", "reverse-verify", proof)
  if (!receiptFor(receipt, pages, pages)) throw new Error("The destination did not verify the complete rollback plan.")
  const applied = await step("POST", "reverse-apply", { ...proof, receipt })
  if (!["applied", "duplicate"].includes(applied.action) || !receiptFor(applied.receipt, pages, pages) ||
      applied.receipt.last_sha256 !== receipt.last_sha256) throw new Error("The destination did not confirm applying the verified plan.")
  log("Restored " + pages + " verified rollback pages. Both stores are still frozen.")
  return 0
}

function report(plan, log) {
  log("Rows to move: " + plan.total)
  for (const [table, rows] of Object.entries(plan.tables).sort()) log("  " + table + ": " + rows)
  if (plan.skipped.length) log("Left behind (cleared by Core, nothing to move): " + plan.skipped.join(", "))
}

function memory() {
  let saved = null
  return { read: () => saved, write: value => { saved = value }, clear: () => { saved = null } }
}

function file(path) {
  return {
    read: () => existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null,
    write: value => writeFileSync(path, JSON.stringify(value) + "\n"),
    clear: () => rmSync(path, { force: true }),
  }
}

if (process.argv[1] === import.meta.filename) {
  try {
    const chosen = options(process.argv.slice(2)), secret = process.env.CORE_MIGRATION_SECRET ?? ""
    if (chosen.help) {
      console.log(HELP)
      process.exit(0)
    }
    if (!chosen.url) throw new Error("--url is required. Run with --help for the options.")
    if (new URL(chosen.url).protocol !== "https:" && !/^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(chosen.url))
      throw new Error("--url must be https, so the migration secret is not sent in the clear.")
    if (secret.length < 32) throw new Error("Set CORE_MIGRATION_SECRET to the Worker's migration secret (32 characters or more).")
    const call = async (method, name, body) => {
      const response = await fetch(new URL("/api/migration/" + name, chosen.url), {
        method, redirect: "error", body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
        headers: { "X-Blasto-Migration-Secret": secret, "Content-Type": "application/json" },
      })
      return { status: response.status, body: await response.json().catch(() => ({})) }
    }
    process.exit(await migrate(chosen, call, { state: file(chosen.state ?? "core-migration-state.json") }))
  } catch (error) {
    console.error(error.message)
    process.exit(1)
  }
}
