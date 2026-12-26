import "./fixtures/program.mjs"
import { readFileSync } from "node:fs"
import { Miniflare as Runtime, Response } from "miniflare"
export { Response }

export class Miniflare extends Runtime {
  constructor({ verifySafety = false, ...options }) {
    const { script, ...config } = options
    super({ ...config, modules: [
      { type: "ESModule", path: "index.js", contents: 'import program from "./program.wasm"; globalThis.BLASTO_PROGRAM = program;\n' + script },
      { type: "CompiledWasm", path: "program.wasm", contents: readFileSync("generated/blasto/program.wasm") },
      // Wrangler's --outdir bundle (database.test.mjs) imports the program under its content-hashed name.
      ...[...new Set([...String(script).matchAll(/["']\.\/([^"'\/]+\.wasm)["']/g)].map(match => match[1]))]
        .filter(name => name !== "program.wasm")
        .map(name => ({ type: "CompiledWasm", path: name, contents: readFileSync("generated/blasto/program.wasm") })),
    ], bindings: {
      ...(verifySafety ? {} : { BLASTO_CORE_SAFETY_REQUIRED: "false" }),
      ...options.bindings
    }, outboundService: req => options.outboundService?.(req) ?? Response.error() })
  }
}

// Storage for tests that build a Durable Object directly.
export function memoryStorage(storage = {}) {
  const values = new Map()
  return { get: async k => values.get(k), put: async (k, v) => { values.set(k, v) },
    delete: async k => values.delete(k), ...storage }
}
