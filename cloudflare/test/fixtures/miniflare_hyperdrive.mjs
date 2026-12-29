import { readFileSync } from "node:fs"
import { createRequire, registerHooks } from "node:module"
import { pathToFileURL } from "node:url"

// On a machine with one or two processors V8 gets a single helper thread. That thread can wait for the main
// thread to collect garbage while the main thread waits for it, and the test request then never finishes.
// Without helper threads neither has to wait.
const miniflare = pathToFileURL(createRequire(import.meta.url).resolve("miniflare")).href
// The pinned version pipes local Hyperdrive TCP sockets without error handlers.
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
// It can pass V8 flags to Workerd but has no setting for them.
const runtimeConfig = `      extensions,
      structuredLogging: this.#structuredWorkerdLogs
    };`
const runtimeFlags = `      extensions,
      structuredLogging: this.#structuredWorkerdLogs,
      v8Flags: ["--single-threaded"]
    };`
const patch = (source, from, to, part) => {
  if (source.split(from).length !== 2) throw new Error("Review the " + part + " for this Miniflare version")
  return source.replace(from, () => to)
}
registerHooks({
  load(url, context, nextLoad) {
    if (url !== miniflare) return nextLoad(url, context)
    let source = readFileSync(new URL(url), "utf8")
    source = patch(source, runtimeConfig, runtimeFlags, "Workerd V8 flags")
    source = patch(source, pipe, socketErrors + pipe, "local Hyperdrive socket cleanup")
    return { format: "commonjs", source, shortCircuit: true }
  },
})
