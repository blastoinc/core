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
  directory?: string
  allow_http_endpoint?: string
  replication?: string
}

export function validateConfig(input: Partial<Config>): Config {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw Error("invalid config")
  const cfg: Config = { database: "durable_object", objects: "local", ...input }
  const fields = ["database", "objects", "dialect", "endpoint", "region", "bucket", "prefix",
    "directory", "allow_http_endpoint", "replication",
    "account", "container", "project_id", "sas_token_env", "shared_key_env", "credential_env",
    "hmac_access_key_env", "hmac_secret_env", "service_account_env"]
  if (Object.entries(cfg).some(([key, value]) => !fields.includes(key) || typeof value !== "string") ||
      !metadata.capabilities.db_backends.includes(cfg.database) ||
      !metadata.capabilities.object_backends.includes(cfg.objects) || !["postgres", "mysql"].includes(cfg.dialect ?? "postgres"))
    throw Error("invalid storage configuration")
  if (cfg.prefix && (!/^[\w/-]+$/.test(cfg.prefix) || cfg.prefix.startsWith("/") || cfg.prefix.includes("//")))
    throw Error("invalid prefix")
  if (cfg.directory !== undefined && (!cfg.directory || cfg.directory.trim() !== cfg.directory || cfg.directory.includes("\0")))
    throw Error("invalid directory")
  if (cfg.allow_http_endpoint !== undefined && !["true", "false"].includes(cfg.allow_http_endpoint))
    throw Error("invalid HTTP endpoint setting")
  if (cfg.replication !== undefined && (!/^[1-9][0-9]*$/.test(cfg.replication)))
    throw Error("invalid replication")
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
    const allowHttp = ["s3", "r2"].includes(cfg.objects) && cfg.allow_http_endpoint === "true"
    if ((url.protocol !== "https:" && !(allowHttp && url.protocol === "http:")) ||
        url.username || url.password || url.href !== url.origin + "/")
      throw Error("invalid endpoint")
  }
  if (cfg.objects === "s3" && (!cfg.endpoint || !/^[a-z0-9-]+$/.test(cfg.region ?? "") ||
      !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(cfg.bucket ?? ""))) throw Error("invalid S3 configuration")
  return cfg
}

const KEY = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/
export function checkKey(key: string) {
  if (!key || key.length > 1024 || key.startsWith("/") || key.endsWith("/") || key.includes("//") ||
      key.split("/").some(part => part === "." || part === "..") || !KEY.test(key))
    throw Error("invalid object request")
  return key
}

export async function fileScope(current: string) {
  if (/^[A-Za-z0-9._-]+$/.test(current) && current !== "." && current !== "..") return current
  return "u-" + (await sha256Hex(current)).slice(0, 32)
}

async function sha256Hex(text: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("")
}

export async function signLink(secret: string, method: string, key: string, expires: number) {
  const cryptoKey = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const signed = await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(method + "\n" + key + "\n" + expires))
  return Array.from(new Uint8Array(signed), b => b.toString(16).padStart(2, "0")).join("")
}

