import { build } from "esbuild";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = resolve(import.meta.dirname, "..");
const artifacts = resolve(root, "artifacts");
const bundlePath = resolve(artifacts, "worker-bundle.js");
const obfuscatedPath = resolve(artifacts, "worker-obfuscated.js");
const manifestPath = resolve(artifacts, "build-manifest.json");
const obfuscatorPath = resolve(root, "scripts/obfuscate_worker.py");
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

await mkdir(artifacts, { recursive: true });
const result = await build({
  entryPoints: [resolve(root, "src/index.ts")],
  bundle: true,
  format: "esm",
  platform: "browser",
  external: ["node:crypto"],
  target: "es2022",
  write: false,
  legalComments: "none",
  treeShaking: true,
});
if (result.outputFiles.length !== 1) throw new Error(`Expected one bundled Worker file, received ${result.outputFiles.length}`);

let bundled = result.outputFiles[0].text;
const aliasExport = bundled.match(/export\s*\{\s*([A-Za-z_$][\w$]*)\s+as\s+default\s*\};?\s*$/);
if (aliasExport) {
  const workerName = aliasExport[1];
  bundled = bundled.replace(aliasExport[0], `export default { fetch: ${workerName}.fetch };\n`);
}
if (!/export\s+default\s*\{/.test(bundled)) {
  throw new Error("Bundled output must export a default Worker object literal before obfuscation.");
}
const externalImports = [...bundled.matchAll(/^\s*import\s+(?:[^;\n]*?\s+from\s*)?["']([^"']+)["'];?/gm)].map((match) => match[1]);
const unsupportedImports = externalImports.filter((source) => source !== "cloudflare:sockets" && source !== "node:crypto");
if (unsupportedImports.length) throw new Error(`Unexpected external imports remained in the bundled Worker: ${unsupportedImports.join(", ")}`);
await writeFile(bundlePath, bundled, "utf8");

const obfuscation = spawnSync("python3", [obfuscatorPath, bundlePath, "-o", obfuscatedPath], { encoding: "utf8" });
if (obfuscation.stdout) process.stdout.write(obfuscation.stdout);
if (obfuscation.stderr) process.stderr.write(obfuscation.stderr);
if (obfuscation.status !== 0) throw new Error(`Local obfuscator exited with status ${obfuscation.status}`);

const { readFile } = await import("node:fs/promises");
const payload = await readFile(obfuscatedPath);
const wrapped = payload.toString("utf8");
if (!wrapped.includes('import { scrypt as nodeScrypt } from "node:crypto";') || !wrapped.includes('new Function("connect","nodeScrypt"')) {
  throw new Error("Obfuscated Worker must keep node:crypto static and inject scrypt into the wrapper.");
}
const manifest = {
  purpose: "isolated local review candidate; no deployment performed",
  source_entrypoint: "src/index.ts",
  asset_directory: "public/",
  public_pages: ["/ (beta admin dashboard)", "/catalog (public product catalog)"],
  beta_contracts_preserved: ["/api/auth/*", "/api/admin/*", "/api/public/*", "/telegram/webhook", "/health"],
  bundle_export: "default Worker object with fetch handler",
  external_modules: ["cloudflare:sockets", "node:crypto"],
  bundle_sha256: sha256(bundled),
  obfuscated_sha256: sha256(payload),
  bundle_bytes: Buffer.byteLength(bundled),
  obfuscated_bytes: payload.byteLength,
  obfuscator: obfuscatorPath,
  deploy_performed: false,
};
await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
console.log(`Bundled Worker: ${bundlePath}`);
console.log(`Obfuscated payload: ${obfuscatedPath}`);
console.log(`Manifest: ${manifestPath}`);
