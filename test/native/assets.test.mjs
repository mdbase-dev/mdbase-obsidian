import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import { nativeAssetBytes, nativeAssets } from "../../scripts/native-assets.mjs";

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

test("desktop serves and mobile extracts the original bytes of every shipped Z85 asset", async t => {
  // The builder checks the SDK-native inputs against asset-pins.json. For the
  // generated page and scripts the pre-compression build output is the reference.
  const original = await nativeAssetBytes();
  const packed = await nativeAssets();
  assert.deepEqual(Object.keys(packed).sort(), Object.keys(original).sort());
  for (const [name, entry] of Object.entries(packed)) {
    assert.ok(Array.isArray(entry), name);
    const [length, text] = entry;
    assert.equal(text.length, Math.ceil(length / 4) * 5, name);
    // First Z85 word of a gzip stream (1f 8b 08 00); Base64 would start H4sI.
    assert.equal(text.slice(0, 5), "abZy8", name);
  }

  const dir = mkdtempSync(join(tmpdir(), "obsidian-packed-assets-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "assets.json"), JSON.stringify(packed));
  const module = join(dir, "hosts.cjs");
  await build({
    stdin: { contents: `export { DesktopHost } from "./src/sync/native/desktop";
      export { MobileHost, decodeAsset } from "./src/sync/native/mobile";
      export { PluginSettingTab } from "obsidian";`, resolveDir: process.cwd() },
    alias: { "embedded:assets": join(dir, "assets.json"), obsidian: resolve("test/obsidian-mock.cjs") },
    bundle: true, platform: "node", format: "cjs", outfile: module,
  });

  const require = createRequire(import.meta.url);
  globalThis.window = { require, setTimeout, clearTimeout, location: { origin: "http://localhost" } };
  const { DesktopHost, MobileHost, decodeAsset, PluginSettingTab } = require(module);
  PluginSettingTab.apiVersion = "1.12.3";
  const options = { data: { vaultId: "test-vault" }, capability: "test", stopped: () => false, async save() {}, log() {} };
  const manifest = { dir: ".plugin" };
  const desktop = new DesktopHost({ vault: { adapter: { getBasePath: () => dir } } }, manifest);
  t.after(() => desktop.close());
  const { origin } = await desktop.open(options);

  const extracted = new Map();
  const adapter = {
    getResourcePath: file => `http://localhost/vault/${file}`,
    async exists() { return true; }, // Existing sync-engine directory from a previous install.
    async appendBinary() {},
    async writeBinary(file, bytes) { extracted.set(file, bytes); },
  };
  const mobile = new MobileHost({ vault: { adapter } }, manifest);
  t.after(() => mobile.close());
  await mobile.open(options);

  for (const [name, bytes] of Object.entries(original)) {
    const expected = sha256(bytes);
    const response = await fetch(`${origin}${name}?bridge=test`);
    assert.equal(response.status, 200, name);
    assert.equal(sha256(new Uint8Array(await response.arrayBuffer())), expected, name);
    // Mobile generates its own blob index. Exercise its reader directly for that one asset.
    const mobileBytes = name === "/index.html" ? await decodeAsset(name, packed[name])
      : new Uint8Array(extracted.get(`.plugin/sync-engine${name}`));
    assert.equal(sha256(mobileBytes), expected, name);
  }
});
