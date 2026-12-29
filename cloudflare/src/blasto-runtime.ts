import program from "#blasto-program";

// A Blasto runtime failure (instantiation, trap, non-zero exit, bad output or
// invalid argument). Workers map it to 5xx so it is never reported as a bad
// client request. It always fails closed.
export class BlastoRuntimeError extends Error {
  readonly stderr: string;
  constructor(message: string, stderr = "", cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "BlastoRuntimeError";
    this.stderr = stderr;
  }
}

// The pinned WASI program is synchronous. Its only mutable Wasm global is the
// stack pointer, restored on a normal return. All other state (including the
// WASI startup guard and allocator) lives in linear memory. Restore that image
// between calls, and never put a trapped or abnormally exited instance back.
type Command = {
  instance: WebAssembly.Instance;
  factory: typeof WebAssembly.Instance;
  initial: Uint8Array;
  imports?: WebAssembly.ModuleImports;
};

let idle: Command | undefined;

function command(imports: WebAssembly.ModuleImports): Command {
  const cached = idle;
  idle = undefined;
  if (cached && cached.factory === WebAssembly.Instance) {
    cached.imports = imports;
    return cached;
  }
  const wasi: WebAssembly.ModuleImports = {};
  for (const name of Object.keys(imports)) {
    wasi[name] = (...args: (number | bigint)[]) => {
      const call = frame.imports![name] as (...args: (number | bigint)[]) => number;
      return call(...args);
    };
  }
  const factory = WebAssembly.Instance;
  const instance = new factory(program, { wasi_snapshot_preview1: wasi });
  const initial = new Uint8Array((instance.exports.memory as WebAssembly.Memory).buffer).slice();
  const frame: Command = { instance, factory, initial, imports };
  return frame;
}

export function invoke(op: string, input = "", maxBytes = 65536) {
  const maxStderr = 4096;
  let stderr = "";
  try {
    if (input.includes("\0")) throw new Error("Invalid WASI argument");
    const values = [op, input];
    const encoder = new TextEncoder();
    const args = ["blasto", ...values].map((s) => encoder.encode(s + "\0"));
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const errors = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });
    let output = "";
    let remaining = maxBytes + 1; // Include the final newline from println!
    const exit = new Error("normal exit");
    const memory = (): DataView =>
      new DataView((frame.instance.exports.memory as WebAssembly.Memory).buffer);
    const frame = command({
      args_sizes_get(count: number, size: number) {
        memory().setUint32(count, args.length, true);
        memory().setUint32(
          size,
          args.reduce((n, s) => n + s.length, 0),
          true,
        );
        return 0;
      },
      args_get(argv: number, offset: number) {
        const view = memory();
        for (const arg of args) {
          view.setUint32(argv, offset, true);
          new Uint8Array(view.buffer, offset, arg.length).set(arg);
          argv += 4;
          offset += arg.length;
        }
        return 0;
      },
      environ_sizes_get(count: number, size: number) {
        memory().setUint32(count, 0, true);
        memory().setUint32(size, 0, true);
        return 0;
      },
      environ_get() {
        return 0;
      },
      clock_time_get(clock: number, _precision: bigint, ptr: number) {
        const ms = clock === 1 ? performance.now() : Date.now();
        memory().setBigUint64(ptr, BigInt(Math.floor(ms)) * 1000000n, true);
        return 0;
      },
      fd_write(fd: number, vectors: number, count: number, written: number) {
        // Keep stderr (panic messages) for the runtime error instead of failing the write.
        if (fd !== 1 && fd !== 2) return 8; // EBADF
        const view = memory();
        let total = 0;
        for (let i = 0; i < count; i++) {
          const ptr = view.getUint32(vectors + 8 * i, true);
          const size = view.getUint32(vectors + 8 * i + 4, true);
          if (fd === 2) {
            if (stderr.length < maxStderr)
              stderr += errors.decode(new Uint8Array(view.buffer, ptr, size), { stream: true });
            total += size;
            continue;
          }
          if (size > remaining)
            throw new RangeError(`Blasto output exceeds ${maxBytes} bytes`);
          remaining -= size;
          output += decoder.decode(new Uint8Array(view.buffer, ptr, size), {
            stream: true,
          });
          total += size;
        }
        view.setUint32(written, total, true);
        return 0;
      },
      proc_exit(code: number) {
        if (code === 0) throw exit;
        throw new Error(`WASI command failed with exit code ${code}`);
      },
    });
    let returned = false;
    try {
      (frame.instance.exports._start as () => void)();
      returned = true;
    } catch (error) {
      if (error !== exit) throw error;
    } finally {
      frame.imports = undefined;
    }
    output += decoder.decode();
    if (!output.endsWith("\n")) throw new Error("Missing output");
    const bytes = new Uint8Array((frame.instance.exports.memory as WebAssembly.Memory).buffer);
    // Don't retain a large heap from an exceptional input.
    if (returned && bytes.length <= 2 * 1024 * 1024) {
      bytes.set(frame.initial);
      bytes.fill(0, frame.initial.length);
      idle = frame;
    }
    return output.slice(0, -1);
  } catch (error) {
    if (error instanceof BlastoRuntimeError) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new BlastoRuntimeError(`Blasto runtime failure in ${op}: ${detail}`, stderr.slice(0, maxStderr), error);
  }
}

// A Durable Object can pass its error on as a plain Error with the name in the message.
export function isBlastoRuntimeError(error: unknown): error is BlastoRuntimeError {
  return error instanceof BlastoRuntimeError || (error instanceof Error &&
    (error.name === "BlastoRuntimeError" || error.message.startsWith("BlastoRuntimeError: ")));
}

export function logBlastoRuntimeError(error: unknown) {
  const stderr = error instanceof BlastoRuntimeError ? error.stderr.trim() : "";
  console.error(error instanceof Error ? error.message : String(error), stderr);
}
