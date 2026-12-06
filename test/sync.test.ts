import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { test } from "node:test";
import type { MdbaseClient } from "@mdbase-dev/sdk/thin-client";
import { SyncController, safeFolderName, type MergedChange, type SyncSnapshot } from "../src/sync/controller";
import { MdbaseError, candidateBinaries, collectionIdFrom, stateDir, vaultCollection, type CollectionStatus, type DaemonStatus } from "../src/sync/daemon";
import { applyScalarEdits, type FenceEntry, EditorFence, hashText, minimalChange, scalarToUtf16 } from "../src/sync/editorFence";
import { AWAITING_APPROVAL, HANDED_OVER, NEEDS_APPROVAL, STARTING_STALLED, errorText, failedText, modeName, signOutText, stoppedText, summarize, unlockProblemText } from "../src/sync/words";
import { describeFailure } from "../src/sync/native/failures";
import { differingLines, nameFromLink, syncNowSummary } from "../src/workspace/syncPane";
import type { ActivityKind } from "../src/sync/native/device";

test("the lazy daemon link exposes the packaged connection functions", async () => {
  const link = await import("../src/sync/daemonSdk");
  const sdk = await import("@mdbase-dev/sdk/thin-client");
  assert.deepEqual(Object.keys(link).sort(), ["connect", "loadOrCreateClientKey", "localLinkConnector"]);
  assert.equal(link.connect, sdk.connect);
  assert.equal(link.loadOrCreateClientKey, sdk.loadOrCreateClientKey);
  assert.equal(link.localLinkConnector, sdk.localLinkConnector);
});

const ID = "0b6f1c1e-6f77-4a4b-9a57-7f2a1d1f0c11";

function collection(overrides: Partial<CollectionStatus> = {}): CollectionStatus {
  return {
    id: ID, name: "Notes", root: "/home/me/Notes", mode: "synced", state: "ready", log: "hosted", notices: [],
    sync: { confirmed_through: 3, head_known: 3, pending: 0, holds: 0, unresolved: 0, connection: "online" }, ...overrides,
  };
}

function snapshot(overrides: Partial<SyncSnapshot> = {}): SyncSnapshot {
  const c = collection();
  return {
    daemon: "running", error: null, status: { account: { signed_in: true, online: true }, collections: [c] }, collection: c, prefix: "",
    live: null, link: "open", holds: [], approvals: [], merged: [], signingIn: null, busy: null, ...overrides,
  };
}

test("the status summary prefers what needs a person, then progress, then calm", () => {
  assert.equal(summarize(snapshot()).label, "Synced");
  assert.equal(summarize(snapshot()).tone, "ok");
  assert.equal(summarize(snapshot({ collection: collection({ state: "moving" }) })).label, "Setting up sync");
  assert.equal(summarize(snapshot({ collection: collection({ sync: { confirmed_through: 1, head_known: 3, pending: 0, holds: 0, unresolved: 0, connection: "online" } }) })).label, "Updating");
  const offline = summarize(snapshot({ collection: collection({ sync: { confirmed_through: 3, head_known: 3, pending: 2, holds: 0, unresolved: 0, connection: "offline" } }) }));
  assert.equal(offline.label, "Offline");
  assert.match(offline.detail, /2 changes are saved here/);
  const held = summarize(snapshot({ holds: [{ id: "h", path: "a.md", reason: "conflict", hasTheirs: true, mine: null, theirs: null }] }));
  assert.equal(held.label, "1 file needs you");
  assert.equal(held.tone, "attention");
  const signedOut = summarize(snapshot({ status: { account: { signed_in: false, online: true }, collections: [] } }));
  assert.equal(signedOut.label, "Signed out");
  assert.equal(summarize(snapshot({ collection: collection({ state: "failed", reason: "folder_missing" }) })).detail, "The vault folder moved or was renamed. Re-add it from Sync.");
  assert.match(summarize(snapshot({ collection: collection({ state: "unavailable", reason: "sync_not_eligible" }) })).detail, /sign-in stopped working/);
  const live = summarize(snapshot({ live: { confirmedThrough: 3, headKnown: 3, pending: 1, holds: 0, unresolved: 0, connection: "online", incidents: [] } as never }));
  assert.equal(live.label, "Syncing", "live link status wins over the last CLI poll");
  assert.equal(summarize(snapshot({ live: { confirmedThrough: 3, headKnown: 3, pending: 0, holds: 0, unresolved: 0, connection: "online", incidents: [{ kind: "quota_exceeded" }] } as never })).detail,
    "Your mdbase storage is full. Changes stay on this computer until there's room.");
  assert.equal(summarize(snapshot({ collection: null })).syncing, false);
  const joining = summarize(snapshot({ collection: collection({ mode: "synced_e2e", state: "opening", sync: { confirmed_through: 2, head_known: 4, pending: 0, holds: 0, unresolved: 0, connection: "online", last_error: "waiting_for_key" } }) }));
  assert.equal(joining.label, "Private: first computer only");
  assert.match(joining.detail, /first computer only for now.*Cloud copy collections have no such limit/);
  const unreachable = summarize(snapshot({
    status: { account: { signed_in: true, online: false }, collections: [] },
    live: { confirmedThrough: 3, headKnown: 3, pending: 1, holds: 0, unresolved: 0, connection: "connecting", incidents: [] } as never,
  }));
  assert.equal(unreachable.label, "Offline", "a server that can't be reached reads as offline, not as connecting forever");
  assert.match(unreachable.detail, /1 change is saved here/);
  const stopped = summarize(snapshot({ daemon: "not_running", status: null }));
  assert.equal(stopped.syncing, true, "a synced vault keeps its status bar while the app is stopped");
  assert.equal(summarize(snapshot({ daemon: "not_installed", collection: null, status: null })).label, "Sync off");
});

