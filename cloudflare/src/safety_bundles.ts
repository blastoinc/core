import { decode, publicKey } from "./core_safety"
import { allows, ask, holds, urlFacts } from "./blasto-policy"
import { isBlastoRuntimeError } from "./blasto-runtime"
import type { Env } from "./index"

export const bundleBase = "/api/v1/core-safety/bundles/"
const kinds = ["hash-index", "rulepack"] as const
type Kind = typeof kinds[number]
type Data = Record<string, any>
// The evidence for one entry is at most five facts, and one question holds a thousand.
const batch = 190
const encoder = new TextEncoder()

function check(valid: unknown): asserts valid {
  if (!valid) throw Error()
}

function fields(value: Data, keys: string) {
  check(value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).every(key => keys.split(" ").includes(key)))
}

function timestamp(value: string) {
  check(typeof value === "string" && holds("bundleTime", value))
  return Date.parse(value)
}

function validateEntries(entries: Data[]) {
  for (let i = 0; i < entries.length; i += batch) check(allows("bundleEntries", entries.slice(i, i + batch)))
}

function validateRules({ rules, helplines }: Data) {
  check(allows("bundleRules", rules) && allows("bundleHelplines", helplines))
  // Pattern letters need Unicode classes, which only the host has.
  for (const { pattern } of rules)
    for (const branch of pattern.split("|"))
      check(/^(?:[\p{L}\p{N} ._^-]|\$|\\[bswd.])+$/u.test(branch) && /[\p{L}\p{N}]/u.test(branch.replace(/\\b/g, "")))
}

async function verify(bundle: Data, key: string, expected?: Kind): Promise<Kind> {
  fields(bundle, "payload signature")
  const { payload: p, signature } = bundle
  check(signature.length === 86 && await crypto.subtle.verify("Ed25519", await publicKey(key),
    decode(signature), encoder.encode(JSON.stringify(p))))
  check(p && allows("bundleHeader", { kind: p.kind, expected, version: p.version, issued_at: p.issued_at, expires_at: p.expires_at,
    provider: p.provider, entries: Array.isArray(p.entries) ? p.entries.length : 0, fields: Object.keys(p) }))
  check(timestamp(p.issued_at) <= Date.now())
  if (p.expires_at !== undefined) check(timestamp(p.expires_at) > Date.now())
  if (p.kind === "hash-index") validateEntries(p.entries)
  else validateRules(p)
  return p.kind
}

async function download(url: string, token = "") {
  const target = new URL(url)
  check(allows("bundleFeed", urlFacts(url)))
  const response = await fetch(target, { redirect: "manual", signal: AbortSignal.timeout(10000),
    headers: token ? { Authorization: "Bearer " + token } : {} })
  check(response.ok && response.body)
  const reader = response.body.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
  let size = 0, text = ""
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    size += value.length
    if (size > 16_000_000) {
      await reader.cancel()
      throw Error()
    }
    text += decoder.decode(value, { stream: true })
  }
  return JSON.parse(text + decoder.decode())
}

async function gatewayStatus(url: string) {
  const data = await download(url.replace(/\/+$/, "") + "/v1/bundles/status")
  check(typeof data?.offline_ready === "boolean")
  const result: Data = { offline_ready: data.offline_ready }
  const keys = ["loaded", "version", "source", "last_verified_at", "provider", "hash_count", "rule_count", "helpline_count"]
  for (const name of ["hash_index", "rulepack"]) {
    if (data[name] && typeof data[name] === "object" && !Array.isArray(data[name]))
      result[name] = Object.fromEntries(Object.entries(data[name]).filter(([k, v]) =>
        keys.includes(k) && (v === null || typeof v !== "object")))
  }
  return result
}

export class SafetyBundles {
  private setting(name: string) {
    return (this.env[`BLASTO_CORE_SAFETY_${name}`] || this.env[`CORE_SAFETY_${name}`] || "").trim()
  }

  private get key() { return this.setting("BUNDLE_PUBLIC_KEY") || this.setting("PUBLIC_KEY") }
  private url(kind: Kind) { return this.setting(kind === "hash-index" ? "HASH_FEED_URL" : "RULEPACK_FEED_URL") }
  private get feeds() { return kinds.filter(kind => this.url(kind)) }
  private get interval() {
    return Number(ask("bundleInterval", this.setting("SYNC_INTERVAL_SECONDS")))
  }

  constructor(private storage: DurableObjectStorage, private env: Env) {}

