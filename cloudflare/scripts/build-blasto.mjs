import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

// Resolve blasto/ and generated/ relative to this Worker, whatever the caller's working directory.
process.chdir(fileURLToPath(new URL("..", import.meta.url)));

// Use BLASTO_BIN when set, otherwise "blasto" on PATH. Never pick a compiler
// from a fixed temporary path. This repo's Python package also installs a
// "blasto" command (blasto_node.cli), so check that the compiler is the
// Blasto language compiler before building.
const compiler = process.env.BLASTO_BIN || "blasto";
const entry = "blasto/main.blasto";
const target = ["--target", "wasm32-wasip1"];
const output = "generated/blasto/program.wasm";
process.env.PATH = join(homedir(), ".cargo/bin") + delimiter + process.env.PATH;

function checkCompiler() {
  const result = spawnSync(compiler, ["--help"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (result.error) {
    console.error(`Cannot run the Blasto compiler "${compiler}": ${result.error.message}. Set BLASTO_BIN to the Blasto language compiler.`);
    process.exit(1);
  }
  const text = (result.stdout || "") + (result.stderr || "");
  if (!text.includes("Blasto compiler")) {
    console.error(`"${compiler}" is not the Blasto language compiler (its --help does not identify it as "Blasto compiler"). ` +
      "The \"blasto\" command installed by this repo's pyproject.toml is the Python blasto-node CLI. Set BLASTO_BIN to the Blasto language compiler.");
    process.exit(1);
  }
}

function run(...args) {
  const result = spawnSync(compiler, args, { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

// blasto/services calls other services. The compiler also writes the host that opens its connections.
const servicesEntry = "blasto/services/main.blasto";
const services = { "program.wasm": "services.wasm", "host.mjs": "host.mjs", "host.d.mts": "host.d.mts" };
function buildServices() {
  const scratch = mkdtempSync(join(tmpdir(), "core-services-"));
  try {
    run("build", servicesEntry, "--emit=worker-module", "--release", "-o", join(scratch, "built"));
    mkdirSync("generated/blasto/services", { recursive: true });
    for (const [built, name] of Object.entries(services)) {
      copyFileSync(join(scratch, "built", built), "generated/blasto/services/" + name);
      chmodSync("generated/blasto/services/" + name, 0o644);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

// CI checks that each committed program belongs to the committed .blasto
// source without needing the compiler. Paths are relative to this Worker.
const programs = [
  { source: "blasto", outputs: [output], manifest: "generated/blasto/SHA256SUMS" },
  { source: "blasto/services", outputs: Object.values(services).sort().map(name => "generated/blasto/services/" + name),
    manifest: "generated/blasto/services/SHA256SUMS" },
];
function checksums({ source, outputs }) {
  const sources = readdirSync(source).filter(name => name.endsWith(".blasto")).sort();
  return [...sources.map(name => source + "/" + name), ...outputs].map(file =>
    createHash("sha256").update(readFileSync(file)).digest("hex") + "  " + file + "\n"
  ).join("");
}

if (process.argv.includes("--check")) {
  for (const program of programs) {
    let recorded = "";
    try { recorded = readFileSync(program.manifest, "utf8"); } catch { /* Report the mismatch below. */ }
    if (recorded !== checksums(program)) {
      console.error(`${program.manifest} does not match ${program.source}/*.blasto and its built files. Run npm run build:blasto and commit the result.`);
      process.exit(1);
    }
    console.log(`${program.manifest} matches the Blasto source and its built files`);
  }
} else if (process.argv.includes("--test-only")) {
  checkCompiler();
  run("test", entry);
  // The combined debug harness exceeds V8's limit on locals in a single WASM function.
  // Exercise every case with the same optimizer as the deployed program.
  run("test", entry, ...target, "--release");
  run("test", servicesEntry);
  run("test", servicesEntry, ...target, "--release");
} else {
  checkCompiler();
  mkdirSync("generated/blasto", { recursive: true });
  run("build", entry, ...target, "--release", "-o", output);
  chmodSync(output, 0o644);
  buildServices();
  for (const program of programs) writeFileSync(program.manifest, checksums(program));
}