test("collection kinds and errors read as plain words", () => {
  assert.equal(modeName("synced_e2e"), "Private");
  assert.equal(modeName("synced"), "Cloud copy");
  assert.equal(modeName("local"), "This computer only");
  assert.equal(errorText({ code: "invalid_request", reason: "folder_not_empty", message: "x" }), "That folder already has files. Choose a new folder name.");
  assert.equal(errorText({ code: "rate_limited", message: "x" }), "Too many attempts. Wait a few minutes, then try again.");
  assert.equal(errorText({ code: "internal", message: "disk is full" }), "Disk is full.");
  assert.match(errorText({ code: "unavailable", reason: "sync_refused", message: "server refused (409 not_current_private)" }), /couldn't find that collection/);
  assert.match(errorText({ code: "unauthenticated", reason: "registration_mismatch", message: "this account does not own the local registration" }), /sign-in stopped working/);
  assert.match(errorText({ code: "unavailable", reason: "daemon_unreachable", message: "daemon protocol: credential store unavailable: platform failure" }), /password store/);
});

test("the mdbase tool is looked for where each OS installer puts it", () => {
  const none = () => undefined;
  assert.deepEqual(candidateBinaries("linux", "/home/me", none, () => []).slice(0, 2), ["/usr/bin/mdbase", "/usr/local/bin/mdbase"]);
  assert.equal(candidateBinaries("darwin", "/Users/me", none, () => [])[0], "/Applications/mdbase connect.app/Contents/Resources/mdbase-next/mdbase");
  const win = candidateBinaries("win32", "C:\\Users\\me", (name) => (name === "LOCALAPPDATA" ? "C:\\Users\\me\\AppData\\Local" : undefined), () => ["app-0.9.0", "app-0.10.2", "packages"]);
  assert.deepEqual(win.slice(0, 2), [
    "C:\\Users\\me\\AppData\\Local\\mdbase_connect\\app-0.10.2\\resources\\mdbase-next\\mdbase.exe",
    "C:\\Users\\me\\AppData\\Local\\mdbase_connect\\app-0.9.0\\resources\\mdbase-next\\mdbase.exe",
  ]);
  assert.ok(candidateBinaries("linux", "/home/me", (name) => (name === "PATH" ? "/opt/bin:/usr/bin" : undefined), () => []).includes("/opt/bin/mdbase"));
  assert.equal(stateDir("linux", "/home/me", none), "/home/me/.local/state/mdbase");
  assert.equal(stateDir("darwin", "/Users/me", none), "/Users/me/Library/Application Support/mdbase");
});

test("the vault's collection is its own folder or one folder inside it", () => {
  const status = (roots: string[]): DaemonStatus => ({ account: { signed_in: true, online: true }, collections: roots.map((root) => collection({ root })) });
  assert.deepEqual(vaultCollection(status(["/home/me/Notes/"]), "/home/me/Notes", "linux")?.prefix, "");
  assert.equal(vaultCollection(status(["/home/me/Notes/Team"]), "/home/me/Notes", "linux")?.prefix, "Team");
  assert.equal(vaultCollection(status(["/home/me/Notes2"]), "/home/me/Notes", "linux"), null);
  assert.equal(vaultCollection(status(["C:\\Users\\Me\\notes"]), "c:\\users\\me\\Notes", "win32")?.prefix, "");
});

test("pasted links and folder names are cleaned up", () => {
  assert.equal(collectionIdFrom(`obsidian://mdbase-join?collection=${ID.toUpperCase()}&name=Notes`), ID);
  assert.equal(collectionIdFrom("not an id"), null);
  assert.equal(nameFromLink(`obsidian://mdbase-join?collection=${ID}&name=%5Btest%5D%20Team%20notes`), "[test] Team notes");
  assert.equal(nameFromLink(ID), "");
  assert.equal(safeFolderName(' ..Team: "notes"/2026 '), "Team notes 2026");
  assert.equal(safeFolderName("///"), "mdbase");
});

test("scalar offsets count astral characters once", () => {
  const text = "a😀b";
  assert.deepEqual(scalarToUtf16(text, [0, 1, 2, 3]), [0, 1, 3, 4]);
  assert.equal(applyScalarEdits(text, [[2, 3, "c"], [0, 1, ""]]), "😀c");
  assert.throws(() => applyScalarEdits(text, [[0, 2, "x"], [1, 3, "y"]]), RangeError);
  assert.deepEqual(minimalChange("hello world", "hello there world"), { from: 6, to: 6, text: "there " });
  assert.equal(minimalChange("same", "same"), null);
});

function editorView(path: string, value: string, saved: string | null = value) {
  const transactions: unknown[] = [];
  const view = {
    file: { path },
    lastSavedData: saved,
    dirty: false,
    saving: false,
    getMode: () => "source",
    getViewData: () => value,
    editor: {
      getValue: () => value,
      offsetToPos: (offset: number) => ({ line: 0, ch: offset }),
      transaction: (tx: { changes: { from: { ch: number }; to?: { ch: number }; text: string }[] }) => {
        transactions.push(tx);
        const change = tx.changes[0];
        value = value.slice(0, change.from.ch) + change.text + value.slice(change.to?.ch ?? change.from.ch);
      },
    },
  };
  return { view, transactions, value: () => value };
}

test("the fence reports open notes inside the collection folder and applies only on the expected base", () => {
  const a = editorView("Team/Plan.md", "one two", "one");
  const outside = editorView("Other.md", "x");
  const fence = new EditorFence({ getLeavesOfType: () => [{ view: a.view }, { view: outside.view }, { view: {} }] }, "Team");
  assert.deepEqual(fence.report(), [{ path: "Plan.md", dirty: true, buffer: hashText("one two") }]);
  assert.deepEqual(fence.apply({ path: "Missing.md", base: hashText(""), edits: [], expected: hashText("") }), { outcome: "not_open" });
  assert.deepEqual(fence.apply({ path: "Plan.md", base: hashText("one"), edits: [[3, 3, "!"]], expected: hashText("one!") }), { outcome: "buffer_changed", buffer: "one two" });
  assert.deepEqual(fence.apply({ path: "Plan.md", base: hashText("one two"), edits: [[3, 3, " and"]], expected: hashText("one and two") }), { outcome: "applied" });
  assert.equal(a.value(), "one and two");
  assert.equal(a.transactions.length, 1);
  assert.deepEqual(fence.apply({ path: "Plan.md", base: hashText("one two"), edits: [[3, 3, " and"]], expected: hashText("one and two") }), { outcome: "applied" }, "already applied in this buffer");
  assert.equal(a.transactions.length, 1);
  const unknownSaveState = editorView("Team/Plan.md", "one", null);
  assert.equal(new EditorFence({ getLeavesOfType: () => [{ view: unknownSaveState.view }] }, "Team").report()[0].dirty, true, "unknown save state reports dirty");
});

test("the most recently active split supplies the buffer and alone receives the transaction", () => {
  const older = editorView("Plan.md", "older");
  const recent = editorView("Plan.md", "recent");
  const leaves = [{ view: older.view, activeTime: 1 }, { view: recent.view, activeTime: 2 }];
  const workspace = { getLeavesOfType: () => leaves, getMostRecentLeaf: () => ({ view: {} }) };
  const fence = new EditorFence(workspace, "");
  const entry = { path: "Plan.md", dirty: false, buffer: hashText("recent") };
  assert.deepEqual(fence.report(), [entry]);
  older.view.dirty = true;
  assert.deepEqual(fence.report(), [{ ...entry, dirty: true }]);
  assert.deepEqual(fence.apply({ path: entry.path, base: hashText("older"), expected: hashText("older!"), edits: [[5, 5, "!"]] }),
    { outcome: "buffer_changed", buffer: "recent" });
  assert.deepEqual(fence.apply({ path: entry.path, base: entry.buffer, expected: hashText("recent!"), edits: [[6, 6, "!"]] }),
    { outcome: "applied" });
  assert.equal(recent.value(), "recent!");
  assert.equal(recent.transactions.length, 1);
  assert.equal(older.value(), "older");
  assert.equal(older.transactions.length, 0);
});

test("without activation times the fence uses the workspace's recent leaf or the first matching leaf", () => {
  const first = { view: editorView("Plan.md", "first").view };
  const second = { view: editorView("Plan.md", "second", null).view };
  let recent = second;
  const fence = new EditorFence({ getLeavesOfType: () => [first, second], getMostRecentLeaf: () => recent }, "");
  assert.deepEqual(fence.report(), [{ path: "Plan.md", dirty: true, buffer: hashText("second") }]);
  recent = { view: editorView("Other.md", "").view };
  assert.deepEqual(fence.report(), [{ path: "Plan.md", dirty: true, buffer: hashText("first") }]);
});

test("a clean Reading view reports its visible text and releases the file unless it already shows the change", () => {
  const { view, transactions } = editorView("Plan.md", "hidden", "visible");
  view.getMode = () => "preview";
  view.getViewData = () => "visible";
  const fence = new EditorFence({ getLeavesOfType: () => [{ view }] }, "");
  const base = hashText("visible");
  assert.deepEqual(fence.report(), [{ path: "Plan.md", buffer: base, dirty: false }]);
  const request = { path: "Plan.md", base, edits: [[7, 7, "!"]] as [number, number, string][], expected: hashText("visible!") };
  assert.deepEqual(fence.apply({ ...request, expected: base }), { outcome: "applied" });
  assert.deepEqual(fence.apply(request), { outcome: "not_open" });
  assert.deepEqual(fence.apply({ ...request, base: hashText("older") }), { outcome: "not_open" });
  assert.equal(transactions.length, 0);
});

test("Reading-only splits refuse a file write while any split is dirty or its save state is unknown", () => {
  const recent = editorView("Plan.md", "visible");
  const other = editorView("Plan.md", "older");
  recent.view.getMode = other.view.getMode = () => "preview";
  const fence = new EditorFence({ getLeavesOfType: () => [
    { view: other.view, activeTime: 1 }, { view: recent.view, activeTime: 2 },
  ] }, "");
  const request = { path: "Plan.md", base: hashText("visible"), edits: [[7, 7, "!"]] as [number, number, string][], expected: hashText("visible!") };
  other.view.dirty = true;
  assert.deepEqual(fence.report(), [{ path: "Plan.md", dirty: true, buffer: request.base }]);
  assert.throws(() => fence.apply(request));
  assert.throws(() => fence.apply({ ...request, base: hashText("older") }));
  other.view.dirty = false;
  other.view.lastSavedData = null;
  assert.throws(() => fence.apply(request));
  other.view.lastSavedData = other.value();
  assert.deepEqual(fence.apply(request), { outcome: "not_open" });
});

test("the most recent source-mode view answers even when the Reading view was active last", () => {
  const source = editorView("Plan.md", "source");
  const older = editorView("Plan.md", "older");
  const reading = editorView("Plan.md", "preview");
  reading.view.getMode = () => "preview";
  const fence = new EditorFence({ getLeavesOfType: () => [
    { view: reading.view, activeTime: 3 }, { view: older.view, activeTime: 1 }, { view: source.view, activeTime: 2 },
  ] }, "");
  const base = hashText("source");
  assert.deepEqual(fence.report(), [{ path: "Plan.md", buffer: base, dirty: false }]);
  assert.deepEqual(fence.apply({ path: "Plan.md", base, edits: [[6, 6, "!"]], expected: hashText("source!") }), { outcome: "applied" });
  assert.equal(source.value(), "source!");
  assert.equal(source.transactions.length, 1);
  assert.equal(reading.transactions.length, 0);
  assert.equal(older.transactions.length, 0);
});

test("an open view that cannot answer and invalid edits fail the callback", () => {
  const { view } = editorView("Plan.md", "one");
  const workspace = { getLeavesOfType: () => [{ view }] };
  const fence = new EditorFence(workspace, "");
  const req = { path: "Plan.md", base: hashText("one"), expected: hashText("one!") };
  assert.deepEqual(fence.apply({ ...req, edits: [[1, 1, "!"]] }), { outcome: "buffer_changed", buffer: "one" });
  assert.throws(() => fence.apply({ ...req, edits: [[4, 4, "!"]] }), RangeError);
  view.editor.transaction = () => { throw new Error("transaction failed"); };
  assert.throws(() => fence.apply({ ...req, edits: [[3, 3, "!"]] }), /transaction failed/);
  const unreadable = new EditorFence({ getLeavesOfType: () => [{ view: { file: view.file } }] }, "");
  assert.throws(() => unreadable.apply({ ...req, edits: [] }));
});

test("the daemon link reclaims immediately on every open, debounces changes, and retires its fence on close", async (t) => {
  const sdk = await import("@mdbase-dev/sdk/thin-client");
  const note = editorView("Plan.md", "open");
  const leaves = [{ view: note.view }];
  const reports: FenceEntry[][] = [];
  let onLink!: Parameters<MdbaseClient["onLink"]>[0];
  let apply!: Parameters<MdbaseClient["offerFence"]>[0];
  const client = {
    link: "open" as MdbaseClient["link"],
    reportFence: async (open: FenceEntry[]) => { reports.push(open); },
    offerFence: (handler: typeof apply) => { apply = handler; },
    onLink: (listener: typeof onLink) => { onLink = listener; return () => {}; },
    onStatus: () => () => {}, onHolds: () => () => {}, onConflicts: () => () => {},
    listConflicts: async () => [], close: () => {},
  };
  const controller = new SyncController({
    workspace: () => ({ getLeavesOfType: () => leaves }), vaultPath: () => "/home/me/Notes",
    vaultTopLevel: () => [], binaryOverride: () => "", openUrl: () => {}, appVersion: "test",
  }, false, async () => ({
    ...await import("../src/sync/daemonSdk"),
    loadOrCreateClientKey: (name) => sdk.loadOrCreateClientKey(name, { storage: sdk.memoryKeyStorage() }),
    connect: async () => client as unknown as MdbaseClient,
  }));
  t.mock.method(controller.cli, "status", async () => snapshot().status);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => controller.stop());
  const open = new Promise<void>((resolve) => {
    const off = controller.subscribe(() => {
      if (controller.snapshot.link === "open") { off(); resolve(); }
    });
  });
  controller.start();
  await open;
  const entry = { path: "Plan.md", buffer: hashText("open"), dirty: false };
  assert.deepEqual(reports, [[entry]], "initial open, before the clock advances");

  const transition = (state: MdbaseClient["link"]) => { client.link = state; onLink(state, null); };
  for (const dirty of [true, false]) {
    controller.reportFenceSoon();
    transition("reconnecting");
    note.view.dirty = dirty;
    transition("open");
    assert.deepEqual(reports.at(-1), [{ ...entry, dirty }], "reopen captures the current view immediately");
  }
  assert.equal(reports.length, 3);
  controller.reportFenceSoon();
  t.mock.timers.tick(250);
  controller.reportFenceSoon();
  t.mock.timers.tick(299);
  assert.equal(reports.length, 3);
  leaves.pop();
  t.mock.timers.tick(1);
  assert.deepEqual(reports.slice(3), [[]], "closing the last note sends an empty replacement report");

  const request = { path: "Plan.md", base: entry.buffer, edits: [[4, 4, "!"]] as [number, number, string][], expected: hashText("open!") };
  assert.deepEqual(await apply(request), { outcome: "not_open" });
  leaves.push({ view: note.view });
  note.view.editor.transaction = () => { throw new Error("editor refused the transaction"); };
  await assert.rejects(apply(request), /editor refused the transaction/);
  controller.reportFenceSoon();
  controller.stop();
  transition("open"); // Already queued by the old SDK client.
  controller.reportFenceSoon();
  t.mock.timers.tick(300);
  assert.equal(reports.length, 4);
  await assert.rejects(apply(request), /fence is unavailable/);
});

