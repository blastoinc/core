import { metadata } from "./contract"
import { querySQL } from "./hyperdrive"
import type { Env } from "./index"
import { WORKER_STORAGE_RULES } from "./storage_policy"

export interface Config {
  database: typeof metadata.capabilities.db_backends[number]
  objects: typeof metadata.capabilities.object_backends[number]
  account?: string
  container?: string
  project_id?: string
  sas_token_env?: string
  shared_key_env?: string
  credential_env?: string
  hmac_access_key_env?: string
  hmac_secret_env?: string
  service_account_env?: string
  dialect?: "postgres" | "mysql"
  endpoint?: string
  region?: string
  bucket?: string
  prefix?: string
}

export function validateConfig(input: Partial<Config>): Config {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw Error("invalid config")
  const cfg: Config = { database: "durable_object", objects: "local", ...input }
  const fields = ["database", "objects", "dialect", "endpoint", "region", "bucket", "prefix",
    "account", "container", "project_id", "sas_token_env", "shared_key_env", "credential_env",
    "hmac_access_key_env", "hmac_secret_env", "service_account_env"]
  if (Object.entries(cfg).some(([key, value]) => !fields.includes(key) || typeof value !== "string") ||
      !metadata.capabilities.db_backends.includes(cfg.database) ||
      !metadata.capabilities.object_backends.includes(cfg.objects) || !["postgres", "mysql"].includes(cfg.dialect ?? "postgres"))
    throw Error("invalid storage configuration")
  if (cfg.prefix && (!/^[\w/-]+$/.test(cfg.prefix) || cfg.prefix.startsWith("/") || cfg.prefix.includes("//")))
    throw Error("invalid prefix")
  for (const [key, value] of Object.entries(cfg))
    if (key.endsWith("_env") && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) throw Error("invalid secret name")
  if (cfg.objects === "azure_blob") {
    if (!/^[a-z0-9]{3,24}$/.test(cfg.account ?? "") ||
        !/^[a-z0-9](?:[a-z0-9]|-(?!-)){1,61}[a-z0-9]$/.test(cfg.container ?? ""))
      throw Error("invalid Azure account or container")
    cfg.endpoint ??= "https://" + cfg.account + ".blob.core.windows.net"
  }
  if (cfg.objects === "gcs") {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(cfg.project_id ?? "") ||
        !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(cfg.bucket ?? "") ||
        !!cfg.hmac_access_key_env !== !!cfg.hmac_secret_env) throw Error("invalid GCS configuration")
    cfg.endpoint ??= "https://storage.googleapis.com"
  }
  if (cfg.endpoint !== undefined) {
    const url = new URL(cfg.endpoint)
    if (url.protocol !== "https:" || url.username || url.password || url.href !== url.origin + "/")
      throw Error("invalid endpoint")
  }
  if (cfg.objects === "s3" && (!cfg.endpoint || !/^[a-z0-9-]+$/.test(cfg.region ?? "") ||
      !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(cfg.bucket ?? ""))) throw Error("invalid S3 configuration")
  return cfg
}

const bytes = new TextEncoder()
const hex = (data: ArrayBuffer) => Array.from(new Uint8Array(data), b => b.toString(16).padStart(2, "0")).join("")
const digest = async (text: string) => hex(await crypto.subtle.digest("SHA-256", bytes.encode(text)))

async function sign(secret: BufferSource, text: string) {
  const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  return crypto.subtle.sign("HMAC", key, bytes.encode(text))
}

// Path-style SigV4. Bucket, prefix and generated keys use only URI-safe characters.
async function s3(env: Partial<Env>, cfg: Config, key: string, method: string, body?: string) {
  if (!env.S3_ACCESS_KEY_ID || !env.S3_SECRET_ACCESS_KEY || cfg.endpoint !== env.S3_ENDPOINT)
    throw Error("missing S3 binding")
  const url = new URL("/" + cfg.bucket + "/" + key, cfg.endpoint)
  const date = new Date().toISOString().replace(/[:-]|\.\d+/g, "")
  const day = date.slice(0, 8)
  const hash = await digest(body ?? "")
  const headers: Record<string, string> = { host: url.host, "x-amz-content-sha256": hash, "x-amz-date": date }
  if (env.S3_SESSION_TOKEN) headers["x-amz-security-token"] = env.S3_SESSION_TOKEN
  const names = Object.keys(headers).join(";")
  const canonical = Object.entries(headers).map(([k, v]) => k + ":" + v + "\n").join("")
  const canonicalRequest = [method, url.pathname, "", canonical, names, hash].join("\n")
  const scope = [day, cfg.region!, "s3", "aws4_request"]
  let secret: BufferSource = bytes.encode("AWS4" + env.S3_SECRET_ACCESS_KEY)
  for (const part of scope) secret = await sign(secret, part)
  const message = ["AWS4-HMAC-SHA256", date, scope.join("/"), await digest(canonicalRequest)].join("\n")
  const signature = hex(await sign(secret, message))
  headers.Authorization = "AWS4-HMAC-SHA256 Credential=" + env.S3_ACCESS_KEY_ID + "/" + scope.join("/") +
    ", SignedHeaders=" + names + ", Signature=" + signature
  return request(url, method, headers, body)
}

