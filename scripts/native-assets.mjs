// URL-addressed SDK tree, embedded lazily for the desktop and mobile sync hosts.
import { build } from "esbuild";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { checkNativeSdk } from "./native-sdk-contract.mjs";
import { encodeZ85 } from "../src/sync/native/z85.mjs";

export async function nativeAssetBytes() {
  const index = process.argv.indexOf("--native-sdk");
  const sdk = resolve(index < 0 ? "node_modules/@mdbase-dev/sdk" : process.argv[index + 1]);
  const environment = process.argv.includes("--lab") ? "lab" : process.argv.includes("--staging") ? "staging" : "production";
  checkNativeSdk(sdk);
  const trust = readFileSync(resolve(sdk, "dist/application/packaged-trust.js"), "utf8");
  if (!trust.includes(`"environment":"${environment}"`)) throw new Error(`Native SDK must be authentically packaged for ${environment}; no environment retargeting`);
  const declaration = readFileSync(resolve(sdk, "dist/application/declaration.js"), "utf8");
  if (!declaration.includes("native")) throw new Error("A native-platform SDK with vault namespace isolation is required");
  const namespacePath = resolve(sdk, "dist/application/storage-scope.js");
  if (!existsSync(namespacePath)) throw new Error("Native sync build blocked: replace the pinned SDK with an authenticated production bundle containing native-platform and vault-isolation support");
  const namespace = readFileSync(namespacePath, "utf8");
  if (!namespace.includes("bundle-storage:")) throw new Error("A vault-isolated native SDK is required");
  const pins = JSON.parse(readFileSync(resolve(sdk, "dist/application/asset-pins.json")));
  const assets = {
    "/index.html": Buffer.from('<!doctype html><html><head><meta charset="utf-8"></head><body><script type="module" src="/app.js"></script></body></html>'),
  };
  for (const [name, pin] of [["runtime.wasm", pins.runtime], ["sqlite3.wasm", pins.sqlite], ["sqlite3.js", pins.sqlite.initializer]]) {
    const bytes = readFileSync(resolve(sdk, "dist/native", name));
    if (bytes.length !== pin.bytes || createHash("sha256").update(bytes).digest("hex") !== pin.sha256) throw new Error(`SDK integrity mismatch: ${name}`);
    assets[`/sdk/native/${name}`] = bytes;
  }
  // The SDK pins the official OPFS async proxy but turns that storage backend
  // off, so it never loads the file, and the published package leaves it out.
  // Embed it only when the package ships it, and check it against its pin.
  const proxyPath = resolve(sdk, "dist/native/sqlite3-opfs-async-proxy.js");
  if (pins.sqlite.asyncProxy && existsSync(proxyPath)) {
    const bytes = readFileSync(proxyPath);
    if (bytes.length !== pins.sqlite.asyncProxy.bytes || createHash("sha256").update(bytes).digest("hex") !== pins.sqlite.asyncProxy.sha256) throw new Error("SDK proxy integrity mismatch");
    assets["/sdk/native/sqlite3-opfs-async-proxy.js"] = bytes;
  }
  for (const [url, entry, bundle] of [
    ["/sdk/application/sdk.js", "dist/index.js", true],
    ["/sdk/application/worker.js", "dist/application/worker.js", false],
  ]) {
    // Both iframe imports must resolve to the same client and receipt classes.
    const input = bundle ? { stdin: {
      contents: 'export * from "./dist/index.js"; export { serveRoomPort } from "./dist/room-port.js";', resolveDir: sdk,
    } } : { entryPoints: [resolve(sdk, entry)] };
    const result = await build({ ...input, absWorkingDir: sdk, bundle, platform: "browser", format: "esm", target: "es2022", minify: true, write: false });
    assets[url] = Buffer.from(result.outputFiles[0].contents);
  }
  const page = await build({
    entryPoints: ["src/sync/native/page.ts"], bundle: true, platform: "browser", format: "esm", target: "es2022", minify: true, write: false,
    define: { __MDBASE_ENVIRONMENT__: JSON.stringify(environment) },
    plugins: [{ name: "native-sdk", setup(b) {
      b.onResolve({ filter: /^@mdbase-dev\/sdk(?:\/room-port)?$/ }, () => ({ path: "./sdk/application/sdk.js", external: true }));
    } }],
  });
  assets["/app.js"] = Buffer.from(page.outputFiles[0].contents);
  return assets;
}

export async function nativeAssets() {
  const assets = await nativeAssetBytes();
  return Object.fromEntries(Object.entries(assets).map(([url, bytes]) => [url, encodeZ85(gzipSync(bytes, { level: 9 }))]));
}