test("comparisons show only the lines that differ, with one line around them", () => {
  assert.deepEqual(differingLines("a\nb\nc\nd\ne", "a\nb\nX\nd\ne"), ["…\nb\nc\nd\n…", "…\nb\nX\nd\n…"]);
  assert.deepEqual(differingLines("one", "two"), ["one", "two"]);
  assert.deepEqual(differingLines("a\nb", "a\nb\nc"), ["…\nb", "…\nb\nc"]);
});

test("Sync now says what the press did", () => {
  const e = (kind: ActivityKind) => ({ at: 1, kind, path: "a.md" });
  assert.equal(syncNowSummary([], 0, 0, true, true, { state: "saved", connection: "online", health: null, pending: 0 }).text, "Already up to date");
  const r = syncNowSummary([e("uploaded"), e("uploaded"), e("downloaded")], 0, 0, true, true);
  assert.equal(r.text, "2 files sent, 1 file received");
  assert.equal(r.tone, "ok");
  const f = syncNowSummary([], 1, 0, true, true);
  assert.equal(f.text, "1 file couldn't sync");
  assert.equal(f.tone, "attention");
  assert.equal(syncNowSummary([], 0, 0, false, false).tone, "attention");
});

test("offline outranks upload progress in the sync status (QA-3)", () => {
  const s = { daemon: "running", collection: null, status: null, error: null, busy: null, live: null,
    direct: { text: "Syncing: uploading 100% (0 MiB)", phase: { kind: "ready", sync: { state: "saved_on_device", connection: "reconnecting", pending: 3, health: "unreachable" } } } } as unknown as SyncSnapshot;
  const summary = summarize(s);
  assert.equal(summary.label, "Offline");
  assert.match(summary.detail, /Offline\. Changes are saved here/);
  const catching = { ...s, direct: { text: "Checking your files: catching up with changes from other devices", statusKind: "busy", phase: { kind: "ready", sync: { state: "saved", connection: "online", health: null, pending: 0 } } } } as unknown as SyncSnapshot;
  assert.equal(summarize(catching).label, "Syncing", "a pending full-scan retry isn't 'Synced' (QA-2)");
  assert.doesNotMatch(summarize(catching).detail, /up to date/);
});

