import assert from "node:assert/strict";
import test from "node:test";
import MdbasePlugin from "../main";
import { desktopModules, MdbaseCli, readLinkFiles } from "../src/sync/daemon";
import { layoutFromConfig, isExcludedPath } from "../src/sync/native/classify";

test("legacy migration persists repaired fields and preserves unrelated preferences on reload", async () => {
  let data = {
    mirrorProfile: { collectionId: "collection", name: "私のノート" }, syncSettingsVersion: 999,
    validateOnOpen: false, validateOnSave: "false", mdbaseAppPath: {}, typeDrafts: [],
    futurePreference: { exclude: ["private/**"] },
  } as Record<string, unknown>;
  const plugin = new MdbasePlugin({} as never, {} as never);
  let writes = 0;
  plugin.loadData = async () => structuredClone(data);
  plugin.saveData = async value => { data = structuredClone(value); writes++; };
  await plugin.loadSettings();
  assert.deepEqual(data.legacyConnect, { collectionId: "collection", name: "私のノート" });
  assert.deepEqual(data.futurePreference, { exclude: ["private/**"] });
  assert.equal(data.validateOnOpen, false);
  assert.equal(data.validateOnSave, true);
  assert.deepEqual(data.typeDrafts, {});
  assert.equal(data.mdbaseAppPath, "");
  assert.ok(!("mirrorProfile" in data) && !("syncSettingsVersion" in data));
  await plugin.loadSettings();
  assert.deepEqual(plugin.settings, data);
  assert.equal(writes, 1);
});

test("a malformed exclusions setting leaves built-in exclusions and valid sibling settings intact", () => {
  const layout = layoutFromConfig({ settings: { exclude: { unexpected: true }, types_folder: "型" } });
  assert.equal(layout.typesFolder, "型");
  assert.equal(isExcludedPath("nested/.private/n.md", layout), true);
  assert.equal(isExcludedPath("nested/公開/n.md", layout), false);
});

test("daemon capability failures and partial identity files recover on the next read", async t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  const host: Record<string, unknown> = {};
  Object.defineProperty(globalThis, "window", { configurable: true, value: host });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  });
  assert.throws(desktopModules, { reason: "mobile" });
  await assert.rejects(new MdbaseCli(() => null).status(), { reason: "not_installed" });
  const token = "a".repeat(64);
  let identity = "null";
  let port = 65536;
  let timedOut = true;
  const modules: Record<string, unknown> = {
    os: { homedir: () => "/fixture" }, path: { join: (...parts: string[]) => parts.join("/") },
    fs: { promises: { readFile: async (file: string) => file.endsWith("daemon.json") ? identity : JSON.stringify({ token, port }) } },
    child_process: { execFile: (_binary: string, _args: string[], options: { timeout: number }, done: (error: Error | null, stdout?: string) => void) => {
      assert.equal(options.timeout, 15000);
      if (!timedOut) return done(null, "{truncated");
      done(Object.assign(new Error("timed out"), { killed: true }));
    } },
  };
  host.require = (name: string) => modules[name];
  await assert.rejects(new MdbaseCli(() => "fixture").status(), { code: "timeout" });
  timedOut = false;
  await assert.rejects(new MdbaseCli(() => "fixture").status(), { code: "internal" });
  await assert.rejects(readLinkFiles(), { code: "internal" });
  identity = JSON.stringify({ device: "device", noise_pk: token });
  await assert.rejects(readLinkFiles(), { code: "internal" });
  port = 65535;
  assert.deepEqual(await readLinkFiles(), { port, token, device: "device", noisePk: token });
});

test("unreadable data.json propagates the read error without overwriting the vault settings", async () => {
  const plugin = new MdbasePlugin({} as never, {} as never);
  plugin.loadData = async () => JSON.parse("{");
  plugin.saveData = async () => assert.fail("unexpected settings write");
  await assert.rejects(plugin.loadSettings(), SyntaxError);
});

test("vaults with missing settings receive independent draft containers", async () => {
  const load = async () => {
    const plugin = new MdbasePlugin({} as never, {} as never);
    plugin.loadData = async () => null;
    await plugin.loadSettings();
    return plugin.settings;
  };
  const first = await load();
  const second = await load();
  assert.notEqual(first.typeDrafts, second.typeDrafts);
  assert.notEqual(first.archivedTypeDrafts, second.archivedTypeDrafts);
});
