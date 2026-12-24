// Make chosen Blasto operations fail the way a trapped program does, by failing the
// WASI args_get call that reads the operation name. Other operations run normally.
export function faultBlastoOps(ops) {
  const Original = WebAssembly.Instance
  WebAssembly.Instance = class extends Original {
    constructor(module, imports) {
      let instance
      const wasi = imports?.wasi_snapshot_preview1
      if (wasi?.args_get) {
        const argsGet = wasi.args_get
        wasi.args_get = function (argv, offset) {
          const result = argsGet.call(this, argv, offset)
          const buffer = instance.exports.memory.buffer
          const ptr = new DataView(buffer).getUint32(argv + 4, true)
          const op = new TextDecoder().decode(new Uint8Array(buffer, ptr, 64)).split("\0")[0]
          if (ops.includes(op)) throw new WebAssembly.RuntimeError("unreachable")
          return result
        }
      }
      super(module, imports)
      instance = this
    }
  }
  return () => { WebAssembly.Instance = Original }
}