test("a Private collection waiting for its key reads as locked, not as a problem", () => {
  const s = { daemon: "running", collection: null, status: null, error: null, busy: null, live: null,
    direct: { text: "Enter your encryption password to sync this Private collection.", phase: { kind: "needs_unlock", unlock: { mode: "password", unlocking: false, name: "Journal" } } } } as unknown as SyncSnapshot;
  const locked = summarize(s);
  // The status bar shows "Locked" rather than hiding (LAB F2).
  assert.deepEqual([locked.label, locked.tone, locked.syncing], ["Locked", "attention", true]);
  const unlocking = summarize({ ...s, direct: { text: "Unlocking your collection.", phase: { kind: "needs_unlock", unlock: { mode: "password", unlocking: true, name: "Journal" } } } } as unknown as SyncSnapshot);
  assert.deepEqual([unlocking.label, unlocking.tone], ["Unlocking", "busy"]);
});

test("a vault whose sync stopped keeps the status bar, saying it stopped (LAB F1)", () => {
  const base = { daemon: "running", collection: null, status: null, error: null, busy: null, live: null } as unknown as SyncSnapshot;
  const synced = summarize({ ...base, direct: { text: "Everything is up to date.", phase: { kind: "ready", sync: { state: "saved", connection: "online", health: null, pending: 0 } } } } as unknown as SyncSnapshot);
  assert.deepEqual([synced.label, synced.syncing], ["Synced", true]);
  // The SDK keeps its last sync summary on the problem phase.
  const text = stoppedText({ key: "installation_scope_removed", title: "Access was removed", message: "Engine words." });
  const stopped = summarize({ ...base, direct: { text, phase: { kind: "problem", sync: { state: "saved", connection: "online", health: null, pending: 0 }, problem: { key: "installation_scope_removed" } } } } as unknown as SyncSnapshot);
  assert.deepEqual([stopped.label, stopped.tone, stopped.syncing], ["Sync needs attention", "problem", true], "shown, not hidden with its old words");
  assert.equal(stopped.detail, text);
});

