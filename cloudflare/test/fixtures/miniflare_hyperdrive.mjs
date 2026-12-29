import { readFileSync } from "node:fs"
import { createRequire, registerHooks } from "node:module"
import { pathToFileURL } from "node:url"

// Intake's large-upload fixture needs the newer Workerd. Keep the rest of the suite on its own pin.
const intake = process.env.CORE_INTAKE_TEST_RUNTIME === "1"
const mysql = Boolean(process.env.MYSQL_TEST_URL)
if (intake || mysql) {
  const miniflare = pathToFileURL(createRequire(import.meta.url).resolve(intake ? "miniflare-intake" : "miniflare")).href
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
  registerHooks({
    resolve(specifier, context, nextResolve) {
      return nextResolve(intake && specifier === "miniflare" ? miniflare : specifier, context)
    },
    load(url, context, nextLoad) {
      if (!mysql || url !== miniflare) return nextLoad(url, context)
      const { version } = JSON.parse(readFileSync(new URL("../../package.json", url), "utf8"))
      if (version !== (intake ? "4.20260730.0" : "4.20260426.0")) return nextLoad(url, context)
      const source = readFileSync(new URL(url), "utf8"), start = source.indexOf(pipe)
      if (start === -1 || start !== source.lastIndexOf(pipe))
        throw new Error("Review the local Hyperdrive socket cleanup for this Miniflare version")
      return { format: "commonjs", source: source.replace(pipe, socketErrors + pipe), shortCircuit: true }
    },
  })
}
