import { readFileSync } from "node:fs"
import { createRequire, registerHooks } from "node:module"
import { pathToFileURL } from "node:url"

// Intake and sign-in use the newer Workerd in CI. The other suites use the default pin.
const july = process.env.CORE_TEST_MINIFLARE_JULY === "1"
const mysql = Boolean(process.env.MYSQL_TEST_URL)
// On a machine with one or two processors V8 gets a single helper thread. That thread can wait for the main
// thread to collect garbage while the main thread waits for it, and the test request then never finishes.
// Without helper threads neither has to wait. The newer pin reads this variable, and the older one gets it below.
process.env.MINIFLARE_WORKERD_V8_FLAGS ??= "--single-threaded"
const miniflare = pathToFileURL(createRequire(import.meta.url).resolve(july ? "miniflare-july" : "miniflare")).href
// Both pinned versions pipe local Hyperdrive TCP sockets without error handlers.
// Propagate a reset to the other socket so the Worker sees it and Node can finish.
const pipe = `    clientSocket.pipe(dbSocket);
    dbSocket.pipe(clientSocket);
  }
  /** Disposes of the proxy servers`
const socketErrors = `    const resetPeer = (peer) => {
      if (peer.destroyed) return;
      if (peer.connecting) peer.destroy();
      else peer.resetAndDestroy();
    };
    clientSocket.on("error", () => resetPeer(dbSocket));
    dbSocket.on("error", () => resetPeer(clientSocket));
`
// The older pin can pass V8 flags to Workerd but has no setting for them.
const runtimeConfig = `      extensions,
      structuredLogging: this.#structuredWorkerdLogs
    };`
const runtimeFlags = `      extensions,
      structuredLogging: this.#structuredWorkerdLogs,
      v8Flags: process.env.MINIFLARE_WORKERD_V8_FLAGS.split(" ")
    };`
const patch = (source, from, to, part) => {
  if (source.split(from).length !== 2) throw new Error("Review the " + part + " for this Miniflare version")
  return source.replace(from, () => to)
}
registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(july && specifier === "miniflare" ? miniflare : specifier, context)
  },
  load(url, context, nextLoad) {
    if (url !== miniflare || (july && !mysql)) return nextLoad(url, context)
    const { version } = JSON.parse(readFileSync(new URL("../../package.json", url), "utf8"))
    if (version !== (july ? "4.20260730.0" : "4.20260426.0")) return nextLoad(url, context)
    let source = readFileSync(new URL(url), "utf8")
    if (!july) source = patch(source, runtimeConfig, runtimeFlags, "Workerd V8 flags")
    if (mysql) source = patch(source, pipe, socketErrors + pipe, "local Hyperdrive socket cleanup")
    return { format: "commonjs", source, shortCircuit: true }
  },
})