test("a stop explained by the sync engine reads as plain sentences (LAB F4)", () => {
  const removed = stoppedText({ key: "installation_scope_removed", code: "access_removed", action: "approve", title: "Access was removed",
    message: "This app's previous installation cannot regain access to this collection. Request access again to approve a new installation for this collection. Your other collections keep their access." });
  assert.match(removed, /^Sync stopped\. Access to this collection was removed/);
  assert.match(removed, /Request access again/);
  for (const text of [removed, stoppedText({ title: "Something broke", message: "Try later." }), stoppedText({ title: "Title only" }), stoppedText(null)]) {
    assert.doesNotMatch(text, /:|\.\.|Check Sync|installation/, text);
    assert.match(text, /^Sync stopped\. \S.*\.$/);
  }
  assert.equal(stoppedText({ title: "Something broke", message: "try later" }), "Sync stopped. Something broke. Try later.");
});

test("an unfinished sign-in reads as a step to take, not a stopped sync (prod F1)", () => {
  const problem = { key: "refused", code: "refused", action: "sign_in", title: "Sign-in wasn't finished", message: "Access wasn't approved. Sign in again when you're ready." };
  const text = stoppedText(problem);
  assert.equal(text, "Sign-in wasn't finished. Access wasn't approved. Sign in again when you're ready.");
  const base = { daemon: "running", collection: null, status: null, error: null, busy: null, live: null } as unknown as SyncSnapshot;
  const summary = summarize({ ...base, direct: { text, phase: { kind: "problem", problem } } } as SyncSnapshot);
  assert.deepEqual([summary.label, summary.tone, summary.syncing, summary.detail], ["Sign in again", "attention", true, text]);
});