export async function selectReplicas(nodes: Record<string, any>[], key: string, replication = "", now = Date.now() / 1000, ttl = 120) {
  const healthy = nodes.filter(n => n.role === "file_server" && !n.revoked && (n.retry_at ?? 0) <= now &&
    now - (n.last_heartbeat ?? 0) < ttl)
  const ranked = (await Promise.all(healthy.map(async n =>
    [await sha256Hex(key + ":" + n.node_id), n] as const))).sort((a, b) => a[0] < b[0] ? -1 : 1).map(([, n]) => n)
  const wanted = replication ? Number(replication) : (ranked.length >= 2 ? 2 : 1)
  return ranked.slice(0, ranked.length >= 2 ? Math.min(wanted, ranked.length) : Math.min(1, ranked.length))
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
  nodes: Record<string, any>
  secrets: Record<string, string>
  ttl: number

  constructor(private env: Env, private local: DurableObjectStorage, input: Partial<Config>,
              nodes: Record<string, any> = {}, secrets: Record<string, string> = {}, ttl = 120) {
    this.config = validateConfig(input)
    this.nodes = nodes
    this.secrets = secrets
    this.ttl = ttl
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

  async list(prefix = "") {
    if (prefix) checkKey(prefix.replace(/\/$/, "") || prefix)
    if (this.config.objects === "local") {
      const parts = await this.local.list({ prefix: "object:" })
      const keys = new Set<string>()
      for (const name of parts.keys()) {
        const key = String(name).slice("object:".length).replace(/:\d{6}$/, "")
        if (!prefix || key === prefix || key.startsWith(prefix.replace(/\/$/, "") + "/")) keys.add(key)
      }
      return [...keys].sort()
    }
    if (this.config.objects === "node") {
      const keys = new Set<string>()
      for (const node of Object.values(this.nodes).filter(n => n.role === "file_server")) {
        try {
          for (const key of await this.nodeRequest(node, "", "LIST") as string[]) keys.add(key)
        } catch {
          node.retry_at = Date.now() / 1000 + 30
        }
      }
      return [...keys].filter(key => !prefix || key === prefix || key.startsWith(prefix.replace(/\/$/, "") + "/")).sort()
    }
    throw Error("listing is not available for this backend")
  }

  private async nodeRequest(node: Record<string, any>, key: string, method: string, body?: string) {
    const secret = this.secrets[node.node_id]
    if (!secret) throw Error("object store unavailable")
    const expires = Math.floor(Date.now() / 1000) + 60
    const signedMethod = method === "LIST" ? "GET" : method
    const path = key ? "/objects/" + key.split("/").map(encodeURIComponent).join("/") : "/objects"
    const url = new URL(path, node.endpoint_url.replace(/\/+$/, "") + "/")
    url.search = "exp=" + expires + "&sig=" + await signLink(secret, signedMethod, key, expires)
    const payload = method === "PUT" ? Uint8Array.from(body ?? "", c => c.charCodeAt(0)) : undefined
    const response = await fetch(url, { method: signedMethod, redirect: "error",
      headers: { Authorization: "Bearer " + secret }, body: payload })
    if (method === "HEAD") return response.ok
    if (method === "LIST") return response.ok ? await response.json() : []
    if (!response.ok) throw Error("object store unavailable")
    if (method !== "GET") return true
    return Array.from(new Uint8Array(await response.arrayBuffer()), b => String.fromCharCode(b)).join("")
  }

  private async nodeObject(key: string, method: string, body?: string) {
    const replicas = await selectReplicas(Object.values(this.nodes), key, this.config.replication ?? "", Date.now() / 1000, this.ttl)
    if (!replicas.length) throw Error("object store unavailable")
    if (method === "PUT") {
      let written = 0
      for (const node of replicas) {
        try { await this.nodeRequest(node, key, "PUT", body); written++ }
        catch { node.retry_at = Date.now() / 1000 + 30 }
      }
      if (!written) throw Error("object store unavailable")
      return
    }
    if (method === "DELETE") {
      for (const node of replicas) {
        try { await this.nodeRequest(node, key, "DELETE") }
        catch { node.retry_at = Date.now() / 1000 + 30 }
      }
      return
    }
    for (const node of replicas) {
      try {
        const result = await this.nodeRequest(node, key, method)
        if (method === "HEAD") { if (result) return true; continue }
        return result
      } catch {
        node.retry_at = Date.now() / 1000 + 30
      }
    }
    if (method === "HEAD") return false
    throw Error("object store unavailable")
  }

  async catchUp(nodeId: string) {
    if (this.config.objects !== "node") return
    const target = this.nodes[nodeId]
    if (!target || target.role !== "file_server") return
    const keys = new Set<string>()
    for (const node of Object.values(this.nodes).filter(n => n.role === "file_server" && n.node_id !== nodeId)) {
      try { for (const key of await this.nodeRequest(node, "", "LIST") as string[]) keys.add(key) }
      catch { node.retry_at = Date.now() / 1000 + 30 }
    }
    let present = new Set<string>()
    try { present = new Set(await this.nodeRequest(target, "", "LIST") as string[]) }
    catch { target.retry_at = Date.now() / 1000 + 30; return }
    for (const key of keys) {
      if (present.has(key)) continue
      const replicas = await selectReplicas(Object.values(this.nodes), key, this.config.replication ?? "", Date.now() / 1000, this.ttl)
      if (!replicas.some(n => n.node_id === nodeId)) continue
      for (const node of replicas) {
        if (node.node_id === nodeId) continue
        try {
          const body = await this.nodeRequest(node, key, "GET") as string
          await this.nodeRequest(target, key, "PUT", body)
          break
        } catch { node.retry_at = Date.now() / 1000 + 30 }
      }
    }
  }

  async object(id: string, method: "GET" | "PUT" | "HEAD" | "DELETE" | "LIST", body?: string) {
    if (method === "LIST") return this.list(id)
    checkKey(id)
    if (!["GET", "PUT", "HEAD", "DELETE"].includes(method) ||
        (method === "PUT") !== (typeof body === "string")) throw Error("invalid object request")
    if (this.config.objects === "node") return this.nodeObject(id, method, body)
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
