import assert from "node:assert/strict";
import test from "node:test";
import MdbasePlugin from "../main";
import { MemoryVault } from "./memoryVault";
import type { MdbaseConfig } from "../src/mdbaseCore";

type Schema = { config: MdbaseConfig };
function fixture(vault: MemoryVault) {
  const plugin = new MdbasePlugin({ vault } as never, {} as never);
  return plugin as unknown as {
    getConfigAndTypes(): Promise<Schema | null>;
    invalidateSchemaCache(): void;
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test("invalidated schema loads and their coalesced callers cannot replace newer rules", async () => {
  const vault = new MemoryVault();
  const file = await vault.create("mdbase.yaml", "spec_version: 0.3.0\nname: old\n");
  const cache = fixture(vault);
  const entered = deferred();
  const release = deferred();
  const read = vault.cachedRead.bind(vault);
  let first = true;
  vault.cachedRead = async (target) => {
    const document = await read(target);
    if (target.path === file.path && first) {
      first = false;
      entered.resolve();
      await release.promise;
    }
    return document;
  };
  const old = cache.getConfigAndTypes();
  await entered.promise;
  const coalesced = cache.getConfigAndTypes();
  await vault.modify(file, "spec_version: 0.3.0\nname: new\n");
  cache.invalidateSchemaCache();
  const current = await cache.getConfigAndTypes();
  release.resolve();
  assert.equal(current?.config.name, "new");
  assert.equal(await old, current, "older waiter must receive current rules, not republish its stale load");
  assert.equal(await coalesced, current, "coalesced waiters need the same invalidation fence");
  assert.equal(await cache.getConfigAndTypes(), current);
});

test("errors from an invalidated type read cannot replace a newer successful load", async () => {
  const vault = new MemoryVault();
  await vault.create("mdbase.yaml", "spec_version: 0.3.0\nname: rules\n");
  const file = await vault.create("_types/task.md", "---\nkind: mdbase.type\nname: task\nschema:\n  value:\n    type: object\n    properties:\n      title:\n        type: string\n---\n");
  const cache = fixture(vault);
  const entered = deferred();
  const release = deferred();
  const read = vault.cachedRead.bind(vault);
  let first = true;
  vault.cachedRead = async (target) => {
    if (target.path === file.path && first) {
      first = false;
      entered.resolve();
      await release.promise;
      throw new Error("the old type read was invalidated");
    }
    return read(target);
  };
  const old = cache.getConfigAndTypes();
  await entered.promise;
  cache.invalidateSchemaCache();
  const current = await cache.getConfigAndTypes();
  release.resolve();
  assert.ok(current);
  assert.equal(await old, current);
  assert.equal(await cache.getConfigAndTypes(), current);
});

test("an invalidated no-config result cannot conceal a newly created collection", async () => {
  const vault = new MemoryVault();
  const cache = fixture(vault);
  const old = cache.getConfigAndTypes();
  cache.invalidateSchemaCache();
  await vault.create("mdbase.yaml", "spec_version: 0.3.0\nname: created\n");
  const current = await cache.getConfigAndTypes();
  assert.equal(current?.config.name, "created");
  assert.equal(await old, current);
});

// A collection whose types live in a configured folder, as hosted collections do.
const CUSTOM_CONFIG = "spec_version: 0.3.0\nname: hosted\nsettings:\n  types_folder: _mdbase/types\n";
function typeFile(name: string): string {
  return `---\nkind: mdbase.type\nname: ${name}\nschema:\n  value:\n    type: object\n    properties:\n      title:\n        type: string\n---\n`;
}

type LoadedTypes = { types: Map<string, unknown> };
/** A plugin with one open workspace view that reloads the schema when refreshed, like the real view. */
function watchedFixture(vault: MemoryVault) {
  let onRefresh: (() => void) | null = null;
  let plugin!: {
    getConfigAndTypes(): Promise<LoadedTypes | null>;
    onVaultCreate(file: unknown): void;
  };
  const view = {
    refresh: async () => {
      await plugin.getConfigAndTypes();
      onRefresh?.();
    },
  };
  const workspace = { getLeavesOfType: () => [{ view }] };
  plugin = new MdbasePlugin({ vault, workspace } as never, {} as never) as never;
  let configReads = 0;
  const read = vault.cachedRead.bind(vault);
  vault.cachedRead = async (target) => {
    if (target.path === "mdbase.yaml") configReads++;
    return read(target);
  };
  return {
    plugin,
    /** Schema loads started so far (each one reads mdbase.yaml once). */
    loads: () => configReads,
    /** Resolves after the next view refresh has finished loading the schema. */
    nextViewRefresh: () => new Promise<void>(done => { onRefresh = () => { onRefresh = null; done(); }; }),
    /** Writes type files and delivers their create events, all within one tick. */
    deliver(...names: string[]) {
      const files = names.map(name => {
        const path = `_mdbase/types/${name}.md`;
        void vault.create(path, typeFile(name));
        return vault.getAbstractFileByPath(path);
      });
      for (const file of files) plugin.onVaultCreate(file);
    },
  };
}

async function typeNames(plugin: { getConfigAndTypes(): Promise<LoadedTypes | null> }): Promise<string[]> {
  return [...(await plugin.getConfigAndTypes())?.types.keys() ?? []].sort();
}

test("a burst of type files in a configured folder coalesces into one reload that registers all of them", async () => {
  const vault = new MemoryVault();
  await vault.create("mdbase.yaml", CUSTOM_CONFIG);
  await vault.create("_mdbase/types/book.md", typeFile("book"));
  const fixture = watchedFixture(vault);
  assert.deepEqual(await typeNames(fixture.plugin), ["book"]);
  const before = fixture.loads();

  const refreshed = fixture.nextViewRefresh();
  fixture.deliver("person", "event", "place");
  await refreshed;

  assert.deepEqual(await typeNames(fixture.plugin), ["book", "event", "person", "place"]);
  assert.equal(fixture.loads() - before, 1, "the burst must reload the schema once, not once per file");
});

test("a type file arriving while that reload runs triggers exactly one more reload", async () => {
  const vault = new MemoryVault();
  await vault.create("mdbase.yaml", CUSTOM_CONFIG);
  await vault.create("_mdbase/types/book.md", typeFile("book"));
  const fixture = watchedFixture(vault);
  assert.deepEqual(await typeNames(fixture.plugin), ["book"]);
  const before = fixture.loads();

  // Hold the burst's reload after it has listed the types folder.
  const entered = deferred();
  const release = deferred();
  const read = vault.cachedRead.bind(vault);
  let held = false;
  vault.cachedRead = async (target) => {
    if (target.path === "_mdbase/types/person.md" && !held) {
      held = true;
      entered.resolve();
      await release.promise;
    }
    return read(target);
  };

  const firstRefresh = fixture.nextViewRefresh();
  fixture.deliver("person", "event");
  await entered.promise;
  fixture.deliver("place");
  release.resolve();
  await firstRefresh;
  const lateRefresh = fixture.nextViewRefresh();
  await lateRefresh;

  assert.deepEqual(await typeNames(fixture.plugin), ["book", "event", "person", "place"]);
  assert.equal(fixture.loads() - before, 2, "the late file must cost one more reload, no more");
});

test("a type file created while the first schema load lists a configured folder is not lost", async () => {
  const vault = new MemoryVault();
  await vault.create("mdbase.yaml", CUSTOM_CONFIG);
  await vault.create("_mdbase/types/book.md", typeFile("book"));
  const fixture = watchedFixture(vault);
  const entered = deferred();
  const release = deferred();
  const read = vault.cachedRead.bind(vault);
  let held = false;
  vault.cachedRead = async (target) => {
    if (target.path === "_mdbase/types/book.md" && !held) {
      held = true;
      entered.resolve();
      await release.promise;
    }
    return read(target);
  };

  // No schema has loaded yet, so only the load in flight knows the folder.
  const initial = fixture.plugin.getConfigAndTypes();
  await entered.promise;
  fixture.deliver("person");
  release.resolve();

  assert.deepEqual([...(await initial)?.types.keys() ?? []].sort(), ["book", "person"]);
  assert.deepEqual(await typeNames(fixture.plugin), ["book", "person"]);
});