test("a collection waiting for approval shows in the status bar and says what to do (LAB F-1)", () => {
  const base = { daemon: "running", collection: null, status: null, error: null, busy: null, live: null } as unknown as SyncSnapshot;
  const summary = summarize({ ...base, direct: { text: NEEDS_APPROVAL(), phase: { kind: "needs_approval" } } } as SyncSnapshot);
  assert.deepEqual([summary.label, summary.tone, summary.syncing], ["Needs approval", "attention", true]);
  assert.match(summary.detail, /Request access again/);
});

test("waiting for a bound collection's approval keeps the status bar, saying so (prod O3)", () => {
  const base = { daemon: "running", collection: null, status: null, error: null, busy: null, live: null } as unknown as SyncSnapshot;
  const waiting = summarize({ ...base, direct: { text: AWAITING_APPROVAL(), phase: { kind: "authorizing" }, bound: true } } as SyncSnapshot);
  assert.deepEqual([waiting.label, waiting.tone, waiting.syncing, waiting.detail], ["Waiting for approval", "attention", true, AWAITING_APPROVAL()]);
  // A first sign-in waiting in the browser is the person's next step: shown too (issue 62).
  const first = summarize({ ...base, direct: { text: "Finish signing in in your browser.", phase: { kind: "authorizing" } } } as SyncSnapshot);
  assert.deepEqual([first.label, first.tone, first.syncing], ["Finish sign-in", "attention", true]);
});

test("starting that doesn't finish shows in the status bar; ordinary starting doesn't (prod F1, second run)", () => {
  const base = { daemon: "running", collection: null, status: null, error: null, busy: null, live: null } as unknown as SyncSnapshot;
  const starting = summarize({ ...base, direct: { text: "Starting sync", phase: { kind: "starting" } } } as SyncSnapshot);
  assert.equal(starting.syncing, false);
  const stalled = summarize({ ...base, direct: { text: STARTING_STALLED(), phase: { kind: "starting", stalled: true } } } as SyncSnapshot);
  assert.deepEqual([stalled.label, stalled.tone, stalled.syncing], ["Sync not starting", "attention", true]);
  assert.match(stalled.detail, /Restart sync/);
});

