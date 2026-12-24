// Give bundled source the committed Blasto program, as the Worker runtime does.
import { readFileSync } from "node:fs"

globalThis.BLASTO_PROGRAM ??= new WebAssembly.Module(readFileSync(new URL("../../generated/blasto/program.wasm", import.meta.url)))
