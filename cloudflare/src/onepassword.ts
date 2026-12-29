import { allows, holds, urlFacts } from "./blasto-policy"
import { isBlastoRuntimeError } from "./blasto-runtime"
import { check, matches, type Data } from "./secrets_vault"
function normalize(i: Data, v: string) {
  const fields = Object.fromEntries(
    (i.fields ?? []).map((f: Data) => [(f.purpose || f.type || "").toUpperCase(), f.value]),
  )
  return {
    provider: "1password",
    item_id: i.id || i.item_id,
    vault_id: v,
    title: i.title,
    urls: (i.urls ?? []).map((u: any) => (typeof u === "string" ? u : u.href)),
    username: i.username || fields.USERNAME || "",
    password: i.password || fields.PASSWORD,
    totp_secret: i.totp_secret || fields.OTP || fields.TOTP,
  }
}
export class Connector {
  mode: string | null
  constructor(
    private c: Data,
    private adapter?: string,
  ) {
    this.mode = c.mode || (c.service_account_token ? "service_account" : c.connect_url ? "connect" : null)
  }
  async read(v = "", id = ""): Promise<any> {
    const c = this.c
    check(allows("onePasswordRead", { vault: v, item: id, mode: this.mode, service_token: !!c.service_account_token }))
    if (this.mode === "mock") {
      const vaults = c.mock_vaults || c.vaults || [{ id: "default", name: "Default" }]
      if (!v) return vaults
      const items = (vaults.find((x: Data) => x.id === v).items || c.mock_items || c.items || []).filter(
        (i: Data) => !i.vault_id || i.vault_id === v,
      )
      return id ? items.find((i: Data) => (i.id || i.item_id) === id) : items
    }
    const base = new URL(c.connect_url || this.adapter)
    const token = c.connect_token || c.service_account_token
    check(allows("onePasswordEndpoint", { token: !!token, url: urlFacts(base) }))
    const res = await fetch(
      base.href.replace(/\/$/, "") + "/v1/vaults" + (v ? "/" + v + "/items" : "") + (id ? "/" + id : ""),
      { headers: { Authorization: "Bearer " + token }, redirect: "manual" },
    )
    check(allows("providerHttpSuccess", res.status))
    return res.json()
  }
  async vaults() {
    return (await this.read()).map(({ id, name }: Data) => ({ id, name }))
  }
  async resolve(v: string, id: string) {
    v ||= (await this.vaults())[0].id
    return normalize(await this.read(v, id), v)
  }
  async handle(state: Data, method: string, path: string, b: Data, q: Data, now: number,
    verify?: (probe: () => Promise<number>) => Promise<number>) {
    check(holds("onePasswordRoute", method + " " + path))
    if (method === "DELETE") {
      state.config = {}
      return {}
    }
    const mode = this.mode
    if (["status", "configure"].includes(path)) {
      try {
        const vaultCount = async () => (await this.vaults()).length
        const count = mode ? await (verify ? verify(vaultCount) : vaultCount()) : 0
        if (path === "configure") {
          check(mode)
          state.config = b
        }
        return { configured: !!mode, healthy: !!mode, mode, vault_count: count, last_checked_at: now }
      } catch (e) {
        // A local policy runtime failure is not an upstream 1Password outage.
        if (isBlastoRuntimeError(e)) throw e
        if (path === "configure") throw e
        return { configured: true, healthy: false, mode, error: "Connection failed", last_checked_at: now }
      }
    }
    if (path === "vaults") return { vaults: await this.vaults() }
    const items = []
    for (const v of q.vault ? [q.vault] : (await this.vaults()).map((x: Data) => x.id)) {
      for (const i of await this.read(v)) {
        if (!i.title.toLowerCase().includes(q.query?.toLowerCase() ?? "")) continue
        const { password, totp_secret, ...item } =
          this.mode === "mock" || i.fields ? normalize(i, v) : await this.resolve(v, i.id)
        if (!q.url || matches(item, q.url))
          items.push({ ...item, has_password: !!password, has_totp: !!totp_secret })
      }
    }
    return { items }
  }
}