test("a stop the engine says needs a reload names Restart sync instead (prod F1, second run)", () => {
  const stopped = stoppedText({ code: "application_worker_binding", key: "application_failed", title: "The app stopped", message: "Something inside the app stopped working. Your data is safe. Reload to continue.", action: "reload" });
  assert.equal(stopped, "Sync stopped. Something inside sync stopped working. Your notes here are untouched. Choose Restart sync to continue.");
  assert.equal(stoppedText({ key: "open_failed", title: "Couldn't open your collection", message: "Something went wrong", action: "reload" }),
    "Sync stopped. Couldn't open your collection. Something went wrong. Choose Restart sync to continue.");
  assert.equal(stoppedText({ action: "reload" }), "Sync stopped. Choose Restart sync to continue.");
  assert.match(stoppedText({ key: "recovery_required", action: "reload" }), /^Sync stopped\. It stopped to keep your data safe\./);
});

test("after Move to mdbase app the status bar is neutral and says what's next (prod F5)", () => {
  const base = { daemon: "running", collection: null, status: null, error: null, busy: null, live: null } as unknown as SyncSnapshot;
  const summary = summarize({ ...base, direct: { text: HANDED_OVER(), phase: { kind: "handed_over" } } } as SyncSnapshot);
  assert.equal(summary.label, "Moved to mdbase app");
  assert.equal(summary.tone, "quiet");
  assert.match(summary.detail, /add this folder in the mdbase app/);
  assert.doesNotMatch(`${summary.label} ${summary.detail}`, /attention|problem|error/i);
});

test("a stop the plugin noticed reads as one plain sentence (prod F4)", () => {
  assert.equal(failedText("Another app may be syncing this folder, so Obsidian is waiting. Your files here are untouched."),
    "Sync stopped. Another app may be syncing this folder, so Obsidian is waiting. Your files here are untouched.");
  assert.equal(failedText("something went wrong (conflict revision). Your files here are untouched"), "Sync stopped. Something went wrong (conflict revision). Your files here are untouched.");
  assert.doesNotMatch(failedText("x."), /\.\.|Check Sync/);
});