  private read(kind: Kind): Data {
    const sql = this.storage.sql
    sql.exec("CREATE TABLE IF NOT EXISTS safety_state(kind TEXT PRIMARY KEY, metadata TEXT, attempt TEXT)")
    const row = sql.exec("SELECT metadata, attempt FROM safety_state WHERE kind=?", kind).toArray()[0]
    return { ...JSON.parse(String(row?.metadata || "{}")), ...JSON.parse(String(row?.attempt || "{}")) }
  }

  deadline() {
    let next = Infinity
    for (const kind of this.feeds) {
      const last = this.read(kind).last_sync_attempt_at
      next = Math.min(next, last ? Date.parse(last) + this.interval * 1000 : Date.now())
    }
    return next
  }

  async install(bundle: Data, expected?: Kind) {
    const kind = await verify(bundle, this.key, expected)
    const p = bundle.payload
    const data = encoder.encode(JSON.stringify(bundle))
    check(data.length <= 16_000_000)
    const metadata = JSON.stringify({ key: this.key, version: p.version, issued_at: p.issued_at,
      expires_at: p.expires_at ?? null, last_verified_at: new Date().toISOString(),
      source: expected ? "online-sync" : "airgap-import", ...kind === "hash-index"
        ? { provider: p.provider, hash_count: p.entries.length }
        : { rule_count: p.rules.length, helpline_count: Object.keys(p.helplines).length } })
    this.storage.transactionSync(() => {
      const old = this.read(kind)
      check(!old.issued_at || timestamp(old.issued_at) <= timestamp(p.issued_at))
      const sql = this.storage.sql
      // Keep each SQLite row below the DO row limit, with the entire replace in one transaction.
      sql.exec("CREATE TABLE IF NOT EXISTS safety_data(kind TEXT, offset_bytes INTEGER, chunk BLOB, PRIMARY KEY(kind, offset_bytes))")
      sql.exec("DELETE FROM safety_data WHERE kind=?", kind)
      for (let i = 0; i < data.length; i += 1_000_000)
        sql.exec("INSERT INTO safety_data VALUES(?,?,?)", kind, i, data.slice(i, i + 1_000_000).buffer)
      sql.exec("INSERT INTO safety_state(kind,metadata) VALUES(?,?) ON CONFLICT(kind) DO UPDATE SET metadata=excluded.metadata", kind, metadata)
    })
  }

  private running?: Promise<void>

  async sync(scheduled = false) {
    if (this.running) return this.running
    if (scheduled && this.deadline() > Date.now()) return
    this.running = this.refresh().finally(() => { this.running = undefined })
    return this.running
  }

  private async refresh() {
    for (const kind of this.feeds) {
      const last_sync_attempt_at = new Date().toISOString()
      let error: string | null = "feed_unavailable"
      try {
        const bundle = await download(this.url(kind), this.setting("FEED_TOKEN"))
        error = "invalid_bundle"
        await this.install(bundle, kind)
        error = null
      } catch (e) {
        // A policy runtime failure is local, not an unavailable feed, and must not postpone the next refresh.
        if (isBlastoRuntimeError(e)) throw e
        // Report only fixed error codes. Never expose the URL, token or response.
      }
      this.storage.sql.exec("INSERT INTO safety_state(kind,attempt) VALUES(?,?) ON CONFLICT(kind) DO UPDATE SET attempt=excluded.attempt",
        kind, JSON.stringify({ last_sync_attempt_at, last_sync_error: error }))
    }
  }

  async status() {
    const next = this.deadline()
    const result: Data = { ok: true, api_version: "v1", offline_ready: true, last_sync_error: null,
      schedule: { enabled: !!this.feeds.length, feeds: this.feeds, interval_seconds: this.interval,
        next_sync_at: Number.isFinite(next) ? new Date(next).toISOString() : null } }
    for (const kind of kinds) {
      const { key, ...info } = this.read(kind)
      const loaded = !!key && key === this.key && (!info.expires_at || timestamp(info.expires_at) > Date.now())
      result[kind.replace("-", "_")] = { loaded, offline_ready: loaded, version: null, source: null,
        issued_at: null, expires_at: null, last_verified_at: null, last_sync_error: null, last_sync_attempt_at: null,
        ...kind === "hash-index" ? { provider: null, hash_count: 0 } : { rule_count: 0, helpline_count: 0 }, ...info }
      result.offline_ready &&= loaded
      result.last_sync_error ||= info.last_sync_error ?? null
    }
    const gateway = this.setting("GATEWAY_URL")
    if (gateway) result.gateway = await gatewayStatus(gateway).catch(() => null)
    return result
  }
}
