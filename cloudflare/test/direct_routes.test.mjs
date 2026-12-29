import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { buildSync } from "esbuild"
import "./fixtures/program.mjs"
import { alias } from "./fixtures/sql.mjs"

const source = buildSync({ entryPoints: ["src/blasto-policy.ts"], alias, bundle: true, format: "esm", write: false }).outputFiles[0].text
const { decide } = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"))
const contract = JSON.parse(readFileSync(new URL("../../spec/service.blastospec", import.meta.url), "utf8"))

test("every implemented Worker endpoint has a compiled database route or public asset", () => {
  const missing = []
  for (const service of contract.provides) for (const { method, path, notes } of service.endpoints) {
    if (notes?.startsWith("Planned:") || notes?.startsWith("Implemented in the Node runtime.")) continue
    if (method === "GET" && ["/blasto-ui.css", "/blasto-ui.js", "/fonts/{name}.woff2"].includes(path)) continue
    const sample = path.split("?")[0].replace(/\{[^}]+\}/g, "demo")
    const kind = decide("storeRoute", { method, path: sample, waits: false })
    if (!kind || kind === "later") missing.push(method + " " + path)
  }
  assert.deepEqual(missing, [])
})