test("a failed unlock says what to do, in the plugin's words where it has them", () => {
  assert.equal(unlockProblemText(null), null);
  assert.match(unlockProblemText({ key: "wrong_secret", message: "engine text" }) ?? "", /doesn't match/);
  assert.equal(unlockProblemText({ key: "something_new", message: "The engine's own sentence." }), "The engine's own sentence.");
  assert.match(unlockProblemText({}) ?? "", /Couldn't unlock/);
});

test("known note refusals say what is wrong (QA-4)", () => {
  assert.equal(describeFailure({ code: "invalid_request", reason: "invalid_frontmatter" }).title, "Properties can't be read");
  assert.equal(describeFailure({ code: "invalid_request", reason: "record_too_large" }).title, "Too large to sync");
});

test("sign-out says when mdbase couldn't be told or local data stayed (issue 65)", () => {
  assert.equal(signOutText({ server: "revoked", local: "erased" }), null);
  assert.equal(signOutText({ server: "not_paired", local: "erased" }), null);
  assert.equal(signOutText(null), null);
  assert.match(signOutText({ server: "incomplete", local: "erased" }) ?? "", /^Signed out on this device\. mdbase couldn't be reached, so this device is still listed under your account .* Remove it under Apps/);
  assert.match(signOutText({ server: "revoked", local: "incomplete" }) ?? "", /Some sign-in data on this device couldn't be removed/);
  assert.match(errorText({ code: "conflict", reason: "sign_out_pending_writes", message: "x" }), /haven't reached mdbase yet, so you're still signed in/);
});

test("authored error messages are never masked by generic code or reason fallbacks", async () => {
  assert.equal(
    errorText({ code: "unavailable", message: "server down" }),
    "mdbase can't reach the server right now. Check your connection and try again.",
  );
  assert.equal(
    errorText({ code: "unavailable", message: "", authored: true }),
    "mdbase can't reach the server right now. Check your connection and try again.",
  );
  assert.equal(
    errorText({ code: "unavailable", message: "Obsidian isn't linked to mdbase right now.", authored: true }),
    "Obsidian isn't linked to mdbase right now.",
  );
  assert.equal(
    errorText({ code: "unavailable", reason: "mobile", message: "Sync needs Obsidian for desktop.", authored: true }),
    "Sync needs Obsidian for desktop.",
  );
  assert.equal(
    errorText({ code: "invalid_request", reason: "folder_not_empty", message: 'The folder "Notes" already has files. Choose another name.', authored: true }),
    'The folder "Notes" already has files. Choose another name.',
  );

  // Verify the real MdbaseErrors rejected by SyncController actions preserve their authored messages.
  const controller = new SyncController({
    workspace: () => ({ getLeavesOfType: () => [] }),
    vaultPath: () => null,
    vaultTopLevel: () => [],
    binaryOverride: () => "",
    openUrl: () => {},
    appVersion: "test",
  }, true);
  const change = { entry: {} as never, path: "a.md", kind: "field", field: "status", kept: "a", lost: "b", lostValue: "b" } as MergedChange;
  for (const [promise, expected] of [
    [controller.dismissMerged(change), "Obsidian isn't linked to mdbase right now."],
    [controller.useOtherValue(change), "Obsidian isn't linked to mdbase right now."],
    [controller.setUp("cloud", "Notes"), "Sync needs Obsidian for desktop."],
    [controller.join(ID, "Notes"), "Sync needs Obsidian for desktop."],
  ] as [Promise<unknown>, string][]) {
    let caught: unknown;
    try { await promise; } catch (error) { caught = error; }
    assert.ok(caught instanceof MdbaseError);
    assert.equal(caught.code, "unavailable");
    assert.equal(caught.authored, true);
    assert.equal(errorText(caught), expected);
  }
});

test("SyncController.check surfaces ownership errors and local startup exceptions without blaming the server", async (t) => {
  const dir = fs.mkdtempSync(path.resolve("test/.sync-check-"));
  const originalRequire = (window as unknown as { require?: unknown }).require;
  (window as unknown as { require?: unknown }).require = createRequire(import.meta.url);
  const warnings: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args); });
  t.after(() => {
    (window as unknown as { require?: unknown }).require = originalRequire;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const makeController = (createNative: NonNullable<ConstructorParameters<typeof SyncController>[0]["createNative"]>) => {
    const controller = new SyncController({
      workspace: () => ({ getLeavesOfType: () => [] }),
      vaultPath: () => dir,
      vaultTopLevel: () => [],
      binaryOverride: () => "",
      openUrl: () => {},
      appVersion: "test",
      createNative,
    }, false);
    t.after(() => controller.stop());
    return controller;
  };

  // 1. Unreadable .mdbase/host.json surfaces its authored waiting message.
  fs.mkdirSync(path.join(dir, ".mdbase"), { recursive: true });
  const markerPath = path.join(dir, ".mdbase/host.json");
  fs.writeFileSync(markerPath, "{not valid json");
  const unreadable = makeController(async () => assert.fail("createNative should not run"));
  await unreadable.refresh();
  assert.equal(unreadable.snapshot.daemon, "error");
  assert.equal(unreadable.snapshot.error?.code, "internal");
  assert.equal(unreadable.snapshot.error?.authored, true);
  assert.equal(
    summarize(unreadable.snapshot).detail,
    "Sync can't tell whether another app is already syncing this vault, so it's waiting. Your notes here are untouched.",
  );

  // 2. owner === "wait" (unknown host in .mdbase/host.json) surfaces its authored message.
  fs.writeFileSync(markerPath, JSON.stringify({ host: "other-app" }));
  const waiting = makeController(async () => assert.fail("createNative should not run"));
  await waiting.refresh();
  assert.equal(waiting.snapshot.daemon, "error");
  assert.equal(waiting.snapshot.error?.code, "internal");
  assert.equal(waiting.snapshot.error?.authored, true);
  assert.equal(
    summarize(waiting.snapshot).detail,
    "Another app is already syncing this vault. Turn sync off there first. Your notes here are untouched.",
  );

  // 3. Unexpected exception from createNative() surfaces a local error, never server-unreachable.
  fs.unlinkSync(markerPath);
  warnings.length = 0;
  const broken = makeController(async () => { throw new Error("native sync host failed to load"); });
  broken.start();
  await broken.refresh();
  assert.equal(broken.snapshot.daemon, "error");
  assert.equal(broken.snapshot.error?.code, "internal");
  assert.equal(broken.snapshot.error?.authored, false);
  const brokenDetail = summarize(broken.snapshot).detail;
  assert.equal(brokenDetail, "Native sync host failed to load.");
  assert.doesNotMatch(brokenDetail, /can't reach the server/i);
  assert.equal(warnings.length, 1);

  // 4. Existing MdbaseError thrown during startup preserves its code, reason, and authored flag.
  const authoredMdbase = makeController(async () => {
    throw new MdbaseError("unavailable", "Sync needs Obsidian for desktop.", "mobile", true);
  });
  authoredMdbase.start();
  await authoredMdbase.refresh();
  assert.equal(authoredMdbase.snapshot.daemon, "error");
  assert.equal(authoredMdbase.snapshot.error?.code, "unavailable");
  assert.equal(authoredMdbase.snapshot.error?.reason, "mobile");
  assert.equal(authoredMdbase.snapshot.error?.authored, true);
  assert.equal(summarize(authoredMdbase.snapshot).detail, "Sync needs Obsidian for desktop.");
});
