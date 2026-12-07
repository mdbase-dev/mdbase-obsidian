import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ExternalMoves, HOLD_MS } from "../src/sync/externalMoves";
import { WatchedVault } from "./obsidianWatcher";

// The plugin uses window timers (Obsidian's popout-safe convention); plain Node has no window.
(globalThis as { window?: unknown }).window ??= globalThis;

const ID = "note-id";

function setup(paths = ["a.md"], openPath = "a.md") {
  const vault = new WatchedVault(paths);
  const pane = vault.open(openPath);
  let location: string | null | undefined = "a.md";
  const asked: string[] = [];
  const moves = new ExternalMoves({
    adapter: vault.adapter,
    has: vault.has,
    isOpen: vault.isOpen,
    idAt: path => (path === "a.md" ? ID : undefined),
    where: async id => { asked.push(id); return location; },
  });
  assert.equal(moves.install(), true);
  return { vault, pane, moves, asked, move: (to: string | null | undefined) => { location = to; } };
}

async function until(check: () => boolean, message: string, timeout = HOLD_MS * 2) {
  const end = Date.now() + timeout;
  while (!check()) {
    if (Date.now() >= end) throw new Error(message);
    await delay(5);
  }
}

test("a note the desktop app moved stays open in its pane: watcher adds the new file first", async () => {
  const { vault, pane, move } = setup();
  move("Folder/b.md");
  vault.watcher("file-created", "Folder/b.md", { mtime: 2 });
  vault.watcher("file-removed", "a.md");
  await until(() => pane.path === "Folder/b.md", "pane follows the move");
  assert.deepEqual(vault.panes, [pane], "the pane stays open on the same file");
  assert.deepEqual(vault.events, ["create Folder/b.md", "delete Folder/b.md", "rename a.md -> Folder/b.md", "modify Folder/b.md"]);
  assert.deepEqual([...vault.files.keys()], ["Folder/b.md"]);
  assert.equal(vault.files.get("Folder/b.md"), pane);
  assert.deepEqual(pane.stat, { mtime: 2 });
});

test("a note the desktop app moved stays open in its pane: watcher removes the old file first", async () => {
  const { vault, pane, move } = setup();
  move("b.md");
  vault.watcher("file-removed", "a.md");
  await delay(20);
  assert.deepEqual(vault.events, [], "the removal is held");
  vault.watcher("file-created", "b.md", { mtime: 3 });
  assert.equal(pane.path, "b.md");
  assert.deepEqual(vault.panes, [pane]);
  assert.deepEqual(vault.events, ["rename a.md -> b.md", "modify b.md"]);
});

test("the app may report the new path a little after the file moved", async () => {
  const { vault, pane, move, asked } = setup();
  vault.watcher("file-created", "b.md");
  vault.watcher("file-removed", "a.md");
  await until(() => asked.length >= 3, "asked again while the app still has the old path");
  move("b.md");
  await until(() => pane.path === "b.md", "pane follows");
  assert.deepEqual(vault.panes, [pane]);
});

test("a deleted note closes its pane as before", async () => {
  const { vault, move } = setup();
  move(null);
  vault.watcher("file-removed", "a.md");
  await until(() => vault.events.length > 0, "removal released");
  assert.deepEqual(vault.events, ["delete a.md"]);
  assert.deepEqual(vault.panes, []);
});

test("removals the app can't place go through after the hold", async () => {
  const { vault, move } = setup();
  move(undefined);
  vault.watcher("file-removed", "a.md");
  await delay(HOLD_MS / 2);
  assert.deepEqual(vault.events, []);
  await until(() => vault.events.length > 0, "released at the deadline");
  assert.deepEqual(vault.events, ["delete a.md"]);
});

test("closed notes, notes the app doesn't hold, and other files are removed at once", () => {
  const { vault } = setup(["a.md", "c.md", "d.png"], "c.md");
  vault.watcher("file-removed", "a.md");
  vault.watcher("file-removed", "c.md");
  vault.watcher("file-removed", "d.png");
  assert.deepEqual(vault.events, ["delete a.md", "delete c.md", "delete d.png"]);
});

test("a file put back at its own path keeps its pane", async () => {
  const { vault, pane } = setup();
  vault.watcher("file-removed", "a.md");
  vault.watcher("file-created", "a.md", { mtime: 5 });
  assert.deepEqual(vault.events, ["modify a.md"]);
  assert.deepEqual(vault.panes, [pane]);
  await delay(HOLD_MS + 50);
  assert.deepEqual(vault.events, ["modify a.md"], "nothing is released later");
});

test("a new file opened at the target before the move resolves keeps its own pane", async () => {
  const { vault, pane, move } = setup();
  vault.watcher("file-created", "b.md");
  const other = vault.open("b.md");
  vault.watcher("file-removed", "a.md");
  move("b.md");
  await until(() => vault.events.includes("delete a.md"), "old pane released");
  assert.deepEqual(vault.panes, [other]);
  assert.equal(pane.path, "a.md");
});

test("unhooking lets held removals through and restores Obsidian's callback", () => {
  const { vault, moves, move } = setup();
  const hooked = vault.adapter.handler;
  move(undefined);
  vault.watcher("file-removed", "a.md");
  moves.uninstall();
  assert.deepEqual(vault.events, ["delete a.md"]);
  assert.notEqual(vault.adapter.handler, hooked);
  vault.watcher("file-created", "x.md");
  assert.deepEqual(vault.events, ["delete a.md", "create x.md"]);
});

test("nothing is hooked without the adapter's watcher callback", () => {
  const moves = new ExternalMoves({ adapter: {}, has: () => false, isOpen: () => true, idAt: () => ID, where: async () => "b.md" });
  assert.equal(moves.install(), false);
});
