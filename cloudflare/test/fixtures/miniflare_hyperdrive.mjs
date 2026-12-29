import { readFileSync } from "node:fs"
import { createRequire, registerHooks } from "node:module"
import { pathToFileURL } from "node:url"

// Intake and sign-in use the newer Workerd in CI. The other suites use the default pin.
const july = process.env.CORE_TEST_MINIFLARE_JULY === "1"
const mysql = Boolean(process.env.MYSQL_TEST_URL)
if (july || mysql) {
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
  registerHooks({
    resolve(specifier, context, nextResolve) {
      return nextResolve(july && specifier === "miniflare" ? miniflare : specifier, context)
    },
    load(url, context, nextLoad) {
      if (!mysql || url !== miniflare) return nextLoad(url, context)
      const { version } = JSON.parse(readFileSync(new URL("../../package.json", url), "utf8"))
      if (version !== (july ? "4.20260730.0" : "4.20260426.0")) return nextLoad(url, context)
      const source = readFileSync(new URL(url), "utf8"), start = source.indexOf(pipe)
      if (start === -1 || start !== source.lastIndexOf(pipe))
        throw new Error("Review the local Hyperdrive socket cleanup for this Miniflare version")
      return { format: "commonjs", source: source.replace(pipe, socketErrors + pipe), shortCircuit: true }
    },
  })
}
