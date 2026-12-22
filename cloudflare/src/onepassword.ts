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
    check([v, id].every((x) => /^[\w-]*$/.test(x)))
    if (this.mode === "mock") {
      const vaults = c.mock_vaults || c.vaults || [{ id: "default", name: "Default" }]
      if (!v) return vaults
      const items = (vaults.find((x: Data) => x.id === v).items || c.mock_items || c.items || []).filter(
        (i: Data) => !i.vault_id || i.vault_id === v,
      )
      return id ? items.find((i: Data) => (i.id || i.item_id) === id) : items
    }
    check(["connect", "op", "service_account"].includes(this.mode!))
    if (this.mode === "service_account") check(c.service_account_token)
    const base = new URL(c.connect_url || this.adapter)
    const token = c.connect_token || c.service_account_token
    check(
      token &&
        !base.username &&
        !base.password &&
        !base.search &&
        !base.hash &&
        (base.protocol === "https:" ||
          (base.protocol === "http:" && ["127.0.0.1", "localhost"].includes(base.hostname))),
    )
    const res = await fetch(
      base.href.replace(/\/$/, "") + "/v1/vaults" + (v ? "/" + v + "/items" : "") + (id ? "/" + id : ""),
      { headers: { Authorization: "Bearer " + token }, redirect: "error" },
    )
    check(res.ok)
    return res.json()
  }
  async vaults() {
    return (await this.read()).map(({ id, name }: Data) => ({ id, name }))
  }
  async resolve(v: string, id: string) {
    v ||= (await this.vaults())[0].id
    return normalize(await this.read(v, id), v)
  }
  async handle(state: Data, method: string, path: string, b: Data, q: Data, now: number) {
    check(
      ["GET status", "GET items", "GET vaults", "POST configure", "DELETE 1password"].includes(
        method + " " + path,
      ),
    )
    if (method === "DELETE") {
      state.config = {}
      return {}
    }
    const mode = this.mode
    if (["status", "configure"].includes(path)) {
      try {
        const count = mode ? (await this.vaults()).length : 0
        if (path === "configure") {
          check(mode)
          state.config = b
        }
        return { configured: !!mode, healthy: !!mode, mode, vault_count: count, last_checked_at: now }
      } catch (e) {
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
