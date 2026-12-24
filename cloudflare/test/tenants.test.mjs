import assert from "node:assert/strict"
import test from "node:test"
import { buildSync } from "esbuild"
import "./fixtures/program.mjs"
import { alias } from "./fixtures/sql.mjs"

const source = buildSync({ entryPoints: ["src/tenants.ts"], bundle: true, alias, format: "esm", write: false }).outputFiles[0].text
const { tenantRoute } = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"))

function registry() {
  const state = { projects: { default: { id: "default" } } }
  return async (path, data, user = "owner", method = data ? "POST" : "GET") =>
    tenantRoute(state, method, "/api/" + path, data ?? {}, user).json()
}

test("Shared model picks respect a reader's local deployment", async () => {
  const project = { id: "default", provider: "chat", model: "gpt-4o" }
  const state = { projects: { default: project }, user_configs: { bob: { providers: { chat: { type: "ollama" } } } },
    project_shares: { default: { alice: { role: "viewer" }, bob: { role: "viewer" } } } }
  for (const [user, model] of [["alice", "gpt-6.3-astra"], ["bob", "gpt-4o"]]) {
    const result = await tenantRoute(state, "GET", "/api/projects/shared", {}, user).json()
    assert.deepEqual(result.projects, [{ ...project, role: "viewer", model }])
  }
  assert.equal(project.model, "gpt-4o")
})

test("workspace claims are stable and isolated across provisioning", async () => {
  const api = registry()
  const owner = await api("tenants/me")
  assert.equal(owner.api_version, "2026-12-22")
  assert.equal(owner.claims.sub, "owner")
  assert.equal(owner.capabilities.system_wide_bots, true)
  const spaces = (await api("users/alice/workspaces")).workspaces
  assert.equal(spaces.bots.id, "ws_bots_alice")
  assert.equal(spaces.vibe.id, "ws_vibe_alice")
  assert.notEqual(spaces.bots.id, (await api("users/Alice/workspaces")).workspaces.bots.id)
  const first = await api("tenants/provision", { user_id: "alice", display_name: "Alice" })
  assert.equal(first.created, true)
  assert.equal((await api("tenants/provision", { user_id: "alice" })).created, false)
  const me = await api("tenants/me", null, "alice")
  assert.deepEqual(me.workspaces, spaces)
  assert.equal(me.claims.display_name, "Alice")
  assert.equal(me.claims.bots_workspace_id, spaces.bots.id)
  assert.equal(me.claims.vibe_workspace_id, spaces.vibe.id)
})

test("email grants bind to user IDs, update in place and revoke", async () => {
  const api = registry()
  const path = "projects/default/shares"
  await assert.rejects(api(path, { role: "viewer" }))
  await assert.rejects(api(path, { user_id: "bob", role: "owner" }))
  await api(path, { email: "bob@example.org", role: "viewer" })
  assert.deepEqual((await api("projects/shared", null, "bob@example.org")).projects, [])
  await api("tenants/provision", { user_id: "bob", email: "Bob@example.org" })
  assert.equal((await api(path)).shares[0].user_id, "bob")
  await api(path, { user_id: "bob", role: "editor" })
  assert.equal((await api(path)).shares.length, 1)
  assert.deepEqual((await api("projects/shared", null, "bob")).projects, [{ id: "default", role: "editor" }])
  assert.deepEqual((await api("projects/shared", null, "alice")).projects, [])
  assert.equal((await api(path + "/bob", null, "owner", "DELETE")).deleted, true)
  assert.deepEqual((await api("projects/shared", null, "bob")).projects, [])
})
