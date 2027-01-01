// Runs a built Worker, or gives a directly created Durable Object somewhere to store its values.
import "./fixtures/program.mjs"
import { readFileSync } from "node:fs"
import { Miniflare as Runtime, Response } from "miniflare"
export { Response }

/** The modules of a built Worker, with the Blasto programs beside it under every name the build imports them by. */
export const modules = script => [
  { type: "ESModule", path: "index.js", contents: 'import blastoProgramFile from "./program.wasm"; import blastoServicesFile from "./services.wasm"; ' +
    'globalThis.BLASTO_PROGRAM = blastoProgramFile; globalThis.BLASTO_SERVICES = blastoServicesFile;\n' + script },
  // Wrangler's --outdir bundle (database.test.mjs) imports each program under its content-hashed name.
  ...[...new Set(["program.wasm", "services.wasm",
    ...[...String(script).matchAll(/["']\.\/([^"'\/]+\.wasm)["']/g)].map(match => match[1])])]
    .map(name => ({ type: "CompiledWasm", path: name,
      contents: readFileSync("generated/blasto/" + (name.endsWith("services.wasm") ? "services/services.wasm" : "program.wasm")) })),
]

/** A Worker that reaches no network, unless the test answers its requests. */
export class Miniflare extends Runtime {
  #built
  constructor({ script, ...config }) {
    const built = { ...config, modules: modules(script),
      outboundService: request => config.outboundService?.(request) ?? Response.error() }
    super(built)
    this.#built = built
  }

  /** Start the same Worker again. What it held in memory is gone and what it stored is kept. */
  restart() {
    return this.setOptions(this.#built)
  }
}

export function storage(overrides = {}) {
  const values = new Map()
  return { get: async k => values.get(k), put: async (k, v) => { values.set(k, v) },
    delete: async k => values.delete(k), ...overrides }
}