async function request(url: URL, method: string, headers: Record<string, string>, body?: string) {
  const response = await fetch(url, { method, headers, body, redirect: "error" })
  if (method === "HEAD") {
    if (response.status === 404) return false
    if (response.ok) return true
  }
  if (!response.ok) throw Error("object store unavailable")
  return response.text()
}

const decode = (value: string) => Uint8Array.from(atob(value), c => c.charCodeAt(0))
const base64 = (value: ArrayBufferLike) => btoa(String.fromCharCode(...new Uint8Array(value)))
const url64 = (value: ArrayBufferLike) => base64(value).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")

async function googleToken(account: { client_email: string, private_key: string }) {
  const now = Math.floor(Date.now() / 1000)
  const aud = "https://oauth2.googleapis.com/token"
  const claims = { iss: account.client_email, aud, iat: now, exp: now + 3600,
    scope: "https://www.googleapis.com/auth/devstorage.read_write" }
  const message = [{ alg: "RS256", typ: "JWT" }, claims].map(v => url64(bytes.encode(JSON.stringify(v)).buffer)).join(".")
  const pem = account.private_key.replace(/-----[^-]+-----|\s/g, "")
  const algorithm = "RSASSA-PKCS1-v1_5"
  const key = await crypto.subtle.importKey("pkcs8", decode(pem), { name: algorithm, hash: "SHA-256" }, false, ["sign"])
  const assertion = message + "." + url64(await crypto.subtle.sign(algorithm, key, bytes.encode(message)))
  const response = await fetch(aud, { method: "POST", redirect: "error",
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }) })
  const { access_token } = await response.json<{ access_token: string }>()
  if (!response.ok || !access_token) throw Error("GCS authentication failed")
  return access_token
}

export class Storage {
  config: Config

  constructor(private env: Env, private local: DurableObjectStorage, input: Partial<Config>) {
    this.config = validateConfig(input)
  }

  status() {
    return { ...metadata, config: this.config, policy: WORKER_STORAGE_RULES }
  }

  private secret(name: string) {
    const value = (this.env as unknown as Record<string, unknown>)[name]
    if (!Object.hasOwn(this.env, name) || typeof value !== "string" || !value) throw Error("missing storage secret")
    return value
  }

  private async azure(key: string, method: string, body?: string) {
    const cfg = this.config
    if (cfg.endpoint !== "https://" + cfg.account + ".blob.core.windows.net" && cfg.endpoint !== this.env.AZURE_BLOB_ENDPOINT)
      throw Error("untrusted endpoint")
    const url = new URL("/" + cfg.container + "/" + key, cfg.endpoint)
    const headers: Record<string, string> = { "x-ms-version": "2023-11-03", "x-ms-date": new Date().toUTCString() }
    if (method === "PUT") {
      headers["x-ms-blob-type"] = "BlockBlob"
      headers["Content-Type"] = "application/octet-stream"
    }
    if (cfg.shared_key_env) {
      const length = bytes.encode(body).length
      const canonical = Object.keys(headers).filter(k => k.startsWith("x-ms-")).sort()
        .map(k => k + ":" + headers[k] + "\n").join("")
      const message = [method, "", "", length || "", "", headers["Content-Type"] ?? "", "", "", "", "", "", "",
        canonical + "/" + cfg.account + url.pathname].join("\n")
      const signature = await sign(decode(this.secret(cfg.shared_key_env)), message)
      headers.Authorization = "SharedKey " + cfg.account + ":" + base64(signature)
    } else url.search = this.secret(cfg.sas_token_env ?? cfg.credential_env ?? "AZURE_STORAGE_SAS_TOKEN")
    return request(url, method, headers, body)
  }

