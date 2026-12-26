// Make chosen Blasto operations fail the way a trapped program does, by failing the
// WASI args_get call that reads the operation name. Other operations run normally.
export function faultBlastoOps(ops) {
  return watchBlastoOps((op) => {
    if (ops.includes(op)) throw new WebAssembly.RuntimeError("unreachable")
  })
}

// Call back with the name and the evidence of every Blasto operation before it runs.
export function watchBlastoOps(watch) {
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
          const read = (index) => {
            const start = new DataView(buffer).getUint32(argv + 4 * index, true), all = new Uint8Array(buffer)
            return new TextDecoder().decode(all.subarray(start, all.indexOf(0, start)))
          }
          watch(read(1), read(2))
          return result
        }
      }
      super(module, imports)
      instance = this
    }
  }
  return () => { WebAssembly.Instance = Original }
}
