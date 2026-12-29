// Give bundled source the committed Blasto programs, as the Worker runtime does.
import { readFileSync } from "node:fs"

const compiled = path => new WebAssembly.Module(readFileSync(new URL("../../generated/blasto/" + path, import.meta.url)))
globalThis.BLASTO_PROGRAM ??= compiled("program.wasm")
globalThis.BLASTO_SERVICES ??= compiled("services/services.wasm")