  private async google(key: string, method: string, body?: string) {
    const cfg = this.config
    if (cfg.endpoint !== "https://storage.googleapis.com" && cfg.endpoint !== this.env.GCS_ENDPOINT)
      throw Error("untrusted endpoint")
    if (cfg.hmac_access_key_env && cfg.hmac_secret_env)
      return s3({ S3_ACCESS_KEY_ID: this.secret(cfg.hmac_access_key_env), S3_SECRET_ACCESS_KEY: this.secret(cfg.hmac_secret_env),
        S3_ENDPOINT: cfg.endpoint }, { ...cfg, region: "auto" }, key, method, body)
    let token = this.secret(cfg.service_account_env ?? cfg.credential_env ?? "GCS_ACCESS_TOKEN")
    if (token.trimStart().startsWith("{")) token = await googleToken(JSON.parse(token))
    return request(new URL("/" + cfg.bucket + "/" + key, cfg.endpoint), method, { Authorization: "Bearer " + token }, body)
  }

  async object(id: string, method: "GET" | "PUT" | "HEAD" | "DELETE", body?: string) {
    if (!/^[a-zA-Z0-9_-]+$/.test(id) || !["GET", "PUT", "HEAD", "DELETE"].includes(method) ||
        (method === "PUT") !== (typeof body === "string")) throw Error("invalid object request")
    const prefix = this.config.prefix?.replace(/\/$/, "")
    const key = prefix ? prefix + "/" + id : id
    if (this.config.objects === "azure_blob") return this.azure(key, method, body)
    if (this.config.objects === "gcs") return this.google(key, method, body)
    if (this.config.objects === "s3") return s3(this.env, this.config, key, method, body)
    if (this.config.objects === "r2") {
      const bucket = this.env.STORAGE_BUCKET ?? this.env.R2_BUCKET
      if (!bucket) throw Error("missing R2 binding")
      if (method === "HEAD") return !!await bucket.head(key)
      if (method === "GET") return (await bucket.get(key))?.text()
      if (method === "DELETE") await bucket.delete(key)
      else await bucket.put(key, body!)
    } else {
      // Keep each Durable Object value below the per-key limit.
      const name = "object:" + key + ":"
      if (method === "GET") {
        const parts = await this.local.list<string>({ prefix: name })
        return Array.from(parts.values()).join("")
      }
      if (method === "HEAD") return (await this.local.get(name + "000000")) !== undefined
      const old = await this.local.list({ prefix: name })
      for (const part of old.keys()) await this.local.delete(part)
      if (method === "PUT") {
        let index = 0
        for (const part of body!.match(/[\s\S]{1,30000}/gu) ?? [""])
          await this.local.put(name + String(index++).padStart(6, "0"), part)
      }
    }
  }

  async query(sql: string, params: string[] = []) {
    if (this.config.database === "d1") {
      if (!this.env.DB) throw Error("missing DB")
      const statement = this.env.DB.prepare(sql)
      return (await (params.length ? statement.bind(...params) : statement).all<{ data: string }>()).results
    }
    if (!this.env.HYPERDRIVE) throw Error("missing HYPERDRIVE")
    return (this.env.querySQL ?? querySQL)(this.env.HYPERDRIVE, this.config.dialect ?? "postgres", sql, params)
  }

  async save(table: "state" | "checkpoints" | "health", id: string, value: unknown) {
    if (this.config.database === "durable_object") return
    const mysql = this.config.database === "hyperdrive" && this.config.dialect === "mysql"
    const update = mysql ? "ON DUPLICATE KEY UPDATE data=VALUES(data)" : "ON CONFLICT(id) DO UPDATE SET data=excluded.data"
    await this.query("INSERT INTO foreman_" + table + " (id,data) VALUES (?,?) " + update, [id, JSON.stringify(value)])
  }

  async test() {
    const column = this.config.database === "hyperdrive" && this.config.dialect === "mysql" ? "LONGTEXT" : "TEXT"
    if (this.config.database !== "durable_object")
      for (const table of ["state", "checkpoints", "health"])
        await this.query("CREATE TABLE IF NOT EXISTS foreman_" + table + " (id VARCHAR(128) PRIMARY KEY, data " + column + " NOT NULL)")
    const key = "probe-" + crypto.randomUUID()
    await this.object(key, "PUT", "ok")
    try {
      if (!await this.object(key, "HEAD") || await this.object(key, "GET") !== "ok") throw Error("storage test failed")
    } finally {
      await this.object(key, "DELETE")
    }
  }
}
