// Assert that customer packages contain only compiled output.
// Usage: node scripts/verify_compiled_distribution.mjs [Wrangler --outdir directory ...]
import { execFileSync } from "node:child_process"
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const bundles = process.argv.slice(2).map(path => resolve(path))
process.chdir(join(dirname(fileURLToPath(import.meta.url)), ".."))

const errors = []
const check = (ok, file, message) => { if (!ok) errors.push(`${file}: ${message}`) }
const json = file => JSON.parse(readFileSync(file, "utf8").replace(/^\s*\/\/.*$/gm, ""))

const COMPILE = "python -m compileall -q -b /opt/blasto && " +
  "find /opt/blasto \\( -name '*.py' -o -name '*.py[ix]' \\) -delete"
const INSTALL = /^RUN python -m pip install [^&]*--no-compile --prefix=\/opt\/blasto [^&]*&& /m

function checkDockerfile(file) {
  const text = readFileSync(file, "utf8").replace(/^[ \t]*#.*\n/gm, "").replace(/\\\n/g, " ").replace(/[ \t]+/g, " ")
  const stages = text.split(/^FROM /m).slice(1).map(body => {
    const [, base, name] = body.match(/^(?:--\S+ )*(\S+)(?: AS (\S+))?/i)
    return { base, name, body }
  })
  const build = stages.find(stage => stage.name === "build")?.body ?? ""
  check(INSTALL.test(build) && build.includes("&& " + COMPILE), file,
    "the build stage must install into /opt/blasto, compile it and delete the Python source")

  // Stages that only feed COPY --from are discarded. Every other stage can ship.
  const discarded = new Set([...text.matchAll(/^COPY --from=(\S+)/gm)].map(match => match[1]))
  check(discarded.has("build"), file, "the runtime stage must copy from the build stage")
  for (const { base, name, body } of stages.filter(stage => !discarded.has(stage.name))) {
    const label = `stage ${name ?? "runtime"}`
    check(!discarded.has(base), file, `${label} must not extend a build stage`)
    check(!/^ADD |\bpip install\b/m.test(body), file, `${label} must not add files or install Python packages`)
    for (const [, args] of body.matchAll(/^COPY (.*)$/gm)) {
      const allowed = args.startsWith("--from=")
        ? !args.startsWith("--from=build ") || args.trim() === "--from=build /opt/blasto/ /usr/local/"
        : args.trim() === "cloudflare/container/start.sh /start.sh"
      check(allowed, file, `${label} must not run COPY ${args}`)
    }
  }
}

function checkWrangler(file) {
  const config = json(file)
  check(config.upload_source_maps === false, file, "upload_source_maps must be false")
  check(config.minify === true, file, "minify must be true")
  const manifest = join(dirname(file), "package.json")
  const deploy = existsSync(manifest) && json(manifest).scripts?.deploy
  if (deploy) check(/ --minify\b/.test(deploy), manifest, "the deploy script must pass --minify")
}

function checkBundle(directory) {
  // Wrangler always adds a generated README.md to --outdir and never uploads it.
  const files = readdirSync(directory, { recursive: true }).filter(file => file !== "README.md")
  check(files.includes("index.js"), directory, "missing index.js")
  for (const file of files) {
    if (file === "index.js") continue
    const path = join(directory, file)
    check(file.endsWith(".wasm") && lstatSync(path).isFile() && WebAssembly.validate(readFileSync(path)),
      directory, `unexpected or invalid bundle file: ${file}`)
  }
  if (!files.includes("index.js")) return
  const script = readFileSync(join(directory, "index.js"), "utf8")
  check(!script.includes("sourceMappingURL"), directory, "index.js references a source map")
  // esbuild labels each module with its source path unless it minifies.
  check(!/^\/\/ \S+\.(?:[cm]?[jt]sx?|json)$/m.test(script), directory, "index.js is not minified")
}

const tracked = execFileSync("git", ["ls-files"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).split("\n")
const dockerfiles = tracked.filter(file => /(^|[/.])Dockerfile$/.test(file))
const configs = tracked.filter(file => /(^|\/)wrangler\.jsonc$/.test(file))
for (const file of ["docker/core.Dockerfile", "docker/worker-flutter.Dockerfile", "cloudflare/container/Dockerfile"])
  check(dockerfiles.includes(file), file, "missing")
for (const file of ["cloudflare/wrangler.jsonc", "cloudflare/oauth-broker/wrangler.jsonc", "cloudflare/sso-broker/wrangler.jsonc", "cloudflare/telemetry-tail/wrangler.jsonc"])
  check(configs.includes(file), file, "missing")

dockerfiles.forEach(checkDockerfile)
configs.forEach(checkWrangler)
bundles.forEach(checkBundle)

if (errors.length) {
  console.error(errors.join("\n"))
  process.exit(1)
}
console.log(`Checked ${dockerfiles.length} Dockerfiles, ${configs.length} Wrangler configurations and ${bundles.length} bundles.`)
