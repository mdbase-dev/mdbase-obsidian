import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Doc } from "yjs";
import { JSDOM } from "jsdom";
import { history, undo } from "@codemirror/commands";
import { Compartment, EditorState, StateEffect, Text, Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { roomBinding, showRoomPeers } from "@mdbase-dev/ui/room";
import { joinRoom, type RoomHandle } from "@mdbase-dev/sdk/room";
import { MemoryReplica, type MemoryReplicaOptions } from "@mdbase-dev/sdk/testing";
import type { MdbaseClient, Peer } from "@mdbase-dev/sdk/thin-client";
import * as sdk from "@mdbase-dev/sdk/thin-client";
import { bodyFrom, NoteRooms, roomCursors, roomTextFits } from "../src/sync/noteRooms";
import { EditorFence, hashText, type FenceEntry, type MarkdownViewLike } from "../src/sync/editorFence";
import MdbasePlugin from "../main";
import { RoomFileRule } from "./roomFileRule";
import { SyncController } from "../src/sync/controller";
import { ExternalMoves } from "../src/sync/externalMoves";
import { WatchedVault } from "./obsidianWatcher";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
const win = dom.window;
Object.assign(globalThis, { window: win, Window: win.Window, document: win.document, MutationObserver: win.MutationObserver });
win.Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
win.Range.prototype.getBoundingClientRect = () => new win.DOMRect();
after(() => win.close());

async function until(check: () => boolean, message: string, timeout = 3000) {
  await assert.doesNotReject(async () => {
    const end = Date.now() + timeout;
    while (!check()) {
      if (Date.now() >= end) throw new Error(message);
      await delay(5);
    }
  }, message);
}

// Markdown cases in runtime/crates/core/src/doc.rs::tests, with the exact
// source (including BOM, CRLF and missing final newline).
test("Core's Markdown frontmatter boundaries", () => {
  const cases = [
    ["---\ntitle: T\n---\nBody\n", "Body\n"],
    ...["Body only\n", " ---\na: 1\n---\n", "\n---\na: 1\n---\n", "---\na: 1\n", "--- \na: 1\n---\n", "---", ""].map(s => [s, s]),
    ["\uFEFF---\r\na: 1\r\n---\r\nx\r\n", "x\r\n"], ["---\na: 1\n---", ""],
    ...["", "- a\n", "a: [\n"].map(yaml => ["---\n" + yaml + "---\nb\n", "b\n"]),
    ["\uFEFFbody", "body"], ["---\n---\r", "---\n---\r"],
  ];
  for (const [source, body] of cases) {
    const doc = Text.of(source.split("\n"));
    assert.equal(doc.sliceString(bodyFrom(doc)), body, JSON.stringify(source));
  }
});

function editor(t: TestContext, file: { path: string }, source: string) {
  const cm = new EditorView({ doc: source, extensions: [history()], parent: document.body });
  t.after(() => cm.destroy());
  const offsetToPos = (offset: number) => {
    const line = cm.state.doc.lineAt(offset);
    return { line: line.number - 1, ch: offset - line.from };
  };
  const offset = (p: { line: number; ch: number }) => cm.state.doc.line(p.line + 1).from + p.ch;
  const view: MarkdownViewLike = {
    file, getViewData: () => cm.state.sliceDoc(), getMode: () => "source", dirty: false, saving: false, lastSavedData: source,
    editor: { cm, offsetToPos, transaction: ({ changes }) => cm.dispatch({ changes: changes.map(e => ({
      from: offset(e.from), to: e.to && offset(e.to), insert: e.text,
    })) }) },
  };
  return { view, cm, text: view.getViewData, save: () => { view.lastSavedData = view.getViewData(); } };
}
const BODY = "A note.";
const YAML = "---\ntitle: Note\n---\n";
const PATH = "Folder/note.md";
const markers = ["room-file-v1", "fence", "room-v1"];
const events = { changed() {}, ended() {} };
// The vendored SDK strips @internal declarations; observe the real transport in tests.
const transport = (client: MdbaseClient) => (client as unknown as { ready(): Promise<sdk.Session> }).ready();
async function fixture(t: TestContext, options: MemoryReplicaOptions = {}, body = BODY, head = YAML, restoreLedger = true) {
  const replica = new MemoryReplica({ confirmDelayMs: 0, features: markers, ...options });
  const record = replica.seed({ path: "note.md", body });
  const connector = replica.connector();
  const client = await sdk.connect({ connector, app: { name: "Obsidian", version: "test" }, features: markers, reconnect: { minDelayMs: 10, maxDelayMs: 15 } });
  // Most cases start with a restored ledger. Startup tests let the controller open it.
  if (restoreLedger) await until(() => client.ledger.getSnapshot().restored, "restored device ledger");
  const file = { path: PATH };
  const note = editor(t, file, head + body);
  const leaves = [{ view: note.view, activeTime: 1 }];
  const workspace = { getLeavesOfType: (type: string) => type === "markdown" ? leaves : [] };
  const fence = new EditorFence(workspace, "Folder");
  const rooms = new NoteRooms(client, fence, () => {}, () => {});
  const report = () => rooms.reported(fence.report());
  const session = await transport(client);
  const request = session.request.bind(session);
  const wire = t.mock.method(session, "request");
  const calls = (method: string) => wire.mock.calls.filter(c => c.arguments[0] === method);
  const peerClients: MdbaseClient[] = [];
  const handles: RoomHandle[] = [];
  const peerClient = async () => {
    const other = await replica.client();
    peerClients.push(other);
    return other;
  };
  const join = async (other: MdbaseClient, id = record.id) => {
    const h = await joinRoom(other, id);
    handles.push(h);
    h.listen(events);
    await until(() => h.status === "live", "peer live", 5000);
    return h;
  };
  t.after(async () => {
    await rooms.stop();
    for (const h of handles) h.close();
    for (const c of peerClients) c.close();
    client.close();
  });
  const live = () => until(() => rooms.isLive(note.view), "plugin bound");
  return { replica, connector, record, client, session, request, wire, calls, file, note, leaves, fence, rooms, report, peerClient, join, workspace, live };
}

// Observe confirmed room entries and the replica's accepted leave. Tests drive
// file saves and fence acknowledgements independently of the editor buffer.
function fileRule(t: TestContext, f: Awaited<ReturnType<typeof fixture>>, observer = f.session) {
  const rule = new RoomFileRule("note.md", f.note.text(), f.replica.allRecords[0].body,
    () => f.replica.allRecords[0].body, (body, revision) => {
      if (f.replica.allRecords[0].confirmedSeq !== revision) return false;
      f.replica.editElsewhere(f.record.id, { body });
      return true;
    }, () => f.replica.hold(f.record.id), () => f.replica.allRecords[0].pending ? null : f.replica.allRecords[0].confirmedSeq);
  t.after(observer.onPush("room_entry", payload => {
    const body = payload instanceof Map ? (payload as Map<unknown, unknown>).get(3) : undefined;
    rule.confirmed(typeof body === "string" ? body : undefined);
  }));
  const request = f.session.request.bind(f.session);
  t.mock.method(f.session, "request", async (...args: Parameters<typeof request>) => {
    const result = await request(...args);
    if (args[0] === "room_leave") rule.left();
    return result;
  });
  return rule;
}

test("live typing converges before checkpoint, remote typing survives undo, YAML follows Core", async t => {
  const f = await fixture(t);
  const peer = await f.join(await f.peerClient());
  peer.text!.insert(0, "other ");
  const mounts: boolean[] = [];
  f.note.cm.dispatch({ effects: StateEffect.appendConfig.of(EditorView.updateListener.of(update => {
    for (const tr of update.transactions) if (tr.reconfigured) mounts.push(tr.docChanged);
  })) });
  mounts.length = 0;
  f.report();
  await f.live();
  assert.equal(f.note.text(), YAML + "other " + BODY);
  assert.deepEqual(mounts, [true], "mount and show text in one transaction");
  f.note.cm.dispatch({ changes: { from: f.note.cm.state.doc.length, insert: " mine" }, userEvent: "input.type" });
  await until(() => peer.text?.toString() === "other A note. mine", "plugin typing reached SDK");
  peer.text!.insert(0, "later ");
  await until(() => f.note.text() === YAML + "later other A note. mine", "peer typed after local edit");
  assert.equal(f.replica.allRecords[0].body, BODY, "no checkpoint yet");
  assert.ok(undo(f.note.cm));
  await until(() => peer.text?.toString() === "later other " + BODY, "undo kept peer's text");
  f.note.cm.dispatch({ changes: { from: 11, insert: "x" } });
  assert.equal(peer.text!.toString(), "later other " + BODY);
  const closing = f.note.text().lastIndexOf("---");
  f.note.cm.dispatch({ changes: { from: closing, to: closing + 1 } });
  await until(() => peer.text?.toString() === f.note.text(), "broken delimiter is body");
  f.note.cm.dispatch({ changes: { from: closing, insert: "-" } });
  await until(() => peer.text?.toString() === "later other " + BODY, "completed delimiter removes YAML");
});

test("typing during the actual join leaves and a clean pause retries without duplication", async t => {
  const f = await fixture(t);
  const rule = fileRule(t, f);
  const original = f.request;
  let release!: () => void;
  const hold = new Promise<void>(r => release = r);
  let joined = false;
  f.wire.mock.mockImplementation(async (...args) => {
    const response = await original(...args);
    if (args[0] === "room_join") { joined = true; await hold; }
    return response;
  });
  f.report();
  await until(() => joined, "replica accepted join");
  f.note.cm.dispatch({ changes: { from: f.note.cm.state.doc.length, insert: " mine" } });
  release();
  await until(() => f.calls("room_leave").length === 1, "stale join left");
  assert.equal(f.note.text(), YAML + BODY + " mine");
  assert.equal(f.rooms.isLive(f.note.view), false);
  f.report();
  f.note.save();
  f.report();
  await delay(30);
  assert.equal(f.calls("room_join").length, 1, "neither unsaved nor mismatched saved text joins");
  rule.file = f.note.text();
  rule.reported(f.fence.report());
  rule.advance(15_000);
  assert.equal(rule.result, "capture");
  f.report();
  await f.live();
  assert.equal(f.note.text(), YAML + BODY + " mine");
  assert.equal(f.calls("room_join").length, 2);
});

test("a write pending on the device postpones admission even with identical body", async t => {
  const f = await fixture(t, { confirmDelayMs: null });
  const writer = await f.peerClient();
  const record = await writer.get(f.record.id);
  await writer.update(record, { patch: { title: "pending" } });
  f.report();
  await until(() => f.calls("get").length > 0, "read the pending record");
  await delay(20);
  assert.equal(f.calls("room_join").length, 0);
  f.replica.confirmAll();
  await until(() => !f.client.ledger.getSnapshot().pending.length, "ledger clear");
  f.report();
  await f.live();
});

for (const refusal of ["16 rooms", "16 members", "large body", "read-only"]) {
  test(refusal + " leaves ordinary editing", async t => {
    const body = refusal === "large body" ? "é".repeat(524289) : BODY;
    const f = await fixture(t, refusal === "read-only" ? { role: "viewer" } : {}, body, "");
    if (refusal === "16 rooms") {
      const other = await f.peerClient();
      for (let i = 0; i < 16; i++) await f.join(other, f.replica.seed({ path: i + ".md", body: "x" }).id);
    } else if (refusal === "16 members") {
      for (let i = 0; i < 16; i++) await f.join(await f.peerClient());
    }
    f.report();
    if (refusal !== "read-only") await until(() => f.calls("room_join").length > 0, "replica asked to admit note");
    await delay(30);
    assert.ok(!f.rooms.isLive(f.note.view));
    if (refusal === "read-only") assert.equal(f.calls("room_join").length, 0);
    assert.equal(f.calls("presence_join").length, 0);
    f.note.cm.dispatch({ changes: { from: 0, insert: "+" } });
    assert.equal(f.note.text(), "+" + body);
    assert.equal(f.calls("submit").length, 0);
  });
}

test("split replay and the fence keep using the pane admitted to the room", async t => {
  const f = await fixture(t);
  const a = f.note;
  const b = editor(t, f.file, a.text());
  f.leaves.push({ view: b.view, activeTime: 0 });
  for (const [source, target] of [[a, b], [b, a]]) {
    source.cm.dispatch({ effects: StateEffect.appendConfig.of(EditorView.updateListener.of(update => {
      for (const tr of update.transactions) {
        if (!tr.docChanged || tr.isUserEvent("set")) continue;
        setTimeout(() => {
          target.cm.dispatch({ changes: tr.changes, annotations: Transaction.userEvent.of("set") });
          f.rooms.viewsChanged();
        }, 10);
      }
    })) });
  }
  f.report();
  await f.live();
  const peer = await f.join(await f.peerClient());
  let edits = 0;
  peer.text!.observe(() => edits++);
  a.cm.dispatch({ changes: { from: YAML.length, insert: "a" } });
  await until(() => peer.text?.toString() === "a" + BODY && a.text() === b.text(), "first replay");
  // Focus can move before the follower receives the bound pane’s replay.
  peer.text!.insert(0, "peer ");
  await until(() => a.text().includes("peer "), "peer edit in bound pane");
  b.cm.focus();
  f.rooms.viewsChanged();
  await until(() => a.text() === b.text(), "split replay");
  assert.equal(f.rooms.isLive(b.view), false);
  assert.equal(f.rooms.isLive(a.view), true);
  b.cm.dispatch({ changes: { from: YAML.length, insert: "b" } });
  await until(() => peer.text?.toString() === "bpeer a" + BODY && a.text() === b.text(), "second replay");
  assert.equal(edits, 3);
  assert.equal(f.calls("room_join").length, 1);

  a.save();
  b.view.dirty = true;
  assert.deepEqual(f.fence.report(), [{ path: "note.md", dirty: false, buffer: hashText(b.text()) }]);
  const before = b.text();
  const change = { path: "note.md", base: hashText(before), edits: [[4, 4, "x"]] as [number, number, string][], expected: hashText(before.slice(0, 4) + "x" + before.slice(4)) };
  assert.deepEqual(f.fence.apply(change), { outcome: "applied" });
  assert.equal(a.text()[4], "x");
  assert.equal(b.text(), before, "fence used only the bound editor before replay");
  assert.equal(f.fence.report()[0].buffer, hashText(a.text()), "report hashes the bound pane before replay");
  await until(() => a.text() === b.text(), "fence replay");
  assert.equal(edits, 3, "frontmatter-only apply stayed outside the room");
});

function peerCaret(view: EditorView, label: string) {
  return Array.from(view.contentDOM.querySelectorAll("[aria-hidden=true]")).find(el => el.textContent === label);
}

test("a peer sees the existing body caret when the focused pane joins", async t => {
  const f = await fixture(t);
  const other = await f.peerClient();
  const peer = await f.join(other);
  let peers: Peer[] = [];
  t.after(other.presence.subscribe(f.record.id, value => { peers = value; }));
  f.note.cm.focus();
  f.note.cm.dispatch({ selection: { anchor: YAML.length + 2 } });
  f.report(); await f.live();

  const y = await import("yjs");
  const selection = () => (peers[0]?.state as { selection?: { anchor: object; head: object } })?.selection;
  await until(() => !!selection(), "peer received the caret without another selection change");
  for (const position of [selection()!.anchor, selection()!.head]) {
    const absolute = y.createAbsolutePositionFromRelativePosition(y.createRelativePositionFromJSON(position), peer.text!.doc!);
    assert.equal(absolute?.type, peer.text);
    assert.equal(absolute.index, 2);
  }
  f.rooms.stop();
  await until(() => !peers.length, "starting caret removed on departure");
});

test("presence publishes and clears selection, draws and removes a peer's cursor", async t => {
  const f = await fixture(t);
  f.note.cm.focus();
  f.report();
  await f.live();
  const other = await f.peerClient();
  let peers: Peer[] = [];
  const stop = other.presence.subscribe(f.record.id, p => peers = p);
  t.after(stop);
  f.note.cm.dispatch({ selection: { anchor: YAML.length + 2 } });
  const selection = () => (peers[0]?.state as { selection?: Peer["state"] } | undefined)?.selection;
  await until(() => !!selection(), "published body selection");
  const selected = selection()!;
  await other.presence.join(f.record.id, { selection: selected, name: "forged", color: "pink" });
  const caret = () => peerCaret(f.note.cm, "");
  await until(() => !!caret(), "visible remote caret");
  assert.equal(caret()!.textContent, "", "no name is vouched for by MemoryReplica");
  f.note.cm.dispatch({ selection: { anchor: 1 } });
  await until(() => selection() === null, "YAML selection cleared");
  f.note.cm.dispatch({selection:{anchor:YAML.length + 1}});
  await until(() => !!selection(),"selection published again");
  const follower = editor(t,f.file,f.note.text());
  f.leaves.push({view:follower.view,activeTime:2});
  follower.cm.focus();
  follower.cm.dispatch({selection:{anchor:YAML.length + 1}});
  await until(() => selection() === null,"leaving the bound pane clears its selection");
  assert.ok(caret());
  assert.equal(peerCaret(follower.cm, ""), undefined);
  await other.presence.leave(f.record.id);
  await until(() => !caret(), "departed peer removed");

  // MemoryReplica omits app/account metadata. Draw the real SDK selection
  // with the two possible vouches from a daemon.
  const peer = await f.join(other);
  const plain = new EditorView({ doc: BODY, extensions: [roomBinding(peer.text!)], parent: document.body });
  t.after(() => plain.destroy());
  const state = { selection: selected, name: "forged", color: "pink" };
  const participants = [
    { session: new Uint8Array([2,255]), account: "account", app: "Editor", state, lastSeen: 0 },
    { session: new Uint8Array([3,255]), account: "account", state, lastSeen: 0 },
  ];
  const cursors = roomCursors(participants);
  plain.dispatch({ effects: showRoomPeers.of(cursors) });
  const named = peerCaret(plain, "Editor");
  const unnamed = peerCaret(plain, "");
  assert.ok(named && unnamed);
  assert.equal(plain.posAtDOM(named), 2);
  assert.equal(plain.posAtDOM(unnamed), 2);
  peer.text!.insert(0, "add ");
  assert.equal(plain.posAtDOM(peerCaret(plain, "Editor")!), 6);
  const colors = cursors.map(cursor => cursor.color);
  assert.deepEqual(roomCursors(participants.map(p => ({ ...p, state: { ...p.state, color: "forged" } }))).map(c => c.color), colors);
  assert.ok(colors.every(color => color && color !== state.color));
  assert.notEqual(colors[0], colors[1]);
  plain.dispatch({ effects: showRoomPeers.of([]) });
  assert.equal(peerCaret(plain, "Editor"), undefined);
  assert.equal(peerCaret(plain, ""), undefined);
});

for (const reason of ["reading", "external rename", "external delete", "stop", "claim lost"]) {
  test(reason + " closes the room and resumes ordinary fence reporting", async t => {
    const f = await fixture(t);
    f.report(); await f.live();
    f.note.cm.dispatch({ changes: { from: f.note.cm.state.doc.length, insert: " last" } });
    if (reason === "reading") f.note.view.getMode = () => "preview";
    if (reason.startsWith("external")) f.leaves.length = 0; // Measured Obsidian behaviour.
    if (reason === "stop") void f.rooms.stop();
    else if (reason === "claim lost") f.rooms.reported([]);
    else f.rooms.viewsChanged();
    assert.equal(f.rooms.isLive(f.note.view), false, "mode/close is immediate");
    await until(() => f.calls("room_leave").length === 1, "room left");
    assert.equal(f.replica.allRecords[0].body, BODY + " last");
    const methods = f.wire.mock.calls.map(c => c.arguments[0]);
    assert.ok(methods.indexOf("submit") < methods.indexOf("room_leave") && methods.includes("submit"));
    f.note.save();
    assert.deepEqual(f.fence.report(), reason.startsWith("external") ? [] :
      [{ path: "note.md", buffer: hashText(f.note.text()), dirty: false }]);
  });
}

// Drive the controller's normal daemon connection and its reconnect handlers.
// Supply only the daemon discovery result and MemoryReplica's missing fence.
async function attach(t: TestContext, f: Awaited<ReturnType<typeof fixture>>, missing?: string, firstReport?: () => Promise<void>) {
  const reports: FenceEntry[][] = [];
  const report = t.mock.method(f.client, "reportFence", async (entries: FenceEntry[]) => { reports.push(entries); if (reports.length === 1) await firstReport?.(); });
  if (missing) {
    const hello = f.client.hello;
    t.mock.getter(f.client, "hello", () => ({ ...hello, features: hello.features.filter(m => m !== missing) }));
  }
  const controller = new SyncController({
    workspace: () => f.workspace, vaultPath: () => "/vault", vaultTopLevel: () => [], binaryOverride: () => "",
    appVersion: "test", openUrl() {},
  }, false, async () => ({
    ...await import("../src/sync/daemonSdk"),
    loadOrCreateClientKey: name => sdk.loadOrCreateClientKey(name, { storage: sdk.memoryKeyStorage() }),
    connect: async opts => { assert.ok(opts.features?.includes("room-file-v1")); return f.client; },
  }));
  t.mock.method(controller.cli, "status", async () => ({
    account: { signed_in: true, online: true },
    collections: [{ id: f.replica.collection, name: "Notes", root: "/vault/Folder", mode: "synced", state: "ready", log: "hosted", notices: [] }],
  }));
  controller.start();
  await until(() => reports.length === 1, "initial fence acknowledged");
  return { controller, reports, report };
}

for (const missing of markers) test("missing " + missing + " leaves the legacy fence and editor alone", async t => {
  const f = await fixture(t);
  const { controller, reports } = await attach(t, f, missing);
  try {
    await delay(30);
    f.note.cm.dispatch({ changes: { from: 0, insert: "ordinary" } });
    assert.equal(controller.isLiveNote(f.note.view), false);
    assert.equal(f.calls("get").length + f.calls("room_join").length + f.calls("presence_join").length, 0);
    assert.deepEqual(reports[0], [{ path: "note.md", dirty: false, buffer: hashText(YAML + BODY) }]);
  } finally { controller.stop(); }
});

test("rename reports immediately, reconnect reclaims and readmits the note, failed reports release it", async t => {
  const f = await fixture(t);
  const { controller, reports, report } = await attach(t, f);
  try {
    await until(() => controller.isLiveNote(f.note.view), "controller bound note");
    f.file.path = "Folder/moved.md";
    f.replica.renameElsewhere(f.record.id, "moved.md");
    controller.reportRename();
    assert.equal(reports.at(-1)?.[0].path, "moved.md");
    assert.equal(f.calls("room_join").length, 1);
    const previous = reports.length;
    let countOnOpen: number | undefined;
    const off = f.client.onLink(state => { if (state === "open") countOnOpen = reports.length; });
    f.replica.dropConnections();
    await until(() => countOnOpen !== undefined, "SDK reopened link");
    off();
    assert.ok(countOnOpen! > previous, "reconnect reported before a debounce or another editor event");
    await until(() => controller.isLiveNote(f.note.view), "fresh admission on the new connection");
    assert.equal(reports.at(-1)?.[0].path, "moved.md");
    const peer = await f.join(await f.peerClient());
    f.note.cm.dispatch({ changes: { from: YAML.length, insert: "back " } });
    await until(() => peer.text?.toString() === "back " + BODY, "fresh binding on new connection");
    f.note.save();
    const count = reports.length;
    controller.afterSave();
    // More editor-change events keep resetting the ordinary report debounce.
    for (let i = 0; i < 4; i++) { await delay(90); controller.reportFenceSoon(); }
    assert.ok(reports.length > count, "save reported during continued editor events");
    assert.deepEqual(reports.at(-1), [{ path: "moved.md", dirty: false, buffer: hashText(f.note.text()) }]);
    report.mock.mockImplementation(async () => { throw new Error("editor_path_claimed"); });
    controller.reportRename();
    await until(() => !controller.isLiveNote(f.note.view), "unacknowledged claim released");
    controller.reportRename();
    await delay(20);
    assert.equal(controller.isLiveNote(f.note.view), false);
  } finally { controller.stop(); }
});

test("a rename from another device keeps the note open in its pane and live (#360)", async t => {
  const f = await fixture(t);
  const { controller } = await attach(t, f);
  try {
    await until(() => controller.isLiveNote(f.note.view), "controller bound note");
    await until(() => controller.openNoteId(PATH) === f.record.id, "open note's ID known");
    const vault = new WatchedVault();
    vault.files.set(PATH, f.file);
    vault.panes.push(f.file);
    const moves = new ExternalMoves({
      adapter: vault.adapter, has: vault.has, isOpen: vault.isOpen,
      idAt: path => controller.openNoteId(path), where: id => controller.notePath(id),
    });
    assert.ok(moves.install());
    t.after(() => moves.uninstall());
    // The desktop app applies the other device's move on disk; Obsidian's
    // watcher reports the file added at its new path and removed at the old.
    f.replica.renameElsewhere(f.record.id, "Sub/moved.md");
    vault.watcher("file-created", "Folder/Sub/moved.md");
    vault.watcher("file-removed", PATH);
    await until(() => f.file.path === "Folder/Sub/moved.md", "the pane's file follows the move");
    assert.deepEqual(vault.panes, [f.file], "the pane stays open");
    assert.ok(!vault.events.includes(`delete ${PATH}`), "Obsidian never saw the note removed");
    controller.reportRename(f.file, PATH); // main.ts reports Obsidian's rename event.
    await until(() => controller.isLiveNote(f.note.view), "live again at the new path");
    const peer = await f.join(await f.peerClient());
    peer.text!.insert(0, "after ");
    await until(() => f.note.text() === YAML + "after " + BODY, "the other device's typing reaches the pane");
  } finally { controller.stop(); }
});

test("ineligible views never join", async t => {
  const f = await fixture(t);
  f.note.view.getMode = () => "preview";
  // Canvas cards and embeds aren't workspace Markdown leaves, even with a CM editor.
  const embedded = editor(t, f.file, f.note.text());
  f.report();
  await delay(30);
  f.rooms.viewsChanged();
  assert.equal(f.calls("room_join").length, 0);
});

for (const typed of [true, false]) test("SDK moves documents with " + (typed ? "typing while detached" : "unchanged buffer"), async t => {
  const f = await fixture(t);
  const rule = fileRule(t, f);
  f.report(); await f.live();
  // Partition just the old member's outgoing room stream. The SDK's peer
  // discovery timeout seeds the newcomer at the newer confirmed log position.
  let partition = true;
  f.wire.mock.mockImplementation(async (...args) => {
    if (partition && args[0] === "room_send") return null;
    return f.request(...args);
  });
  f.replica.editElsewhere(f.record.id, { frontmatter: { status: "later head" } });
  await delay(15);
  f.replica.stallConfirmations();
  f.note.cm.dispatch({ changes: { from: f.note.cm.state.doc.length, insert: " first" } });
  const peer = await f.join(await f.peerClient());
  await until(() => !f.rooms.isLive(f.note.view), "older document detached for moving");
  partition = false;
  if (typed) {
    f.note.cm.dispatch({ changes: { from: f.note.cm.state.doc.length, insert: " outside" } });
    f.rooms.viewsChanged();
    await until(() => f.calls("room_leave").length === 1, "first detached edit released membership");
    assert.equal(f.note.text(), YAML + BODY + " first outside");
  }
  f.replica.stallConfirmations(false);
  f.replica.confirmAll();
  await until(() => peer.text?.toString() === BODY + " first", "old document checkpoint reached replacement");
  if (typed) {
    assert.equal(f.rooms.isLive(f.note.view), false);
    f.note.save();
    f.report();
    await delay(25);
    assert.equal(f.calls("room_join").length, 1, "outside typing awaits capture");
    rule.file = f.note.text();
    rule.reported(f.fence.report());
    rule.advance(15_000);
    assert.equal(rule.result, "capture");
    f.report();
    await f.live();
    assert.equal(f.note.text(), YAML + BODY + " first outside");
  } else {
    await f.live();
    peer.text!.insert(0, "new ");
    await until(() => f.note.text() === YAML + "new " + BODY + " first", "replacement document bound");
    assert.equal(f.calls("room_join").length, 1);
  }
});

test("SDK ends a dirty room without sending the handed-back text as a record write", async t => {
  const f = await fixture(t);
  f.report(); await f.live();
  f.note.cm.dispatch({ changes: { from: f.note.cm.state.doc.length, insert: " buffered" } });
  f.replica.editElsewhere(f.record.id, { body: "a reset" }, { snapshot: true });
  await until(() => !f.rooms.isLive(f.note.view), "reset ended binding");
  assert.equal(f.note.text(), YAML + BODY + " buffered");
  await delay(40);
  assert.equal(f.calls("submit").length, 0);
});

test("markers withdrawn on reconnect detach, retain the fence, and skip new rooms", async t => {
  const f = await fixture(t);
  const { controller, reports } = await attach(t, f);
  try {
    await until(() => controller.isLiveNote(f.note.view), "bound on original connection");
    const hello = f.client.hello;
    t.mock.getter(f.client, "hello", () => ({ ...hello, features: ["fence", "room-v1"] }));
    f.replica.dropConnections();
    await until(() => reports.length >= 2 && !controller.isLiveNote(f.note.view), "new hello removed room file rule");
    const restored = reports.length;
    controller.reportRename();
    assert.equal(reports.length, restored, "lost markers restore the legacy event schedule");
    f.note.cm.dispatch({ changes: { from: 0, insert: "normal" } });
    f.note.save();
    controller.afterSave();
    await until(() => reports.at(-1)?.[0].buffer === hashText(f.note.text()), "clean report still active");
  } finally { controller.stop(); }
});

test("live status appears for the active bound view and clears in a different view", async t => {
  const f = await fixture(t);
  let active: unknown = f.note.view;
  const plugin = new MdbasePlugin({ workspace: { getActiveViewOfType: () => active } } as never, {} as never);
  t.mock.method(plugin.syncController, "isLiveNote", (view: unknown) => f.rooms.isLive(view));
  const bar = Object.assign(document.createElement("span"), {
    hide() { this.hidden = true; }, show() { this.hidden = false; }, setText(text: string) { this.textContent = text; },
  });
  let items = 0;
  plugin.addStatusBarItem = () => { items++; return bar; };
  Object.assign(plugin, { statusBarEl: { hide() {}, empty() {}, removeAttribute() {} } });
  plugin["updateStatusBar"]();
  assert.equal(items, 0);
  f.report(); await f.live();
  plugin["updateStatusBar"]();
  assert.equal(bar.textContent, "Live note");
  assert.equal(bar.hidden, false);
  active = null;
  plugin["updateStatusBar"]();
  assert.equal(bar.hidden, true);
  active = f.note.view;
  plugin["updateStatusBar"]();
  assert.equal(items, 1);
  assert.equal(bar.hidden, false);
});

test("an older successful report cannot grant admission after a newer report failed", async t => {
  const f = await fixture(t);
  f.note.view.dirty = true;
  const { controller, report } = await attach(t, f);
  try {
    f.note.view.dirty = false;
    let release!: () => void;
    report.mock.mockImplementationOnce(() => new Promise<void>(r => release = r));
    controller.reportRename();
    report.mock.mockImplementationOnce(async () => { throw new Error("editor_path_claimed"); });
    controller.reportRename();
    release();
    await delay(30);
    assert.equal(f.calls("room_join").length, 0);
    controller.reportRename();
    await until(() => controller.isLiveNote(f.note.view), "fresh report grants admission");
  } finally { controller.stop(); }
});

async function interruptLink(t: TestContext, f: Awaited<ReturnType<typeof fixture>>) {
  let release!: () => void;
  const gate = new Promise<void>(resolve => release = resolve);
  const open = f.connector.open.bind(f.connector);
  t.mock.method(f.connector, "open", async (...args: Parameters<typeof open>) => { await gate; return open(...args); });
  f.replica.dropConnections();
  await until(() => f.client.link === "reconnecting", "SDK disconnected");
  return release;
}

test("link drop detaches synchronously and a fresh admission carries new typing once", async t => {
  const f = await fixture(t);
  const rule = fileRule(t, f);
  const { controller, reports } = await attach(t, f);
  const wire = t.mock.method(sdk.Session.prototype, "request");
  const calls = (method: string) => wire.mock.calls.filter(c => c.arguments[0] === method);
  try {
    await until(() => controller.isLiveNote(f.note.view), "bound");
    let liveAtDrop: boolean | undefined;
    f.client.onLink(link => { if (link !== "open") liveAtDrop = controller.isLiveNote(f.note.view); });
    const reconnect = await interruptLink(t, f);
    assert.equal(liveAtDrop, false);
    const before = reports.length;
    f.note.cm.dispatch({ changes: { from: YAML.length, insert: "offline " } });
    f.note.save();
    reconnect();
    await until(() => reports.length > before, "new connection reported");
    await delay(60);
    for (const method of ["room_join", "room_send", "submit"]) assert.equal(calls(method).length, 0, method);
    const body = "offline " + BODY;
    assert.equal(f.note.text(), YAML + body);
    rule.file = f.note.text();
    rule.left();
    rule.reported(reports.at(-1)!);
    rule.advance(15_000);
    assert.equal(rule.result, "capture");
    controller.afterSave();
    await until(() => controller.isLiveNote(f.note.view), "fresh admission");
    assert.equal(calls("room_join").length, 1);
    const peer = await f.join(await f.peerClient());
    f.note.cm.dispatch({ changes: { from: YAML.length, insert: "back " } });
    await until(() => peer.text!.toString() === "back " + body, "one copy in the new room");
  } finally { controller.stop(); }
});

test("capture before a delayed claim refusal cannot enter a rejoined room", async t => {
  const f = await fixture(t);
  const rule = fileRule(t, f);
  const { controller, report } = await attach(t, f);
  const gate = latch(), attempted = latch();
  try {
    await until(() => controller.isLiveNote(f.note.view), "bound");
    const reconnect = await interruptLink(t, f);
    f.note.cm.dispatch({ changes: { from: f.note.cm.state.doc.length, insert: " offline" } });
    f.note.save();
    const saved = BODY + " offline";
    report.mock.mockImplementation(async () => { attempted.release(); await gate.wait; throw new Error("refused"); });
    const wire = t.mock.method(sdk.Session.prototype, "request");
    reconnect();
    await attempted.wait;
    await delay(30); // The SDK can restore subscriptions while the claim is unanswered.
    rule.file = f.note.text();
    rule.reported([]); rule.advance(15_000);
    await delay(50);
    gate.release();
    await delay(75);
    assert.equal(f.note.text(), YAML + saved);
    assert.equal(f.replica.allRecords[0].body, saved);
    assert.ok(!wire.mock.calls.some(c => ["room_join", "room_send", "submit"].includes(c.arguments[0])));
  } finally { gate.release(); controller.stop(); }
});

test("local write awaiting dispatch blocks a join before the replica marks the record pending", async t => {
  const f = await fixture(t);
  let release!: () => void;
  const gate = new Promise<void>(resolve => release = resolve);
  f.wire.mock.mockImplementation(async (...args) => {
    if (args[0] === "submit") await gate;
    return f.request(...args);
  });
  const write = f.client.update(f.record.id, { patch: { title: "different" } });
  try {
    await until(() => f.calls("submit").length === 1, "SDK write intent recorded");
    assert.equal((await f.client.get(f.record.id)).state.state, "confirmed");
    const before = f.calls("get").length;
    f.report();
    await until(() => f.calls("get").length > before, "join checked confirmed source");
    await delay(20);
    assert.equal(f.calls("room_join").length, 0);
  } finally { release(); }
  await (await write).confirmed;
  await until(() => !f.client.ledger.getSnapshot().pending.length, "device write confirmed");
  f.report(); await f.live();
});

test("a replica deletion before Obsidian closes the leaf never recreates the record", async t => {
  const f = await fixture(t);
  f.report(); await f.live();
  const peer = await f.join(await f.peerClient());
  f.note.cm.dispatch({ changes: { from: f.note.cm.state.doc.length, insert: " sent" } });
  await until(() => peer.text?.toString() === BODY + " sent", "typing was in the room before deletion");
  f.replica.deleteElsewhere(f.record.id);
  f.leaves.length = 0;
  f.rooms.viewsChanged();
  await until(() => !f.rooms.isLive(f.note.view), "deleted note detached");
  await delay(50);
  assert.equal(f.replica.allRecords.length, 0);
  assert.deepEqual(f.fence.report(), []);
});

test("plugin unload closes the editable source immediately", async t => {
  const f = await fixture(t, { confirmDelayMs: null });
  const peer = await f.join(await f.peerClient());
  const flush = t.mock.method(Object.getPrototypeOf(peer) as RoomHandle, "flush");
  const submit = t.mock.method(f.client, "submit");
  const { controller } = await attach(t, f);
  await until(() => controller.isLiveNote(f.note.view), "attached");
  f.note.cm.dispatch({ changes: { from: f.note.cm.state.doc.length, insert: " last" } });
  f.note.save();
  controller.stop();
  assert.equal(controller.isLiveNote(f.note.view), false);
  assert.equal(flush.mock.callCount(), 0);
  assert.equal(submit.mock.callCount(), 1, "one conditional close checkpoint attempted");
  const op = submit.mock.calls[0].arguments[0][0];
  assert.ok(op.kind === "update" && op.ifRevision);
  await until(() => f.client.link === "closed", "unload closed the client without waiting for a checkpoint");
  assert.equal(f.note.view.lastSavedData, YAML + BODY + " last");
});

function latch() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

for (const obstacle of ["hold", "unresolved", "pending"]) test("review record state changes during admission " + obstacle, async t => {
  const f = await fixture(t, {confirmDelayMs: null});
  const other = await f.peerClient();
  const peer = await f.join(other);
  peer.text!.insert(0, "peer ");
  const gate = latch(), arrived = latch();
  f.wire.mock.mockImplementation(async (...args) => {
    const response = await f.request(...args);
    if (args[0] === "get") { arrived.release(); await gate.wait; }
    return response;
  });
  f.report();
  await arrived.wait;
  if (obstacle === "hold") f.replica.hold(f.record.id);
  else if (obstacle === "unresolved") f.replica.conflict(f.record.id, {field: "title", kept:"local", lost:"other"});
  else await other.update(f.record.id, {patch: {title: "pending"}});
  gate.release(); await delay(75);
  const state = (await f.client.get(f.record.id)).state;
  assert.ok(obstacle === "hold" ? state.hold : obstacle === "unresolved" ? state.unresolved : state.state === "pending");
  assert.deepEqual([f.rooms.isLive(f.note.view),f.note.text()], [false,YAML + BODY], "ineligible record was admitted on stale read");
});

// Split replays retain the original ranges and the 'set' user event. Use
// absolute range specs so panes may have different lengths while one lags.
for (const reason of ["withdrawn marker", "refused claim"]) test("review ordinary file capture during SDK rejoin with " + reason, async t => {
  const f = await fixture(t);
  const rule = fileRule(t, f);
  const { controller, report } = await attach(t, f);
  try {
    await until(() => controller.isLiveNote(f.note.view), "bound");
    const reconnect = await interruptLink(t, f);
    f.note.cm.dispatch({ changes: { from: f.note.cm.state.doc.length, insert: " offline" } });
    f.note.save();
    rule.file = f.note.text();
    const saved = f.note.text().slice(YAML.length);
    if (reason === "withdrawn marker") (f.replica as unknown as { opts: MemoryReplicaOptions }).opts.features = ["fence","room-v1"];
    else report.mock.mockImplementation(async () => { throw new Error("no claim on new session"); });
    // Observe the real new session. Model an ordinary ingest of the bytes
    // Obsidian saved while disconnected after the replica accepted the join.
    const request = sdk.Session.prototype.request;
    let captured = false;
    t.mock.method(sdk.Session.prototype, "request", async function(this: sdk.Session, ...args: Parameters<typeof request>) {
      const result = await request.apply(this, args);
      if (!captured && args[0] === "room_join") {
        captured = true;
        rule.reported([]); rule.advance(15_000);
      }
      return result;
    });
    reconnect();
    await until(() => !controller.isLiveNote(f.note.view) && f.client.link === "open", "ordinary editing");
    // If a safe implementation never rejoins, the ordinary file path still runs.
    await delay(600);
    if (!captured) { rule.reported([]); rule.advance(15_000); }
    assert.equal(f.replica.allRecords[0].body, saved, "a captured file and the room must not each add the offline suffix");
    assert.equal(f.note.text(), YAML + saved);
  } finally { controller.stop(); }
});

// Known UI 0.7.7 behaviour, mdbase-dev/mdbase-connect#2501. Both disjoint edits become a single replacement.
for (const verify of ["selection", "undo"]) test("review preexisting " + verify + " between disjoint peer edits at admission", async t => {
  const f = await fixture(t);
  const insert = YAML.length + 2;
  f.note.cm.dispatch({ changes: { from: insert, insert: "brave " }, userEvent: "input.type" });
  f.note.save();
  f.note.cm.dispatch({ selection: {anchor: insert, head: insert + 5} });
  const edited = f.note.text().slice(YAML.length);
  f.replica.editElsewhere(f.record.id, {body:edited});
  const peer = await f.join(await f.peerClient());
  peer.text!.insert(0,"["); peer.text!.insert(peer.text!.length,"]");
  f.report(); await f.live();
  assert.equal(f.note.text(), YAML + "[" + edited + "]");
  if (verify === "selection") {
    const { from,to } = f.note.cm.state.selection.main;
    assert.equal(f.note.cm.state.sliceDoc(from,to), "", "selection collapsed");
  } else {
    undo(f.note.cm);
    await delay(100);
    assert.equal(peer.text!.toString(), "[" + edited + "]", "the enclosing replacement removed local undo");
  }
});


for (const before of [true, false]) {
  for (const framing of ["bare", "BOM and CRLF", "EOF delimiter"]) {
    test(`unrepresentable body in ${framing}, before bind ${before}, returns through the fence`, async t => {
      const eof = framing === "EOF delimiter";
      const bom = framing === "BOM and CRLF" ? "\uFEFF" : "";
      const head = eof ? YAML.trimEnd() : bom;
      const f = await fixture(t, {}, eof ? "" : BODY, head);
      const peer = await f.join(await f.peerClient());
      if (!before) { f.report(); await f.live(); }
      const original = f.note.text();
      const insert = eof ? BODY : framing === "bare" ? YAML : YAML.replace(/\n/g, "\r\n");
      peer.text!.insert(0, insert);
      if (before) f.report();
      await until(() => f.calls("room_leave").length === 1, "unrepresentable text released the rule");
      assert.equal(f.rooms.isLive(f.note.view), false);
      assert.equal(f.note.text(), original);
      await peer.flush();
      const body = peer.text!.toString();
      const framed = eof ? head + "\n" + body : bom + "---\n---\n" + body;
      assert.deepEqual(f.fence.apply({ path: "note.md", base: hashText(original), expected: hashText(framed),
        edits: [[0, original.length, framed]] }), { outcome: "applied" });
      // CM uses LF internally. Obsidian retains the original line endings on a serialized read.
      if (framing === "BOM and CRLF") f.note.view.getViewData = () => framed;
      f.note.view.lastSavedData = framed;
      f.report(); await f.live();
      f.note.cm.dispatch({ changes: { from: f.note.cm.state.doc.length, insert: "!" } });
      await until(() => peer.text!.toString() === body + "!", "readmitted typing reached the peer");
    });
  }
}

for (const order of ["checkpoint first", "capture first"]) test("orderly view close with " + order, async t => {
  const f = await fixture(t);
  const checkpoint = latch();
  const left = latch();
  const confirmed = BODY + " once";
  const rule = fileRule(t, f);
  const reports: FenceEntry[][] = [];
  const report = async (entries: FenceEntry[]) => {
    reports.push(entries);
    rule.reported(entries);
    if (!entries.length) left.release();
  };
  const connection = await attach(t, f);
  const { controller } = connection;
  connection.report.mock.mockImplementation(report);
  try {
    await until(() => controller.isLiveNote(f.note.view), "bound");
    const original = f.request;
    f.wire.mock.mockImplementation(async (...args) => {
      if (args[0] === "submit") await checkpoint.wait;
      return original(...args);
    });
    f.note.cm.dispatch({ changes: { from: f.note.cm.state.doc.length, insert: " once" } });
    f.note.save();
    rule.file = f.note.text();
    f.leaves.length = 0;
    controller.roomViewsChanged();
    controller.reportFenceSoon();
    await until(() => f.calls("submit").length > 0, "checkpoint attempted");
    await until(() => reports.length > 0, "debounced report ran");
    assert.deepEqual(reports[0], [], "closed path released before checkpoint delivery");
    assert.equal(rule.result, undefined);
    if (order === "capture first") { rule.advance(15_000); assert.equal(rule.result, "capture"); }
    checkpoint.release();
    await left.wait;
    await until(() => f.calls("room_leave").length === 1, "closed");
    await delay(60);
    rule.confirmed(f.replica.allRecords[0].body);
    assert.equal(rule.result, order === "checkpoint first" ? "equal" : "capture");
    assert.equal(f.replica.allRecords[0].body, confirmed);
    assert.equal(f.calls("submit").length, 1, "a closed handle never retries");
  } finally { checkpoint.release(); controller.stop(); }
});

for (const historyAllowed of [true, false]) test("follower undo with replay history " + historyAllowed, async t => {
  const f = await fixture(t);
  const b = editor(t, f.file, f.note.text());
  f.leaves.push({ view: b.view, activeTime: 0 });
  const peer = await f.join(await f.peerClient());
  f.report(); await f.live();
  peer.text!.insert(0, "PEER ");
  await until(() => f.note.text() === YAML + "PEER " + BODY, "primary edit");
  await delay(10);
  b.cm.dispatch({ changes: { from: YAML.length, insert: "PEER " }, annotations: [
    Transaction.userEvent.of("set"), ...(historyAllowed ? [] : [Transaction.addToHistory.of(false)]),
  ] });
  b.cm.focus(); f.rooms.viewsChanged();
  assert.ok(f.rooms.isLive(f.note.view));
  b.cm.dispatch({effects:StateEffect.appendConfig.of(EditorView.updateListener.of(u => {
    if (u.docChanged) queueMicrotask(() => f.note.cm.dispatch({changes:u.changes,userEvent:"set"}));
  }))});
  assert.equal(undo(b.cm), historyAllowed);
  await delay(60);
  assert.equal(peer.text!.toString(), historyAllowed ? BODY : "PEER " + BODY);
});

test("typing through the second admission read abandons the join", async t => {
  const f = await fixture(t);
  const read = latch();
  let reads = 0;
  f.wire.mock.mockImplementation(async (...args) => {
    const result = await f.request(...args);
    if (args[0] === "get" && ++reads === 2) await read.wait;
    return result;
  });
  try {
    f.report();
    await until(() => reads === 2, "record state re-read");
    f.note.cm.dispatch({ changes: { from: YAML.length, insert: "mine" } });
  } finally { read.release(); }
  await until(() => f.calls("room_leave").length === 1, "join abandoned");
  assert.equal(f.note.text(), YAML + "mine" + BODY);
  assert.ok(!f.rooms.isLive(f.note.view));
});

for (const order of ["capture before close", "capture after checkpoint"]) test("SDK conditional close: " + order, async t => {
  const f = await fixture(t);
  const rule = fileRule(t, f);
  const peer = await f.join(f.client);
  const submit = t.mock.method(f.client, "submit");
  peer.text!.insert(peer.text!.length, " once");
  const body = BODY + " once";
  rule.file = YAML + body;
  if (order === "capture before close") { rule.reported([]); rule.advance(15_000); }
  peer.close();
  await until(() => f.calls("room_leave").length === 1, "SDK left");
  if (order === "capture after checkpoint") {
    assert.equal(f.replica.allRecords[0].body, body, "close checkpoint confirmed before file comparison");
    // A file comparison that sees the saved text already confirmed emits no edit.
    rule.reported([]); rule.advance(15_000);
    assert.equal(rule.result, "equal");
  }
  await delay(100);
  assert.equal(f.calls("submit").length, 1, "single conditional attempt");
  const confirmed = Promise.resolve(submit.mock.calls[0].result).then(write => write!.confirmed);
  if (order === "capture before close") await assert.rejects(confirmed);
  else await confirmed;
  assert.equal(f.replica.allRecords[0].body, body);
});

for (const when of ["before", "after"]) test("SDK close offline, capture " + when + " close, sends no queued checkpoint", async t => {
  const f = await fixture(t);
  const rule = fileRule(t, f);
  const room = await f.join(f.client);
  const reconnect = await interruptLink(t, f);
  room.text!.insert(0, "offline ");
  const body = "offline " + BODY;
  rule.file = YAML + body;
  const wire = t.mock.method(sdk.Session.prototype, "request");
  if (when === "before") { rule.reported([]); rule.advance(15_000); }
  room.close();
  if (when === "after") { rule.reported([]); rule.advance(15_000); }
  reconnect();
  await until(() => f.client.link === "open", "restored");
  await delay(50);
  assert.ok(!wire.mock.calls.some(c => ["room_join", "room_send", "submit"].includes(c.arguments[0])));
  assert.equal(f.replica.allRecords[0].body, body);
});

test("Reading after leave reports and answers from its real view", async t => {
  const f = await fixture(t, { confirmDelayMs: null });
  f.report(); await f.live();
  f.note.cm.dispatch({ changes: { from: YAML.length, insert: "last " } });
  f.note.view.getMode = () => "preview";
  f.rooms.viewsChanged();
  const hash = hashText(f.note.text());
  try {
    await until(() => f.calls("submit").length === 1, "checkpoint pending");
    assert.deepEqual(f.fence.report(), [{ path: "note.md", dirty: true, buffer: hash }]);
    assert.deepEqual(f.fence.apply({ path: "note.md", base: hash, expected: hash, edits: [] }), { outcome: "applied" });
    f.report();
    await until(() => f.calls("room_leave").length === 1, "one close before confirmation");
  } finally { f.replica.confirmAll(); }
  await until(() => f.calls("room_leave").length === 1, "left after confirmation");
  assert.equal(f.fence.report()[0].dirty, true, "ordinary save state visible again");
});

test("disabled published binding leaves even when the leaf still exists", async t => {
  const f = await fixture(t);
  f.report(); await f.live();
  // A host reconfiguration removes the actual view plugin. Its old room handle still exists.
  f.note.cm.setState(EditorState.create({ doc: f.note.text() }));
  assert.equal(f.rooms.isLive(f.note.view), false);
  f.rooms.viewsChanged();
  await until(() => f.calls("room_leave").length === 1, "no writable detached member");
});

test("dropping the link during admission cancels outstanding work", async t => {
  const f = await fixture(t, { confirmDelayMs: null });
  const gate = latch();
  let heldJoin = false;
  f.wire.mock.mockImplementation(async (...args) => {
    const result = await f.request(...args);
    if (args[0] === "room_join") { heldJoin = true; await gate.wait; }
    return result;
  });
  const { controller, report } = await attach(t, f);
  try {
    await until(() => heldJoin, "join in flight");
    const reconnect = await interruptLink(t, f);
    assert.equal(controller.isLiveNote(f.note.view), false);
    gate.release();
    // The unanswered report on the new connection grants no admission.
    const ack = latch();
    report.mock.mockImplementation(async () => ack.wait);
    const wire = t.mock.method(sdk.Session.prototype, "request");
    reconnect();
    await until(() => f.client.link === "open", "new session");
    await delay(130);
    assert.ok(!wire.mock.calls.some(c => ["room_join", "room_send", "submit"].includes(c.arguments[0])));
    controller.stop();
    ack.release();
  } finally { gate.release(); controller.stop(); }
});

test("a surviving peer can checkpoint typing already captured from a disconnected editor", async t => {
  const f = await fixture(t);
  const rule = fileRule(t, f);
  const { controller } = await attach(t, f);
  const peerClient = await f.peerClient();
  const peer = await f.join(peerClient);
  const session = await transport(peerClient);
  const send = session.request.bind(session);
  const reconnect = latch(), checkpoint = latch(), submitted = latch();
  const connect = f.connector.open.bind(f.connector);
  t.mock.method(f.connector, "open", async (...args: Parameters<typeof connect>) => { await reconnect.wait; return connect(...args); });
  t.mock.method(session, "request", async (...args: Parameters<typeof send>) => {
    if (args[0] === "submit") { submitted.release(); await checkpoint.wait; }
    return send(...args);
  });
  try {
    await until(() => controller.isLiveNote(f.note.view), "bound");
    f.note.cm.dispatch({ changes: { from: f.note.cm.state.doc.length, insert: "!" } });
    f.note.save();
    await until(() => peer.text!.toString() === BODY + "!", "peer holds unsaved edit");
    f.session.close(); // Only Obsidian loses its link.
    await until(() => f.client.link === "reconnecting", "editor disconnected");
    const flushed = peer.flush();
    await submitted.wait;
    // Model a peer checkpoint delayed past the daemon deadline.
    assert.equal(f.replica.allRecords[0].body, BODY);
    rule.file = f.note.text();
    rule.reported([]); rule.advance(15_000);
    assert.equal(rule.result, "capture");
    await until(() => peer.text!.toString() === BODY + "!!", "surviving dirty peer integrated file capture");
    checkpoint.release();
    await flushed;
    assert.equal(f.note.text(), YAML + BODY + "!");
    assert.equal(f.replica.allRecords[0].body, BODY + "!!");
  } finally { checkpoint.release(); controller.stop(); reconnect.release(); }
});

test("a refused claim on the open link closes immediately without flushing", async t => {
  const f = await fixture(t);
  const peer = await f.join(await f.peerClient());
  const flush = t.mock.method(Object.getPrototypeOf(peer) as RoomHandle, "flush");
  const { controller, report } = await attach(t, f);
  try {
    await until(() => controller.isLiveNote(f.note.view), "bound");
    f.note.cm.dispatch({ changes: { from: YAML.length, insert: "once " } });
    report.mock.mockImplementation(async () => { throw new Error("path held elsewhere"); });
    controller.reportRename();
    await until(() => f.calls("room_leave").length === 1, "failed claim closed");
    assert.equal(flush.mock.callCount(), 0);
  } finally { controller.stop(); }
});

for (const change of ["confirmed body", "record path"]) test("admission rechecks the " + change + " at bind", async t => {
  const f = await fixture(t);
  const gate = latch(), joined = latch();
  f.wire.mock.mockImplementation(async (...args) => {
    const result = await f.request(...args);
    if (args[0] === "room_join") { joined.release(); await gate.wait; }
    return result;
  });
  f.report();
  await joined.wait;
  if (change === "confirmed body") f.replica.editElsewhere(f.record.id, { body: "new body" });
  else f.replica.renameElsewhere(f.record.id, "elsewhere.md");
  gate.release();
  await until(() => f.calls("room_leave").length === 1, "record no longer matches this clean file");
  assert.equal(f.note.text(), YAML + BODY);
  assert.ok(!f.rooms.isLive(f.note.view));
});

test("terminal link closure drops the binding synchronously", async t => {
  const f = await fixture(t);
  const { controller } = await attach(t, f);
  try {
    await until(() => controller.isLiveNote(f.note.view), "bound");
    f.client.close();
    assert.equal(f.client.link, "closed");
    assert.equal(controller.isLiveNote(f.note.view), false);
  } finally { controller.stop(); }
});

test("room framing matches the parsed boundary and a large ordinary body needs only its prefix", t => {
  const ydoc = new Doc();
  t.after(() => ydoc.destroy());
  const text = ydoc.getText("body");
  for (const body of ["", "x", "---", "---\r\n", "---\n---", "---\r---\r", "\uFEFFtext", "\uFEFF---\n---\n", "\n---\n"]) {
    text.delete(0, text.length);
    // Separate transactions also exercise opening delimiters across visible Yjs runs.
    for (const ch of [...body].reverse()) text.insert(0, ch);
    for (const source of [BODY, "\uFEFF", YAML, "\uFEFF" + YAML, YAML.trimEnd(), "---\nunclosed"]) {
      const doc = Text.of(source.split("\n")), from = bodyFrom(doc);
      const candidate = doc.slice(0, from).append(Text.of(body.replace(/\r\n?/g, "\n").split("\n")));
      assert.equal(roomTextFits(doc, from, text), bodyFrom(candidate) === from, JSON.stringify([source, body]));
    }
  }
  text.delete(0, text.length);
  text.insert(0, "x".repeat(1024 * 1024));
  const fullRead = t.mock.method(text, "toJSON");
  assert.ok(roomTextFits(Text.empty, 0, text));
  assert.equal(fullRead.mock.callCount(), 0, "bounded prefix check did not materialize the room text");
});

for (const stage of ["first read","room join","final read"]) {
  test("second review old reply delivered after reconnect: " + stage, async t => {
    const f = await fixture(t);
    await f.join(await f.peerClient()); // a delayed room_join response must discover the other writer
    const arrived = latch(), release = latch(), ack = latch();
    let reads = 0;
    f.wire.mock.mockImplementation(async (...args) => {
      const result = await f.request(...args);
      if ((args[0] === "get" && ++reads === (stage === "first read" ? 1 : stage === "final read" ? 2 : -1))
        || (stage === "room join" && args[0] === "room_join")) { arrived.release(); await release.wait; }
      return result;
    });
    const {controller,report} = await attach(t,f);
    try {
      await arrived.wait;
      const resume = await interruptLink(t,f);
      report.mock.mockImplementation(async () => ack.wait);
      f.note.cm.dispatch({changes:{from:f.note.cm.state.doc.length,insert:" offline"}});
      f.note.save();
      const wire = t.mock.method(sdk.Session.prototype,"request");
      resume(); await until(() => f.client.link === "open","reopened without a report ack");
      const newSession = await transport(f.client);
      release.release(); await delay(75);
      const traffic = wire.mock.calls.filter(c => c.this === newSession &&
        ["room_join","room_send","submit"].includes(c.arguments[0])).map(c => c.arguments[0]);
      // SDK 0.7.13 starts discovery before handing back a delayed join, mdbase-dev/mdbase-connect#2502.
      assert.deepEqual(traffic, stage === "room join" ? ["room_send"] : []);
      assert.deepEqual([controller.isLiveNote(f.note.view),f.note.text()],[false,YAML + BODY + " offline"]);
    } finally { release.release(); ack.release(); controller.stop(); }
  });
}

test("second review a missing claim while the newest report is awaiting its answer", async t => {
  const f = await fixture(t);
  const {controller,report} = await attach(t,f);
  const rule = fileRule(t,f);
  const denied = latch(), next = latch(), accepted = latch();
  try {
    await until(() => controller.isLiveNote(f.note.view),"bound");
    report.mock.mockImplementationOnce(async () => { await denied.wait; throw new Error("path no longer claimed"); });
    controller.reportRename();
    report.mock.mockImplementation(async () => { accepted.release(); await next.wait; });
    controller.reportRename();
    await accepted.wait; denied.release(); await delay(30);
    f.note.cm.dispatch({changes:{from:f.note.cm.state.doc.length,insert:" X"}});
    f.note.save();
    // This session lost its file claim. Its save is an ordinary edit at the replica.
    rule.file = f.note.text();
    rule.reported([]); rule.advance(15_000);
    await delay(40);
    assert.deepEqual({bound:controller.isLiveNote(f.note.view), buffer:f.note.text()},
      {bound:false,buffer:YAML+BODY+" X"});
    next.release(); controller.afterSave();
    await until(() => controller.isLiveNote(f.note.view),"readmission after a successful report");
  } finally { next.release(); denied.release(); controller.stop(); }
});

test("second review renamed note saves before the destination claim is acquired", async t => {
  const f = await fixture(t);
  const {controller,report} = await attach(t,f);
  const rule = fileRule(t,f);
  let held = "note.md";
  const wait = latch();
  try {
    await until(() => controller.isLiveNote(f.note.view),"initial binding");
    report.mock.mockImplementation(async entries => { await wait.wait; held = entries[0]?.path ?? ""; });
    f.file.path = "Folder/new.md";
    f.replica.renameElsewhere(f.record.id,"new.md");
    controller.reportRename();
    assert.equal(controller.isLiveNote(f.note.view), false, "rename revoked the old claim synchronously");
    assert.notEqual(held,"new.md");
    f.note.cm.dispatch({changes:{from:f.note.cm.state.doc.length,insert:" once"}});
    f.note.save();
    // The replica knows the record at new.md; the accepted report holds only note.md.
    rule.file = f.note.text();
    rule.reported([]); rule.advance(15_000);
    await delay(30);
    // Allow the SDK's actual idle checkpoint to settle.
    await delay(2350);
    assert.deepEqual({buffer:f.note.text(),record:f.replica.allRecords[0].body},
      {buffer:YAML+BODY+" once",record:BODY+" once"});
    wait.release(); controller.afterSave();
    await until(() => controller.isLiveNote(f.note.view),"new path admitted from scratch");
    assert.equal(f.calls("room_join").length,2);
  } finally { wait.release(); controller.stop(); }
});


for (const reuse of ["reset state", "dispatch replacement", "replace editor"]) {
  test("leaf reuse immediately releases the outgoing room: " + reuse, async t => {
    const f = await fixture(t, { confirmDelayMs: null });
    f.report(); await f.live();
    const peer = await f.join(await f.peerClient());
    const flush = t.mock.method(Object.getPrototypeOf(peer) as RoomHandle, "flush");
    f.note.cm.dispatch({changes: {from: YAML.length, insert: "last "}});
    f.note.save();
    await until(() => peer.text!.toString() === "last " + BODY, "peer received outgoing edit");
    if (reuse === "replace editor") Object.assign(f.note.view, editor(t, {path:"Folder/b.md"}, "second").view);
    else {
      f.note.view.file = {path:"Folder/b.md"};
      if (reuse === "reset state") f.note.cm.setState(EditorState.create({doc:"second"}));
      else f.note.cm.dispatch({changes:{from:0, to:f.note.cm.state.doc.length, insert:"second"}, userEvent:"set", filter:false});
    }
    f.rooms.viewsChanged();
    try {
      assert.equal(flush.mock.callCount(), 0);
      assert.ok(!f.fence.report().some(e => e.path === "note.md"));
      await delay(60);
      assert.equal(peer.text!.toString(), "last " + BODY, "replacement bytes stayed in the next note");
    } finally { f.replica.confirmAll(); }
  });
}

for (const event of ["hold", "conflict", "body", "move"]) test("record event just after admission: " + event, async t => {
  const f = await fixture(t);
  const {controller} = await attach(t,f);
  try {
    await until(() => controller.isLiveNote(f.note.view),"live before event");
    if (event === "hold") f.replica.hold(f.record.id);
    if (event === "conflict") f.replica.conflict(f.record.id,{field:"title",kept:"here",lost:"there"});
    if (event === "body") f.replica.editElsewhere(f.record.id,{body:"different"});
    if (event === "move") {
      f.replica.renameElsewhere(f.record.id,"new.md");
      f.file.path = "Folder/new.md";
      controller.reportRename();
      assert.equal(controller.isLiveNote(f.note.view),false);
      await until(() => f.calls("room_leave").length === 1, "old membership ended");
      await until(() => controller.isLiveNote(f.note.view), "destination admitted");
    } else {
      await delay(70);
      assert.ok(controller.isLiveNote(f.note.view));
      assert.equal(f.note.text(), YAML + (event === "body" ? "different" : BODY));
    }
  } finally { controller.stop(); }
});

test("second review a peer edits after the final saved buffer and before the final checkpoint", async t => {
  const f = await fixture(t);
  f.replica.stallConfirmations();
  const peerClient = await f.peerClient();
  const peer = await f.join(peerClient);
  const { controller, report } = await attach(t,f);
  const rule = fileRule(t,f,await transport(peerClient));
  let released = false;
  try {
    await until(() => controller.isLiveNote(f.note.view),"bound");
    f.note.cm.dispatch({changes:{from:f.note.cm.state.doc.length,insert:" A"}});
    await until(() => peer.text!.toString() === BODY + " A","A reached peer");
    f.note.save();
    rule.file = f.note.text();
    report.mock.mockImplementation(async entries => {
      rule.reported(entries);
      released ||= !entries.some(e => e.path === "note.md");
    });
    f.leaves.length = 0;
    controller.roomViewsChanged();
    controller.reportFenceSoon();
    await until(() => f.client.ledger.getSnapshot().pending.length > 0,"pending checkpoint A");
    peer.text!.insert(peer.text!.length," B");
    // Keep the surviving writer caught up; there is no outage or delayed peer checkpoint.
    const flushed = peer.flush();
    f.replica.stallConfirmations(false);
    f.replica.confirmAll();
    await flushed;
    await until(() => f.replica.allRecords[0].body === BODY + " A B","peer edit confirmed before hand-back");
    await until(() => released,"path withdrawn",5000);
    await delay(50);
    assert.equal(rule.result, "write");
    assert.equal(rule.file, YAML + BODY + " A B");
    assert.equal(f.replica.allRecords[0].body, BODY + " A B");
  } finally { f.replica.stallConfirmations(false); f.replica.confirmAll(); controller.stop(); }
});


test("a plain save after the room closes is captured after the wait with the path still reported", async t => {
  const f = await fixture(t);
  f.replica.stallConfirmations();
  const {controller,report} = await attach(t,f);
  const entries: string[][] = [];
  const rule = fileRule(t,f);
  report.mock.mockImplementation(async report => {
    entries.push(report.map(e => e.path));
    rule.reported(report);
  });
  try {
    await until(() => controller.isLiveNote(f.note.view),"initial binding");
    f.note.cm.dispatch({changes:{from:f.note.cm.state.doc.length,insert:" A"}});
    f.note.save();
    f.note.view.getMode = () => "preview";
    controller.roomViewsChanged();
    await until(() => f.client.ledger.getSnapshot().pending.length > 0,"outgoing checkpoint being confirmed");
    f.note.view.getMode = () => "source";
    controller.roomViewsChanged();
    f.note.cm.dispatch({changes:{from:f.note.cm.state.doc.length,insert:" B"}});
    f.note.save(); rule.file = f.note.text();
    controller.afterSave(); await until(() => entries.length > 0,"reported new save");
    f.replica.stallConfirmations(false); f.replica.confirmAll();
    await until(() => f.calls("room_leave").length > 0,"checkpoint finished and room closed");
    rule.advance(15_000);
    await until(() => rule.result === "capture","clean report after room departure");
    await delay(340);
    assert.ok(entries.every(e => e.includes("note.md")), "claim stayed held across the leave");
    assert.equal(f.replica.allRecords[0].body,BODY + " A B");
  } finally { f.replica.stallConfirmations(false); f.replica.confirmAll(); controller.stop(); }
});


test("file rule compares once after a release or a clean report matching the saved file", () => {
  for (const [file, record, prior, expected] of [
    ["new", "new", "", "equal"], ["past", "other", "past", "write"], ["base x", "base xb", "", "write"], ["base x", "base bx", "", "hold"],
    ["replacement", "base", "", "capture"], ["bas", "base", "", "capture"], ["base abc", "base ac", "", "hold"], ["mine", "theirs", "other", "hold"],
  ]) {
    let captures = 0, holds = 0;
    const rule = new RoomFileRule("note.md", YAML + file, "base", () => record, () => { captures++; }, () => { holds++; });
    if (prior) rule.confirmed(prior);
    if (record !== "base") rule.confirmed(record);
    const clean = {path:"note.md", buffer:hashText(rule.file), dirty:false};
    rule.reported([clean]);
    rule.left();
    rule.reported([{...clean, dirty:true}]); rule.reported([{...clean, buffer:hashText("old")}]);
    assert.equal(rule.result, undefined);
    rule.reported([clean]); rule.reported([]); rule.advance(15_000);
    assert.equal(rule.result,expected);
    assert.equal(captures,Number(expected === "capture")); assert.equal(holds,Number(expected === "hold"));
    assert.equal(rule.file, YAML + (expected === "write" ? record : file));
  }
});

test("an unavailable outgoing snapshot closes without flushing", async t => {
  const f = await fixture(t);
  const peer = await f.join(await f.peerClient());
  const flush = t.mock.method(Object.getPrototypeOf(peer) as RoomHandle,"flush");
  f.report(); await f.live();
  f.note.view.getViewData = () => { throw new Error("outgoing document unavailable"); };
  f.note.cm.dispatch({changes: {from:YAML.length,insert:"typed "}});
  f.leaves.length = 0; f.rooms.viewsChanged();
  await until(() => f.calls("room_leave").length === 1,"closed");
  assert.equal(flush.mock.callCount(),0);
  assert.equal(f.fence.report().length,0);
});

test("the file comparison starts from the last agreement while the rule held", () => {
  let record = "old";
  const rule = new RoomFileRule("note.md", YAML + record, record, () => record,
    body => { record = body; }, () => assert.fail("later file-only edit should be captured"));
  record = "new";
  rule.confirmed(record);
  rule.file = YAML + record;
  rule.file = YAML + "replacement";
  rule.reported([]); rule.advance(15_000);
  assert.deepEqual([rule.result,record],["capture","replacement"]);
});

test("the real editor answers immediately after the path is reopened", async t => {
  const f = await fixture(t, {confirmDelayMs:null});
  f.report(); await f.live();
  f.note.cm.dispatch({changes:{from:YAML.length,insert:"A"}});
  const old = f.note.text();
  f.leaves.length = 0; f.rooms.viewsChanged();
  try {
    await until(() => f.calls("submit").length === 1, "retention began");
    const b = editor(t, {path:PATH}, old + "B");
    f.leaves.push({view:b.view,activeTime:2});
    assert.deepEqual(f.fence.report(), [{path:"note.md", dirty:false, buffer:hashText(b.text())}]);
    assert.deepEqual(f.fence.apply({path:"note.md", base:hashText(old), expected:hashText("R"+old), edits:[[0,0,"R"]]}),
      {outcome:"buffer_changed", buffer:b.text()});
    f.rooms.viewsChanged();
    await until(() => f.calls("room_leave").length === 1,"pending flush ended before confirmation",350);
  } finally { f.replica.confirmAll(); }
});

test("a whole-document set stays live for the same editor and file", async t => {
  const f = await fixture(t);
  const peer = await f.join(await f.peerClient());
  f.report(); await f.live();
  f.note.cm.dispatch({changes:{from:0,to:f.note.cm.state.doc.length,insert:YAML+"replayed"},userEvent:"set",filter:false});
  await until(() => peer.text!.toString() === "replayed","same-note full replay reached the room");
  assert.ok(f.rooms.isLive(f.note.view));
});

test("a replaced editor cannot send its next document through the old binding", async t => {
  const f = await fixture(t);
  const peer = await f.join(await f.peerClient());
  f.report(); await f.live();
  f.note.view.editor = editor(t,f.file,f.note.text()).view.editor;
  f.note.cm.dispatch({changes:{from:0,to:f.note.cm.state.doc.length,insert:"other body"},userEvent:"set",filter:false});
  await until(() => f.calls("room_leave").length === 1,"old editor abandoned");
  assert.equal(peer.text!.toString(),BODY);
});

test("a current report cannot keep or flush a room after a required marker disappears", async t => {
  const f = await fixture(t, {confirmDelayMs:null});
  const peer = await f.join(await f.peerClient());
  const flush = t.mock.method(Object.getPrototypeOf(peer) as RoomHandle,"flush");
  f.report(); await f.live();
  const hello = f.client.hello;
  t.mock.getter(f.client,"hello",() => ({...hello,features: hello.features.filter(x => x !== "room-file-v1")}));
  f.leaves.length = 0; f.rooms.viewsChanged();
  await until(() => f.calls("room_leave").length === 1,"closed without file rule");
  assert.equal(flush.mock.callCount(),0);
});

test("rename invalidates the file even when the previous report also named its destination", async t => {
  const f = await fixture(t);
  const destination = editor(t, { path: "Folder/destination.md" }, "old file");
  destination.view.getMode = () => "preview";
  f.leaves.push({ view: destination.view, activeTime: 0 });
  const {controller, report, reports} = await attach(t, f);
  const ack = latch();
  try {
    await until(() => controller.isLiveNote(f.note.view), "source bound");
    assert.ok(reports.at(-1)?.some(entry => entry.path === "destination.md"));
    report.mock.mockImplementation(async () => ack.wait);
    f.leaves.pop();
    f.file.path = "Folder/destination.md";
    f.replica.renameElsewhere(f.record.id, "destination.md");
    controller.reportRename(f.file);
    assert.equal(controller.isLiveNote(f.note.view), false, "file identity lost its old claim at rename");
    ack.release();
    await until(() => controller.isLiveNote(f.note.view), "fresh admission at destination");
    assert.equal(f.calls("room_join").length, 2);
  } finally { ack.release(); controller.stop(); }
});

test("third review a peer frame on leaf reuse with an equal surviving split", async (t) => {
  const f = await fixture(t);
  const peer = await f.join(await f.peerClient());
  const split = editor(t, f.file, f.note.text());
  f.leaves.push({ view: split.view, activeTime: 0 });
  let updating = false, nestedBind = false;
  const manager = f.rooms as unknown as { bind(note: unknown): void };
  const bind = manager.bind.bind(manager);
  t.mock.method(manager,"bind", (note: unknown) => { nestedBind ||= updating; bind(note); });
  for (const cm of [f.note.cm, split.cm]) {
    const update = cm.update.bind(cm);
    t.mock.method(cm,"update", (transactions: readonly Transaction[]) => {
      updating = true;
      try { update(transactions); } finally { updating = false; }
    });
  }
  const handles = t.mock.method(Object.getPrototypeOf(peer) as RoomHandle, "listen");
  f.report();
  await f.live();
  // The old leaf has another file. The layout notification follows the room frame.
  Object.assign(f.note.view, editor(t, { path: "Folder/new.md" }, "other file").view);
  const outgoing = handles.mock.calls[0].this as RoomHandle;
  let editing = false, nestedInstall = false;
  outgoing.text!.doc!.on("beforeAllTransactions", () => { editing = true; });
  outgoing.text!.doc!.on("afterAllTransactions", () => { editing = false; });
  split.cm.dispatch({effects:StateEffect.appendConfig.of(EditorView.updateListener.of(update => {
    if (editing && update.transactions.some(tr => tr.reconfigured)) nestedInstall = true;
  }))});
  peer.text!.insert(0, "remote ");
  await until(() => f.calls("room_leave").length === 1 || f.rooms.isLive(split.view), "reuse observed");
  assert.equal(nestedInstall, false, "no binding installed in the Yjs update");
  assert.equal(f.rooms.isLive(split.view), false);
  assert.deepEqual([split.text(), f.note.view.getViewData()], [YAML + BODY, "other file"]);
  await peer.flush();
  const old = split.text(), next = YAML + "remote " + BODY;
  assert.deepEqual(f.fence.apply({path:"note.md", base:hashText(old), expected:hashText(next),
    edits:[[YAML.length,YAML.length,"remote "]]}), {outcome:"applied"});
  split.save(); f.report();
  await until(() => f.rooms.isLive(split.view), "surviving pane admitted normally");
  assert.deepEqual([split.text(), peer.text!.toString(), f.replica.allRecords[0].body], [next,"remote "+BODY,"remote "+BODY]);
  assert.equal(nestedBind, false, "binding was always installed outside CodeMirror updates");
});

for (const filter of [true, false])
  test("third review file identity changes after transaction construction, filters " + filter, async (t) => {
    const f = await fixture(t);
    const peer = await f.join(await f.peerClient());
    const listens = t.mock.method(Object.getPrototypeOf(peer) as RoomHandle, "listen");
    f.report();
    await f.live();
    const outgoing = listens.mock.calls[0].this as RoomHandle;
    try {
      // Host dispatch may accept a Transaction. Its state has already run all extenders.
      const next = f.note.cm.state.update({
        changes: { from: 0, to: f.note.cm.state.doc.length, insert: "second file" },
        filter,
        userEvent: "set",
      });
      f.note.view.file = { path: "Folder/b.md" };
      f.note.cm.dispatch(next);
      await delay(60);
      await peer.flush();
      assert.deepEqual(
        {
          pane: f.note.text(),
          oldRoom: peer.text!.toString(),
          oldRecord: f.replica.allRecords[0].body,
          leaves: f.calls("room_leave").length,
        },
        { pane: "second file", oldRoom: BODY, oldRecord: BODY, leaves: 1 },
      );
    } finally {
      outgoing.close();
    }
  });

for (const event of ["source", "rename", "delete"])
  test("third review event after synchronous shutdown: " + event, async (t) => {
    const f = await fixture(t, { confirmDelayMs: null });
    const { controller } = await attach(t, f);
    await until(() => controller.isLiveNote(f.note.view), "bound before shutdown");
    f.note.cm.dispatch({ changes: { from: YAML.length, insert: "A" } });
    f.note.save();
    f.leaves.length = 0;
    controller.roomViewsChanged();
    await until(() => f.calls("submit").length === 1, "conditional checkpoint sent");
    controller.stop();
    try {
      if (event === "source") {
        f.leaves.push({ view: f.note.view, activeTime: 2 });
        controller.roomViewsChanged();
        f.note.cm.dispatch({ changes: { from: YAML.length, insert: "B" } });
      } else if (event === "rename") {
        f.file.path = "Folder/else.md";
        controller.reportRename(f.file);
      } else controller.reportDelete(f.file);
      await until(() => f.calls("room_leave").length === 1, "closed without waiting for confirmation", 400);
      assert.equal(f.client.link, "closed");
    } finally {
      f.replica.confirmAll();
    }
  });

for (const when of ["before bind", "after bind"])
  test("third review concurrent confirmed peer and local insert " + when, async (t) => {
    const f = await fixture(t);
    const peer = await f.join(await f.peerClient());
    const rule = fileRule(t, f);
    const sampled = latch(),
      release = latch();
    const get = f.client.get.bind(f.client);
    let reads = 0;
    t.mock.method(f.client, "get", async (...args: Parameters<typeof get>) => {
      const answer = await get(...args);
      if (++reads === 2 && when === "before bind") {
        sampled.release();
        await release.wait;
      }
      return answer;
    });
    f.report();
    try {
      if (when === "before bind") await sampled.wait;
      else await f.live();
      peer.text!.insert(peer.text!.length, "!");
      await peer.flush();
      assert.equal(f.replica.allRecords[0].body, BODY + "!");
      if (when === "after bind") await until(() => f.note.text() === YAML + BODY + "!", "peer rendered");
      f.note.cm.dispatch({ changes: { from: f.note.cm.state.doc.length, insert: "!" } });
      f.rooms.viewsChanged();
      f.note.save();
      rule.file = f.note.text();
      release.release();
      if (when === "before bind") {
        await until(() => f.calls("room_leave").length === 1, "unbound admission closed");
        await delay(20);
        rule.reported(f.fence.report());
        assert.equal(rule.result, "equal");
      } else {
        await until(() => peer.text!.toString() === BODY + "!!", "both insertions reached peer");
        await peer.flush();
      }
      const suffix = when === "before bind" ? "!" : "!!";
      assert.deepEqual([f.note.text(), f.replica.allRecords[0].body], [YAML + BODY + suffix, BODY + suffix]);
    } finally {
      release.release();
    }
  });

test("third review pre-delete report admits the old pane to a replacement record", async (t) => {
  const f = await fixture(t);
  const { controller, report } = await attach(t, f);
  const old = latch(),
    next = latch(),
    issued = latch();
  try {
    await until(() => controller.isLiveNote(f.note.view), "original bound");
    report.mock.mockImplementationOnce(async () => {
      issued.release();
      await old.wait;
    });
    report.mock.mockImplementation(async () => next.wait);
    controller.afterSave();
    await issued.wait;
    f.replica.deleteElsewhere(f.record.id);
    controller.reportDelete(f.file);
    assert.equal(controller.isLiveNote(f.note.view), false);
    const replacement = f.replica.seed({ path: "note.md", body: BODY });
    const peer = await f.join(await f.peerClient(), replacement.id);
    old.release();
    await delay(90);
    const bound = controller.isLiveNote(f.note.view);
    f.note.cm.dispatch({ changes: { from: YAML.length, insert: "old pane " } });
    await delay(50);
    await peer.flush();
    const actual = {
      oldPaneBound: bound,
      newRoom: peer.text!.toString(),
      newRecord: (await f.client.get(replacement.id, { include: { body: true } })).body,
    };
    assert.deepEqual(actual, { oldPaneBound: false, newRoom: BODY, newRecord: BODY });
  } finally {
    next.release();
    old.release();
    controller.stop();
  }
});

for (const when of ["before bind", "after bind"])
  test("third review deliberate deletion and an independent append " + when, async (t) => {
    const f = await fixture(t);
    const peer = await f.join(await f.peerClient());
    const rule = fileRule(t, f);
    const sampled = latch(),
      release = latch();
    const get = f.client.get.bind(f.client);
    let count = 0;
    t.mock.method(f.client, "get", async (...args: Parameters<typeof get>) => {
      const result = await get(...args);
      if (++count === 2 && when === "before bind") {
        sampled.release();
        await release.wait;
      }
      return result;
    });
    f.report();
    try {
      if (when === "before bind") await sampled.wait;
      else await f.live();
      peer.text!.insert(peer.text!.length, " remote");
      await peer.flush();
      if (when === "after bind") await until(() => f.note.text().endsWith(". remote"), "remote rendered");
      const at = YAML.length + BODY.length - 1;
      assert.equal(f.note.text()[at], ".");
      f.note.cm.dispatch({ changes: { from: at, to: at + 1 } });
      f.rooms.viewsChanged();
      f.note.save();
      rule.file = f.note.text();
      release.release();
      if (when === "before bind") {
        await until(() => f.calls("room_leave").length === 1, "admission abandoned");
        await delay(30);
        rule.reported(f.fence.report());
        rule.advance(15_000);
        assert.equal(rule.result, "hold", "concurrent append and deliberate file deletion conflict");
      } else {
        await until(() => peer.text!.toString() === "A note remote", "deletion crossed room");
        await peer.flush();
      }
      assert.deepEqual(
        { file: rule.file, record: f.replica.allRecords[0].body },
        when === "before bind" ? {file: YAML + "A note", record: BODY + " remote"} : { file: YAML + "A note remote", record: "A note remote" },
      );
    } finally {
      release.release();
    }
  });

test("third review refusal during first successful report loading the manager", async (t) => {
  const f = await fixture(t);
  const denied = latch(),
    freeze = latch(),
    second = latch();
  const replies: string[] = [];
  const { controller, report } = await attach(t, f, undefined, async () => {
    await denied.wait;
    replies.push("refused");
    throw Error("first report refused");
  });
  try {
    report.mock.mockImplementationOnce(() => {
      replies.push("succeeded");
      queueMicrotask(() => denied.release());
      second.release();
      return Promise.resolve();
    });
    report.mock.mockImplementation(async () => freeze.wait);
    controller.reportFenceSoon();
    await second.wait;
    await delay(90);
    assert.deepEqual(replies, ["succeeded", "refused"]);
    assert.deepEqual(
      { joins: f.calls("room_join").length, bound: controller.isLiveNote(f.note.view) },
      { joins: 0, bound: false },
      "last answered report on this connection was a refusal",
    );
  } finally {
    controller.stop();
    freeze.release();
    denied.release();
  }
});

test("third review remote transaction reaches a leaf whose identity changes during dispatch", async (t) => {
  const f = await fixture(t);
  const peer = await f.join(await f.peerClient());
  f.report();
  await f.live();
  // Known synthetic order: only an extender or filter can switch identity between shows()
  // and application of this synchronous dispatch. Verify that native extensions never do so.
  // New file has the same initial document. Switch host identity during resolution of
  // a real SDK/UI-initiated remote change, before CodeMirror installs its new state.
  f.note.cm.dispatch({
    effects: StateEffect.appendConfig.of(
      EditorState.transactionExtender.of((tr) => {
        if (tr.docChanged && tr.annotation(Transaction.remote)) f.note.view.file = { path: "Folder/b.md" };
        return null;
      }),
    ),
  });
  peer.text!.insert(0, "from A ");
  await until(() => f.note.view.file?.path === "Folder/b.md", "host changed file during the remote transaction");
  await delay(30);
  assert.deepEqual(
    { file: f.note.view.file!.path, buffer: f.note.text() },
    { file: "Folder/b.md", buffer: YAML + "from A " + BODY },
  );
});


test("an empty visible room range follows the CRLF text before it", t => {
  const doc = new Doc(), text = doc.getText("body");
  const hidden = "header\r\n";
  text.insert(0, hidden);
  const cm = new EditorView({ doc: "", extensions: [roomBinding(text, {textFrom: () => hidden.length})], parent:document.body });
  t.after(() => cm.destroy());
  cm.dispatch({changes:{from:0,insert:"line\n"}});
  assert.equal(text.toString(), hidden + "line\r\n");
});

for (const result of ["success", "refusal"]) test("unrelated note keeps typing across a vault rename and late " + result, async t => {
  const f = await fixture(t);
  const peer = await f.join(await f.peerClient());
  const file = {path:"Folder/sub/other.md"};
  f.replica.seed({path:"sub/other.md",body:"other"});
  const other = editor(t, file, "other");
  f.leaves.push({view:other.view,activeTime:0});
  const {controller,report} = await attach(t,f);
  const old = latch(), issued = latch(), next = latch();
  try {
    await until(() => controller.isLiveNote(other.view) && controller.isLiveNote(f.note.view), "two bound notes");
    report.mock.mockImplementationOnce(async () => {
      issued.release(); await old.wait;
      if (result === "refusal") throw Error("refused");
    });
    controller.afterSave(); await issued.wait;
    report.mock.mockImplementation(async () => next.wait);
    file.path = "Folder/moved/other.md";
    controller.reportRename({path:"Folder/moved"});
    assert.equal(controller.isLiveNote(other.view), false);
    assert.ok(controller.isLiveNote(f.note.view));
    f.note.cm.dispatch({changes:{from:YAML.length,insert:"kept "}});
    await until(() => peer.text!.toString() === "kept " + BODY,"unrelated pane remained writable");
    old.release(); await delay(40);
    assert.equal(controller.isLiveNote(other.view), false);
    assert.equal(controller.isLiveNote(f.note.view), result === "success");
  } finally { old.release(); next.release(); controller.stop(); }
});

test("peer checkpoints inside the room wait after the tab releases its path", async t => {
  const f = await fixture(t);
  const peerClient = await f.peerClient();
  const peer = await f.join(peerClient);
  const rule = fileRule(t, f, await transport(peerClient));
  const checkpoint = latch();
  f.wire.mock.mockImplementation(async (...args) => {
    if (args[0] === "submit") await checkpoint.wait;
    return f.request(...args);
  });
  try {
    f.report(); await f.live();
    f.note.cm.dispatch({changes:{from:YAML.length,insert:"once "}});
    await until(() => peer.text!.toString() === "once " + BODY, "peer holds unsaved typing");
    f.note.save(); rule.file = f.note.text();
    f.leaves.length = 0; f.rooms.viewsChanged();
    assert.deepEqual(f.fence.report(), []);
    rule.reported([]);
    rule.advance(14_999);
    assert.equal(rule.result, undefined);
    await peer.flush();
    await until(() => rule.result === "equal", "peer confirmation settled the waiting file");
    checkpoint.release();
    await until(() => f.calls("room_leave").length === 1, "local handle's conditional checkpoint settled");
    rule.advance(1);
    assert.equal(f.calls("submit").length, 1);
    assert.deepEqual([f.replica.allRecords[0].body, peer.text!.toString(), rule.file],
      ["once "+BODY, "once "+BODY, YAML+"once "+BODY]);
  } finally { checkpoint.release(); }
});

test("a header-only SDK confirmation preserves the pending file deletion", async t => {
  const f = await fixture(t, {}, "AB", "");
  const rule = fileRule(t, f);
  const handle = await f.join(f.client);
  rule.file = "A";
  const delivered = latch();
  t.after(f.session.onPush("room_entry", () => delivered.release()));
  f.replica.editElsewhere(f.record.id, { frontmatter: { title: "renamed heading" } });
  await delivered.wait;
  handle.close();
  await until(() => f.calls("room_leave").length === 1, "room released");
  rule.reported([]);
  rule.advance(15_000);
  assert.deepEqual([rule.result, rule.file, f.replica.allRecords[0].body], ["capture", "A", "A"]);
});

test("the daemon retries a stale conditional file decision against the new revision", () => {
  let record = "base", revision = 1, attempts = 0;
  const rule = new RoomFileRule("note.md", "base!", "base", () => record, (body, expected) => {
    attempts++;
    // A peer confirmed exactly the file while this capture waited for its precondition.
    record = "base!"; revision++;
    if (revision !== expected) return false;
    record = body; return true;
  }, () => assert.fail("unexpected hold"), () => revision);
  rule.reported([]);
  rule.advance(14_999); assert.equal(attempts, 0);
  rule.advance(1); assert.equal(attempts, 1); assert.equal(rule.result, "equal");
  rule.confirmed(record);
  assert.equal(rule.result, "equal"); assert.equal(record, "base!"); assert.equal(attempts, 1);
});

test("the daemon retains 32 recent hashes and holds uncertain or oversized continuations", () => {
  const decide = (file: string, bodies: string[], removed = false, initialFile = "K") => {
    let record = "K";
    const rule = new RoomFileRule("note",initialFile,"K",() => record,() => {},() => {});
    for (const body of bodies) { record = body; rule.confirmed(body, removed); }
    rule.file = file;
    rule.reported([]); rule.advance(15_000);
    return rule.result;
  };
  const bodies = Array.from({length:33}, (_,i) => String(i));
  assert.equal(decide("1",bodies), "write");
  assert.equal(decide("0",bodies), "hold");
  assert.equal(decide("0",bodies,false,"0"), "write", "observed agreement survives eviction from history");
  assert.equal(decide("Kabc",["Ka"],true), "hold");
  assert.equal(decide("K📝字",["K📝"]), "capture");
  assert.equal(decide("K📝",["K📝字"]), "write");
  assert.equal(decide("K📝".repeat(210_000),["K📝"]), "hold");
});

test("a late accepted join reports after its abandoned handle closes", async t => {
  const f = await fixture(t);
  let reports = 0;
  const rooms = new NoteRooms(f.client, f.fence, () => {}, () => reports++);
  const joined = latch(), reply = latch();
  f.wire.mock.mockImplementation(async (...args) => {
    const response = await f.request(...args);
    if (args[0] === "room_join") { joined.release(); await reply.wait; }
    return response;
  });
  try {
    rooms.reported(f.fence.report()); await joined.wait;
    f.note.cm.dispatch({changes:{from:YAML.length,insert:"saved "}});
    rooms.viewsChanged(); f.note.save();
    assert.equal(reports, 0);
    reply.release();
    await until(() => f.calls("room_leave").length === 1, "abandoned membership closed");
    assert.equal(reports, 1, "the daemon can obtain its next clean report");
  } finally { reply.release(); rooms.stop(); }
});

test("fourth review known state: post-delete admission depends on the old pane surviving its deleted file", async (t) => {
  const f = await fixture(t);
  const { controller, reports } = await attach(t, f);
  try {
    await until(() => controller.isLiveNote(f.note.view), "first UUID bound");
    f.replica.deleteElsewhere(f.record.id);
    controller.reportDelete(f.file);
    assert.equal(controller.isLiveNote(f.note.view), false);
    const replacement = f.replica.seed({ path: "note.md", body: BODY });
    assert.notEqual(replacement.id, f.record.id);
    const peer = await f.join(await f.peerClient(), replacement.id);
    const count = reports.length;
    await until(() => reports.length > count, "fresh post-delete report");
    await delay(100);
    const obsoleteBound = controller.isLiveNote(f.note.view);
    f.note.cm.dispatch({ changes: { from: YAML.length, insert: "old pane " } });
    await delay(150);
    await peer.flush();
    const readback = await f.client.get(replacement.id, { include: { body: true } });
    const observed = { obsoleteBound, peer: peer.text!.toString(), replacement: readback.body };
    assert.deepEqual(observed, { obsoleteBound: true, peer: "old pane " + BODY, replacement: "old pane " + BODY });
  } finally {
    controller.stop();
  }
});

test("fourth review post-delete control: a replacement TFile at the same path may enter normally", async (t) => {
  const f = await fixture(t);
  const { controller } = await attach(t, f);
  try {
    await until(() => controller.isLiveNote(f.note.view), "old UUID bound");
    f.replica.deleteElsewhere(f.record.id);
    controller.reportDelete(f.file);
    f.leaves.length = 0;
    const replacement = f.replica.seed({ path: "note.md", body: BODY });
    const fresh = editor(t, { path: PATH }, YAML + BODY);
    f.leaves.push({ view: fresh.view, activeTime: 2 });
    controller.roomViewsChanged();
    await until(() => controller.isLiveNote(fresh.view), "new TFile admitted");
    const peer = await f.join(await f.peerClient(), replacement.id);
    fresh.cm.dispatch({ changes: { from: YAML.length, insert: "new pane " } });
    await until(() => peer.text!.toString() === "new pane " + BODY, "replacement received its own edit");
    await peer.flush();
    assert.equal((await f.client.get(replacement.id, { include: { body: true } })).body, "new pane " + BODY);
  } finally {
    controller.stop();
  }
});

for (const missing of markers)
  test("fourth review pending save across downgrade missing " + missing, async (t) => {
    const f = await fixture(t);
    const { controller, reports } = await attach(t, f);
    try {
      await until(() => controller.isLiveNote(f.note.view), "bound before downgrade");
      controller.afterSave();
      const hello = f.client.hello;
      t.mock.getter(f.client, "hello", () => ({ ...hello, features: hello.features.filter((x) => x !== missing) }));
      const issued = reports.length;
      f.replica.dropConnections();
      await until(() => reports.length > issued && f.client.link === "open", "first report of downgraded connection");
      const initial = reports.length;
      await delay(420);
      assert.equal(reports.length - initial, 0, "legacy open report supersedes the pending modify report");
    } finally {
      controller.stop();
    }
  });

for (const options of [{ role: "viewer" as const }, { capabilities: ["records.read"] }]) {
  test("fourth review idle read-only link " + (options.role ?? "no edit grant"), async (t) => {
    const f = await fixture(t, options);
    const { controller, reports } = await attach(t, f);
    try {
      assert.ok(reports.length, "open paths reported on the read-only connection");
      await delay(1050);
      const counts = {
        joins: f.calls("room_join").length,
        leaves: f.calls("room_leave").length,
        reports: reports.length,
        presence: f.calls("presence_join").length,
      };
      assert.deepEqual(counts, { joins: 0, leaves: 0, reports: 1, presence: 0 });
      assert.equal(f.calls("get").length, 0);
    } finally {
      controller.stop();
    }
  });
}

for (const reportBeforeLeave of [false, true])
  test("fourth review save precedes matching checkpoint, extra report " + reportBeforeLeave, () => {
    let record = "A";
    const captures: string[] = [];
    const rule = new RoomFileRule(
      "note.md",
      record,
      record,
      () => record,
      (body) => {
        captures.push(body);
        record = body;
      },
      () => assert.fail("unexpected hold"),
    );
    rule.file = "AB"; // Save appended B before its checkpoint reaches the record.
    record = "AB";
    rule.confirmed(record, false);
    if (reportBeforeLeave) rule.reported([{ path: "note.md", dirty: false, buffer: hashText("AB") }]);
    rule.file = "A"; // User explicitly removed B after the agreement.
    rule.left();
    rule.reported([]);
    rule.advance(15_000);
    assert.deepEqual(
      { decision: rule.result, record, file: rule.file, captures },
      { decision: "capture", record: "A", file: "A", captures: ["A"] },
    );
  });

test("round 4b a read-only volume incident in current status skips admission", async t => {
  const f = await fixture(t);
  const status = f.client.status;
  t.mock.getter(f.client, "status", () => ({ ...status, incidents: [{ kind: "read_only" as const }] }));
  const { controller, reports } = await attach(t, f);
  try {
    await delay(400);
    assert.equal(reports.length, 1);
    assert.equal(f.calls("get").length + f.calls("room_join").length, 0);
  } finally { controller.stop(); }
});

for (const reason of ["volume became read-only", "peer text does not fit"]) {
  test("round 4b a leave refreshes claims and an independent event retries once: " + reason, async t => {
    const volume = reason === "volume became read-only";
    // MemoryReplica has no volume flag. Model the resulting room_join answer
    // (writer=false) with its real non-writer room, while advertising an edit grant.
    const f = await fixture(t, volume ? { role: "viewer" } : {}, "", YAML.trimEnd());
    const peerSave = latch();
    if (volume) {
      const hello = f.client.hello;
      t.mock.getter(f.client, "hello", () => ({ ...hello, grant: { ...hello.grant, role: "editor" as const } }));
    } else {
      const other = await f.peerClient();
      const session = await transport(other);
      const send = session.request.bind(session);
      t.mock.method(session, "request", async (...args: Parameters<typeof send>) => {
        if (args[0] === "submit") await peerSave.wait;
        return send(...args);
      });
      const peer = await f.join(other);
      peer.text!.insert(0, "cannot follow an EOF delimiter");
      // Keep the peer's edit unconfirmed: the departing room's one checkpoint
      // is refused. Otherwise close confirms the new body and ordinary
      // admission already stops at its first record read.
      f.wire.mock.mockImplementation(async (...args) => {
        if (args[0] === "submit") f.replica.failNextWrite();
        return f.request(...args);
      });
    }
    const { controller, reports } = await attach(t, f);
    try {
      await until(() => f.calls("room_leave").length === 1, "accepted handle closed");
      await delay(1050);
      assert.ok(reports.length >= 2, "the leave refreshed the claim");
      assert.equal(f.calls("room_join").length, 1);
      controller.reportFenceSoon();
      await until(() => f.calls("room_leave").length === 2, "one new attempt after layout change");
      await delay(1050);
      assert.equal(f.calls("room_join").length, 2);
      assert.equal(f.replica.allRecords[0].body, "");
    } finally { peerSave.release(); controller.stop(); }
  });
}

test("round 4b a surviving split joins automatically after the departing pane's checkpoint confirms", async t => {
  const f = await fixture(t);
  const split = editor(t, f.file, f.note.text());
  f.leaves.push({ view: split.view, activeTime: 0 });
  const { controller, reports } = await attach(t, f);
  try {
    await until(() => controller.isLiveNote(f.note.view), "initial binding");
    f.replica.stallConfirmations();
    for (const pane of [f.note, split]) {
      pane.cm.dispatch({ changes: { from: YAML.length, insert: "once " } });
      pane.save();
    }
    f.leaves.shift();
    controller.roomViewsChanged();
    controller.reportFenceSoon();
    await until(() => f.client.ledger.getSnapshot().pending.length > 0 && reports.length > 1, "layout reported before confirmation");
    assert.equal(controller.isLiveNote(split.view), false);
    f.replica.stallConfirmations(false);
    f.replica.confirmAll();
    await until(() => controller.isLiveNote(split.view), "confirmation alone readmitted the surviving pane");
    assert.equal(f.calls("room_join").length, 2);
    assert.equal(f.replica.allRecords[0].body, "once " + BODY);
  } finally { f.replica.stallConfirmations(false); f.replica.confirmAll(); controller.stop(); }
});

test("round 4b a Source layout report can admit while a claims-only Reading report is in flight", async t => {
  const f = await fixture(t);
  const { controller, report } = await attach(t, f);
  const pending = latch();
  try {
    await until(() => controller.isLiveNote(f.note.view), "bound");
    let issued = 0;
    report.mock.mockImplementation(async () => { if (++issued === 1) await pending.wait; });
    f.note.view.getMode = () => "preview";
    controller.roomViewsChanged();
    await until(() => issued === 1, "claims-only report in flight");
    f.note.view.getMode = () => "source";
    controller.roomViewsChanged();
    controller.reportFenceSoon();
    await until(() => controller.isLiveNote(f.note.view), "Source layout readmitted the pane");
    pending.release();
    await delay(20);
    assert.equal(f.calls("room_join").length, 2);
  } finally { pending.release(); controller.stop(); }
});

test("round 4b the good save report after a refused claim admits again", async t => {
  const f = await fixture(t);
  const { controller, report } = await attach(t, f);
  try {
    await until(() => controller.isLiveNote(f.note.view), "first binding");
    let reports = 0;
    report.mock.mockImplementation(async () => { if (++reports === 1) throw Error("editor_path_claimed"); });
    controller.reportRename();
    await until(() => reports === 2, "successful claims-only report after refusal");
    assert.equal(controller.isLiveNote(f.note.view), false);
    controller.afterSave();
    await until(() => controller.isLiveNote(f.note.view), "successful save report admitted again");
    assert.equal(f.calls("room_join").length, 2);
  } finally { controller.stop(); }
});

for (const first of ["leave", "layout"]) test("round 4b a scheduled layout report may admit when first trigger is " + first, async t => {
  const f = await fixture(t);
  const split = editor(t, f.file, f.note.text());
  f.leaves.push({ view: split.view, activeTime: 0 });
  const { controller, reports } = await attach(t, f);
  try {
    await until(() => controller.isLiveNote(f.note.view), "initial pane bound");
    f.leaves.shift();
    if (first === "layout") controller.reportFenceSoon();
    controller.roomViewsChanged();
    await until(() => f.calls("room_leave").length === 1, "leave requested its report");
    if (first === "leave") controller.reportFenceSoon();
    await until(() => controller.isLiveNote(split.view), "one coalesced report admitted the split");
    assert.equal(reports.length, 2);
  } finally { controller.stop(); }
});

test("round 4b initial ledger restoration wakes an idle clean pane once", async t => {
  const f = await fixture(t, {}, BODY, YAML, false);
  const restore = latch();
  f.wire.mock.mockImplementation(async (...args) => {
    if (args[0] === "list_pending") await restore.wait;
    return f.request(...args);
  });
  const { controller } = await attach(t, f);
  try {
    await until(() => f.calls("get").length === 1, "initial report tried the pane");
    await delay(350);
    assert.equal(f.calls("room_join").length, 0);
    restore.release();
    await until(() => controller.isLiveNote(f.note.view), "restored ledger triggered admission");
    assert.equal(f.calls("room_join").length, 1);
  } finally { restore.release(); controller.stop(); }
});

test("round 4b limit: a late recovered receipt waits for an independent change", async t => {
  const f = await fixture(t, { confirmDelayMs: null });
  const writer = await f.peerClient();
  await writer.update(f.record.id, { patch: { title: "adopted" } });
  await until(() => f.client.ledger.getSnapshot().pending.length === 1, "pending write adopted from the other session");
  const receipt = latch();
  f.wire.mock.mockImplementation(async (...args) => {
    if (args[0] === "receipt") await receipt.wait;
    return f.request(...args);
  });
  const { controller, reports } = await attach(t, f);
  try {
    await until(() => f.calls("get").length === 1, "pending record examined");
    f.replica.confirmAll();
    await until(() => f.calls("receipt").length > 0 && f.calls("get").length >= 2, "confirmation report ran before receipt lookup returned");
    assert.equal(f.calls("room_join").length, 0);
    const count = reports.length;
    receipt.release();
    await until(() => reports.length > count && !f.client.ledger.getSnapshot().pending.length, "late retirement refreshed the claim");
    await delay(350);
    assert.equal(f.calls("room_join").length, 0);
    f.replica.editElsewhere(f.record.id, { frontmatter: { title: "peer" } });
    await until(() => controller.isLiveNote(f.note.view), "next peer confirmation admitted the pane");
    assert.equal(f.calls("room_join").length, 1);
  } finally { receipt.release(); controller.stop(); }
});

test("round 4b a claims-only report overtaking a slow layout report preserves its admission", async t => {
  const f = await fixture(t);
  f.note.view.getMode = () => "preview";
  const { controller, report } = await attach(t, f);
  const pending = latch(), issued = latch();
  try {
    report.mock.mockImplementationOnce(async () => { issued.release(); await pending.wait; });
    f.note.view.getMode = () => "source";
    controller.reportFenceSoon();
    await issued.wait;
    controller.reportFenceSoon(false);
    await until(() => report.mock.callCount() === 3, "fresh claims reported while layout acknowledgement is delayed");
    pending.release();
    await until(() => controller.isLiveNote(f.note.view), "latest good answer delivers the pending admission");
    assert.equal(f.calls("room_join").length, 1);
  } finally { pending.release(); controller.stop(); }
});

for (const stage of ["first", "final"])
  for (const late of ["answer", "error"])
    test(
      "independent review a slow " + stage + " read outlives the confirmation that makes the note eligible: " + late,
      async (t) => {
        const f = await fixture(t);
        const desired = BODY + " saved";
        f.note.cm.dispatch({ changes: { from: f.note.cm.state.doc.length, insert: " saved" } });
        f.note.save();
        if (stage === "final") f.replica.editElsewhere(f.record.id, { body: desired });
        const stale = latch(),
          deliver = latch();
        let reads = 0;
        const get = f.client.get.bind(f.client);
        t.mock.method(f.client, "get", async (...args: Parameters<typeof get>) => {
          if (stage === "final" && reads === 1) f.replica.editElsewhere(f.record.id, { body: BODY });
          const record = await get(...args);
          if (++reads === (stage === "first" ? 1 : 2)) {
            stale.release();
            await deliver.wait;
            if (late === "error") throw Error("superseded read");
          }
          return record;
        });
        const { controller, reports } = await attach(t, f);
        try {
          await stale.wait;
          f.replica.editElsewhere(f.record.id, { body: desired });
          await until(() => reports.length >= 2, "the matching confirmation got a successful report");
          await until(
            () => controller.isLiveNote(f.note.view),
            "new read bound the pane while the stale read was held",
          );
          assert.equal(f.calls("room_join").length, 1);
          assert.equal(f.calls("presence_join").length, 1);
          deliver.release();
          await delay(40);
          assert.ok(controller.isLiveNote(f.note.view), "the superseded reply could not discard the new binding");
          assert.equal(f.calls("room_join").length, 1);
        } finally {
          deliver.release();
          controller.stop();
        }
      },
    );

for (const missing of markers)
  test("independent review late membership cleanup on an older daemon without " + missing, async (t) => {
    const f = await fixture(t);
    const joined = latch(),
      deliver = latch();
    f.wire.mock.mockImplementation(async (...args) => {
      const result = await f.request(...args);
      if (args[0] === "room_join") {
        joined.release();
        await deliver.wait;
      }
      return result;
    });
    const { controller, reports } = await attach(t, f);
    try {
      await joined.wait;
      const hello = f.client.hello;
      const reconnect = await interruptLink(t, f);
      t.mock.getter(f.client, "hello", () => ({ ...hello, features: hello.features.filter((m) => m !== missing) }));
      reconnect();
      await until(
        () => f.client.link === "open" && reports.length === 2,
        "one ordinary open report on the replacement connection",
      );
      await delay(350);
      const baseline = reports.length;
      deliver.release();
      await delay(600);
      assert.equal(baseline, 2);
      assert.equal(reports.length, baseline, "no vault or pane event since the older daemon answered");
    } finally {
      deliver.release();
      controller.stop();
    }
  });

for (const during of [false, true])
  test(
    "independent review a rename notified " + (during ? "during" : "after") + " a CodeMirror update releases the room",
    async (t) => {
      const f = await fixture(t);
      const peer = await f.join(await f.peerClient());
      const handles = t.mock.method(Object.getPrototypeOf(peer) as RoomHandle, "listen");
      const { controller } = await attach(t, f);
      try {
        await until(() => controller.isLiveNote(f.note.view), "room live");
        const { ViewPlugin } = await import("@codemirror/view");
        let fired = false;
        const caught: string[] = [];
        const rename = () => {
          f.file.path = "Folder/renamed.md";
          try {
            controller.reportRename(f.file);
          } catch (e) {
            caught.push(String(e));
          }
        };
        const id = StateEffect.define<null>();
        f.note.cm.dispatch({
          effects: StateEffect.appendConfig.of(
            ViewPlugin.define(() => ({
              update(u) {
                if (!u.transactions.some((tr) => tr.effects.some((e) => e.is(id)))) return;
                fired = true;
                if (during) rename();
              },
            })),
          ),
        });
        f.note.cm.dispatch({ effects: id.of(null) });
        if (!during) rename();
        await delay(400);
        assert.ok(fired);
        // The same TFile follows the rename. Until the daemon observes the move,
        // the old room still stands for the record at the original path.
        f.note.cm.dispatch({ changes: { from: YAML.length, insert: "after rename " } });
        await delay(100);
        await peer.flush();
        const oldRecord = await f.client.get(f.record.id, { include: { body: true } });
        assert.deepEqual(
          {
            caught,
            oldRecord: oldRecord.body,
            oldPath: oldRecord.path,
            oldRoom: peer.text!.toString(),
            live: controller.isLiveNote(f.note.view),
            leaves: f.calls("room_leave").length,
            presenceLeaves: f.calls("presence_leave").length,
          },
          { caught: [], oldRecord: BODY, oldPath: "note.md", oldRoom: BODY, live: false, leaves: 1, presenceLeaves: 1 },
        );
      } finally {
        // The failing path has lost the handle. Release the captured SDK handle
        // explicitly so its checkpoint timers cannot outlive this scratch test.
        (handles.mock.calls[0]?.this as RoomHandle | undefined)?.close();
        controller.stop();
      }
    },
  );

test("independent review leaving releases the Yjs guard, the presence watcher and the pending-write watcher", async (t) => {
  const f = await fixture(t);
  const other = await f.peerClient();
  const peer = await f.join(other);
  const handles = t.mock.method(Object.getPrototypeOf(peer) as RoomHandle, "listen");
  const offGuards = t.mock.method(Doc.prototype, "off");
  const watching = { presence: 0, ledger: 0 };
  const { presence, ledger } = f.client;
  const subscribe = presence.subscribe.bind(presence);
  t.mock.method(presence, "subscribe", (...args: Parameters<typeof subscribe>) => {
    const off = subscribe(...args);
    watching.presence++;
    return () => {
      watching.presence--;
      off();
    };
  });
  const observeLedger = ledger.subscribe.bind(ledger);
  t.mock.method(ledger, "subscribe", (...args: Parameters<typeof observeLedger>) => {
    const off = observeLedger(...args);
    watching.ledger++;
    return () => {
      watching.ledger--;
      off();
    };
  });
  const { controller } = await attach(t, f);
  try {
    await until(() => controller.isLiveNote(f.note.view), "bound");
    const doc = (handles.mock.calls[0].this as RoomHandle).text!.doc!;
    const guardRemoved = () =>
      offGuards.mock.calls.filter((c) => c.this === doc && c.arguments[0] === "beforeObserverCalls").length;
    const before = guardRemoved();
    assert.deepEqual(watching, { presence: 1, ledger: 1 });
    f.leaves.length = 0;
    controller.roomViewsChanged();
    await until(() => f.calls("room_leave").length === 1, "room closed");
    assert.deepEqual([guardRemoved() - before, watching.presence, watching.ledger], [1, 0, 1]);
    controller.stop();
    assert.deepEqual(watching, { presence: 0, ledger: 0 });
  } finally {
    controller.stop();
  }
});

test("independent review a pane reused for another note stops publishing its selection", async (t) => {
  const f = await fixture(t);
  const other = await f.peerClient();
  const peer = await f.join(other);
  const { createRelativePositionFromJSON, createAbsolutePositionFromRelativePosition } = await import("yjs");
  const positions: number[] = [];
  f.replica.seed({ path: "another.md", body: BODY });
  t.after(
    other.presence.subscribe(f.record.id, (peers) => {
      const entry = peers.find((p) => p.state && typeof p.state === "object" && "selection" in p.state);
      const selection =
        entry?.state && typeof entry.state === "object" && "selection" in entry.state ? entry.state.selection : null;
      if (!selection || typeof selection !== "object" || !("head" in selection) || !selection.head) return;
      const resolved = createAbsolutePositionFromRelativePosition(
        createRelativePositionFromJSON(selection.head),
        peer.text!.doc!,
      );
      if (resolved) positions.push(resolved.index);
    }),
  );
  f.note.cm.focus();
  f.report();
  await f.live();
  f.note.cm.dispatch({ selection: { anchor: YAML.length + 1 } });
  await until(() => positions.includes(1), "first pane published a real selection");
  positions.length = 0;
  f.note.view.file = { path: "Folder/another.md" };
  f.note.cm.dispatch({ selection: { anchor: YAML.length + 3 } });
  await delay(250);
  f.rooms.viewsChanged();
  await until(() => f.calls("presence_leave").length === 1, "layout cleaned up presence");
  assert.deepEqual(positions, [], "new cursor offsets delivered to the old note");
});

test("independent review startup and teardown ignore a later response from the former connection", async (t) => {
  const f = await fixture(t);
  const { controller, report, reports } = await attach(t, f);
  const rejected = latch(),
    issued = latch();
  try {
    await until(() => controller.isLiveNote(f.note.view), "initial room live");
    report.mock.mockImplementationOnce(async () => {
      issued.release();
      await rejected.wait;
      throw Error("old connection refused its claim");
    });
    controller.reportRename();
    await issued.wait;
    const reopen = await interruptLink(t, f);
    assert.equal(controller.isLiveNote(f.note.view), false);
    reopen();
    await until(
      () => reports.length >= 2 && controller.isLiveNote(f.note.view),
      "replacement connection admitted the note",
    );
    rejected.release();
    await delay(400);
    assert.equal(controller.isLiveNote(f.note.view), true);
    const seen = reports.length;
    controller.stop();
    f.replica.editElsewhere(f.record.id, { frontmatter: { title: "offline" } });
    await delay(350);
    assert.equal(reports.length, seen);
  } finally {
    rejected.release();
    controller.stop();
  }
});

test("independent review a clean SDK text replacement rebinds after its notification and retains membership", async (t) => {
  const f = await fixture(t);
  const peer = await f.join(await f.peerClient());
  const prototype = Object.getPrototypeOf(peer) as RoomHandle;
  const listen = prototype.listen;
  let notifying = false;
  t.mock.method(prototype, "listen", function (this: RoomHandle, events: Parameters<typeof listen>[0]) {
    return listen.call(this, {
      ...events,
      changed: () => {
        notifying = true;
        try {
          events.changed();
        } finally {
          notifying = false;
        }
      },
    });
  });
  f.report();
  await f.live();
  let nested = 0;
  const update = f.note.cm.update.bind(f.note.cm);
  t.mock.method(f.note.cm, "update", (transactions: readonly Transaction[]) => {
    if (notifying && transactions.some((tr) => tr.reconfigured)) nested++;
    update(transactions);
  });
  f.replica.editElsewhere(f.record.id, { body: "replaced text" }, { snapshot: true });
  await until(
    () => f.note.text() === YAML + "replaced text" && f.rooms.isLive(f.note.view),
    "new SDK text bound",
    8000,
  );
  assert.equal(nested, 0);
  assert.equal(f.calls("room_join").length, 1);
  f.note.cm.dispatch({ changes: { from: YAML.length, insert: "once " } });
  await until(() => peer.text!.toString() === "once replaced text", "next edit reaches the peer once");
});

for (const separator of ["\r", "\r\n", "\n"])
  test("independent review joining a saved note preserves its bytes with " + JSON.stringify(separator), async (t) => {
    const raw = ["---", "title: Note", "---", "body"].join(separator);
    // Core uses LF or CRLF for delimiter lines. With CR alone the whole
    // file is the record body. CodeMirror supports CR as a line separator.
    const recordBody = separator === "\r" ? raw : "body";
    const f = await fixture(t, {}, recordBody, "");
    const cm = new EditorView({
      state: EditorState.create({ doc: raw, extensions: [EditorState.lineSeparator.of(separator)] }),
      parent: document.body,
    });
    t.after(() => cm.destroy());
    const serialized = () => cm.state.sliceDoc();
    f.note.view.editor.cm = cm;
    f.note.view.getViewData = serialized;
    f.note.view.lastSavedData = raw;
    assert.equal(serialized(), raw);
    assert.equal(f.fence.report()[0].dirty, false);
    assert.equal(Text.of(raw.split("\n")).sliceString(bodyFrom(Text.of(raw.split("\n")))), recordBody);
    f.report();
    if (separator === "\r") {
      await until(() => f.calls("get").length >= 1, "serialized record read");
      await delay(30);
      assert.equal(f.calls("room_join").length, 0, "boundaries disagree before joining");
    } else await f.live();
    assert.deepEqual({ file: serialized(), dirty: f.fence.report()[0].dirty }, { file: raw, dirty: false });
  });

for (const separator of ["\r\n", "\n"])
  test(
    "independent review first line break after reopen: " +
      (separator === "\r\n" ? "unverified Obsidian CRLF serialization" : "LF control"),
    async (t) => {
      const head = YAML.split("\n").join(separator);
      const f = await fixture(t, {}, BODY, "");
      const peer = await f.join(await f.peerClient());
      const cm = new EditorView({
        state: EditorState.create({ doc: head + BODY, extensions: [EditorState.lineSeparator.of(separator)] }),
        parent: document.body,
      });
      t.after(() => cm.destroy());
      f.note.view.editor.cm = cm;
      f.note.view.getViewData = () => cm.state.sliceDoc();
      f.note.view.lastSavedData = head + BODY;
      f.report();
      await f.live();
      cm.dispatch({ changes: { from: cm.state.doc.length, insert: Text.of(["", "second paragraph"]) } });
      await until(() => peer.text!.toString().endsWith("second paragraph"), "peer saw typing");
      const saved = f.note.view.getViewData();
      f.note.view.lastSavedData = saved;
      f.leaves.length = 0;
      f.rooms.viewsChanged();
      await until(
        () => f.calls("room_leave").length === 1 && f.replica.allRecords[0].body.endsWith("second paragraph"),
        "checkpoint and leave",
      );
      await until(
        () => !f.replica.allRecords[0].pending && !f.client.ledger.getSnapshot().pending.length,
        "checkpoint confirmed before reopening",
      );
      assert.equal(saved, head + BODY + separator + "second paragraph");
      f.leaves.push({ view: f.note.view, activeTime: 1 });
      const reads = f.calls("get").length;
      f.report();
      await until(() => f.calls("get").length > reads, "fresh read on reopen");
      // A peer can rate-limit a second discovery answer from the same member
      // until the SDK asks again. The LF control must finish that real join.
      if (separator === "\n") await f.live(); else await delay(80);
      assert.deepEqual(
        { peer: peer.text!.toString(), record: f.replica.allRecords[0].body, live: f.rooms.isLive(f.note.view) },
        { peer: BODY + "\nsecond paragraph", record: BODY + "\nsecond paragraph", live: separator === "\n" },
      );
    },
  );

for (const event of ["rename", "delete", "folder rename", "refused report", "ended", "shutdown"]) {
  test("round 4c immediate departure inside a CodeMirror update: " + event, async (t) => {
    const f = await fixture(t);
    const peer = await f.join(await f.peerClient());
    const prototype = Object.getPrototypeOf(peer) as RoomHandle;
    const close = t.mock.method(prototype, "close");
    const leavePresence = t.mock.method(f.client.presence, "leave");
    let deliver: (() => void) | undefined;
    let checked = false;
    const trigger = StateEffect.define<null>();
    const { ViewPlugin } = await import("@codemirror/view");
    f.note.cm.dispatch({
      effects: StateEffect.appendConfig.of(
        ViewPlugin.define(() => ({
          update(update) {
            if (update.transactions.some((tr) => tr.effects.some((e) => e.is(trigger)))) {
              deliver!();
              checked = close.mock.callCount() === 1 && leavePresence.mock.callCount() === 1;
            }
          },
        })),
      ),
    });
    const inUpdate = (callback: () => void) => {
      deliver = callback;
      f.note.cm.dispatch({ effects: trigger.of(null), changes: { from: YAML.length, insert: "during " } });
      // This dispatch precedes any deferred compartment removal.
      f.note.cm.dispatch({ changes: { from: YAML.length, insert: "after " } });
    };
    const listen = prototype.listen;
    t.mock.method(prototype, "listen", function (this: RoomHandle, events: Parameters<typeof listen>[0]) {
      return listen.call(this, {
        ...events,
        ended: (text: Parameters<typeof events.ended>[0]) => inUpdate(() => events.ended(text)),
      });
    });
    const { controller, report } = await attach(t, f);
    try {
      await until(() => controller.isLiveNote(f.note.view), "admitted pane");
      if (event === "ended") {
        f.replica.deleteElsewhere(f.record.id);
      } else if (event === "refused report") {
        const rooms = (controller as unknown as { rooms: NoteRooms }).rooms;
        const reported = rooms.reported.bind(rooms);
        t.mock.method(rooms, "reported", (entries: readonly FenceEntry[], admit?: boolean) => {
          if (entries.length) reported(entries, admit);
          else inUpdate(() => reported(entries, admit));
        });
        report.mock.mockImplementationOnce(async () => {
          throw Error("refused");
        });
        controller.reportRename();
      } else {
        inUpdate(() => {
          if (event === "shutdown") controller.stop();
          if (event === "delete") controller.reportDelete(f.file);
          if (event === "rename") {
            f.file.path = "Folder/moved.md";
            controller.reportRename(f.file);
          }
          if (event === "folder rename") {
            f.file.path = "Folder/moved/note.md";
            controller.reportRename({ path: "Folder/moved" });
          }
        });
      }
      await until(() => checked, "presence and handle closed before the host callback returned");
      assert.equal(controller.isLiveNote(f.note.view), false);
      assert.equal(f.note.text(), YAML + "after during " + BODY);
      if (event !== "ended") {
        await delay(80);
        assert.equal(peer.text!.toString(), BODY, "old room received neither edit");
      }
    } finally {
      controller.stop();
    }
  });
}

test("round 4c a Yjs transaction can end membership before deferred editor cleanup", async (t) => {
  const f = await fixture(t);
  const peer = await f.join(await f.peerClient());
  const handles = t.mock.method(Object.getPrototypeOf(peer) as RoomHandle, "listen");
  f.report();
  await f.live();
  const room = handles.mock.calls[0].this as RoomHandle;
  const close = t.mock.method(room, "close");
  const dispatch = t.mock.method(f.note.cm, "dispatch");
  room.text!.doc!.transact(() => {
    f.rooms.stop();
    assert.equal(close.mock.callCount(), 1);
    assert.equal(f.rooms.isLive(f.note.view), false);
    assert.equal(dispatch.mock.callCount(), 0);
  });
  await Promise.resolve();
  assert.equal(dispatch.mock.callCount(), 1);
});

test("round 4c selection, blur and focus stop publishing before the departed extension is removed", async (t) => {
  const f = await fixture(t);
  f.note.cm.focus();
  f.report();
  await f.live();
  const publish = t.mock.method(f.client.presence, "update");
  const focus = () => {
    f.note.cm.contentDOM.dispatchEvent(new win.FocusEvent("blur"));
    f.note.cm.contentDOM.dispatchEvent(new win.FocusEvent("focus"));
  };
  focus();
  assert.ok(publish.mock.callCount() >= 2, "live focus and blur publish selection");
  f.rooms.stop();
  const count = publish.mock.callCount();
  f.note.cm.dispatch({ selection: { anchor: YAML.length + 1 } });
  focus();
  assert.equal(publish.mock.callCount(), count);
});

test("round 4c a dirty split reported during a read invalidates that admission", async (t) => {
  const f = await fixture(t);
  const split = editor(t, f.file, f.note.text());
  f.leaves.push({ view: split.view, activeTime: 0 });
  const issued = latch(),
    deliver = latch();
  const get = f.client.get.bind(f.client);
  t.mock.method(f.client, "get", async (...args: Parameters<typeof get>) => {
    const reply = await get(...args);
    issued.release();
    await deliver.wait;
    return reply;
  });
  try {
    f.report();
    await issued.wait;
    split.view.dirty = true;
    f.report();
    deliver.release();
    await delay(80);
    assert.equal(f.calls("room_join").length, 0);
    split.view.dirty = false;
    f.report();
    await f.live();
    assert.equal(f.calls("room_join").length, 1);
  } finally {
    deliver.release();
  }
});

test("round 4c deferred cleanup preserves a replacement in the same compartment", async (t) => {
  const f = await fixture(t);
  const installed = t.mock.method(Compartment.prototype, "of");
  f.report();
  await f.live();
  const instance = installed.mock.calls.find(
    ({ this: compartment, arguments: args }) =>
      compartment instanceof Compartment && compartment.get(f.note.cm.state) === args[0],
  );
  assert.ok(instance);
  const mode = instance.this;
  assert.ok(mode instanceof Compartment);
  f.rooms.stop();
  const replacement = EditorView.updateListener.of(() => {});
  f.note.cm.dispatch({ effects: mode.reconfigure(replacement) });
  await Promise.resolve();
  assert.equal(mode.get(f.note.cm.state), replacement);
});

for (const closed of [true, false])
  test("round 5 layout notification " + (closed ? "closes" : "keeps") + " the pane during an editor update", async t => {
    const f = await fixture(t);
    const peer = await f.join(await f.peerClient());
    const { controller } = await attach(t, f);
    t.after(() => controller.stop());
    await until(() => controller.isLiveNote(f.note.view), "bound before layout");
    const remove = t.mock.method(f.client.presence, "leave");
    const trigger = StateEffect.define<null>();
    const { ViewPlugin } = await import("@codemirror/view");
    // Install ahead of the binding so the workspace event occurs before it sees this edit.
    const { Prec } = await import("@codemirror/state");
    let inside: unknown;
    f.note.cm.dispatch({effects: StateEffect.appendConfig.of(Prec.highest(ViewPlugin.define(() => ({
      update(update) {
        if (!update.transactions.some(tr => tr.effects.some(e => e.is(trigger)))) return;
        if (closed) f.leaves.length = 0;
        controller.reportFenceSoon();
        controller.roomViewsChanged();
        inside = { live: controller.isLiveNote(f.note.view), presenceLeaves: remove.mock.callCount() };
      }
    }))))});
    f.note.cm.dispatch({effects: trigger.of(null), changes: {from: YAML.length, insert: "first "}});
    f.note.cm.dispatch({changes: {from: YAML.length, insert: "second "}});
    await delay(70);
    if (closed) await until(() => f.calls("room_leave").length === 1, "conditional close sent its final checkpoint");
    const record = closed ? (await f.client.get(f.record.id,{include:{body:true}})).body : null;
    assert.deepEqual({ inside, peer: peer.text!.toString(), pane: f.note.text(), record },
      { inside: { live: !closed, presenceLeaves: Number(closed) }, peer: (closed ? "" : "second first ") + BODY,
        pane: YAML+"second first "+BODY, record:closed ? BODY : null });
  });

for (const stage of ["first read", "join", "final read"])
  for (const admit of [true, false])
    test("round 5 dirty split during " + stage + " with " + (admit ? "admission" : "claims refresh"), async t => {
      const f = await fixture(t);
      const split = editor(t, f.file, f.note.text());
      f.leaves.push({view: split.view, activeTime: 0});
      const held = latch(), release = latch();
      let reads = 0;
      f.wire.mock.mockImplementation(async (...args) => {
        const result = await f.request(...args);
        if ((args[0] === "get" && ++reads === (stage === "first read" ? 1 : stage === "final read" ? 2 : -1)) ||
            (args[0] === "room_join" && stage === "join")) {
          held.release(); await release.wait;
        }
        return result;
      });
      try {
        f.report(); await held.wait;
        split.cm.dispatch({changes: { from: YAML.length, insert: "unsaved in split " }});
        const entries = f.fence.report();
        assert.equal(entries[0].dirty, true);
        f.rooms.reported(entries, admit);
        release.release(); await delay(170);
        assert.deepEqual({bound:f.rooms.isLive(f.note.view), entries:f.fence.report(), presence:f.calls("presence_join").length},
          {bound:false, entries, presence:0}, "the second pane still contains unsaved text");
        split.cm.dispatch({ changes: {from: 0, to: split.cm.state.doc.length, insert: f.note.text()} });
        split.save(); f.report(); await f.live();
      } finally { release.release(); }
    });

for (const source of ["editor identity", "incompatible peer text"])
  test("round 5 stops membership immediately when the binding detects " + source, async t => {
    const f = await fixture(t, {}, source === "editor identity" ? BODY : "", source === "editor identity" ? YAML : "---\na: 1\n---");
    const peer = await f.join(await f.peerClient());
    const listen = t.mock.method(Object.getPrototypeOf(peer) as RoomHandle, "listen");
    f.report(); await f.live();
    const handle = listen.mock.calls[0].this as RoomHandle;
    const close = t.mock.method(handle, "close"), leave = t.mock.method(f.client.presence, "leave");
    if (source === "editor identity") {
      f.note.view.file = { path:"Folder/other.md" };
      f.note.cm.dispatch({changes:{from:0, insert:"next note "}});
    } else {
      handle.text!.doc!.transact(() => handle.text!.insert(0, "new body"), {});
    }
    const immediate = { close:close.mock.callCount(), leave:leave.mock.callCount(), live:f.rooms.isLive(f.note.view) };
    await Promise.resolve();
    assert.deepEqual({immediate, later:[close.mock.callCount(),leave.mock.callCount()]},
      {immediate:{close:1, leave:1, live:false}, later:[1,1]});
  });

test("round 5 a confirmation after a refused initial report admits a clean pane", async t => {
  const f = await fixture(t);
  const {controller, reports} = await attach(t, f, undefined, async () => { throw Error("first claim refused"); });
  t.after(() => controller.stop());
  const before = controller.snapshot.live?.confirmedThrough;
  f.replica.editElsewhere(f.record.id, {frontmatter: {topic: "changed"}});
  await until(() => controller.snapshot.live?.confirmedThrough !== before, "confirmation reached the controller");
  await delay(450);
  const afterConfirmation = {reports: reports.length, live:controller.isLiveNote(f.note.view)};
  controller.reportFenceSoon();
  await until(() => controller.isLiveNote(f.note.view), "unchanged pane admits after a later layout");
  assert.deepEqual(afterConfirmation, {reports:2,live:true});
});

for (const event of ["focus notification", "no editor event", "typing before live"])
  test("round 5 clean SDK replacement with " + event, async t => {
    const f = await fixture(t);
    // Learn the handle type on a different record so this note has a single writer on reset.
    const otherRecord = f.replica.seed({path:"other.md",body:"other"});
    const other = await f.join(await f.peerClient(), otherRecord.id);
    const prototype = Object.getPrototypeOf(other) as RoomHandle;
    const listen = prototype.listen;
    const reset: { replacement?: RoomHandle["text"] } = {};
    let original: RoomHandle["text"], outgoing: RoomHandle | undefined;
    t.mock.method(prototype, "listen", function(this: RoomHandle, ev: Parameters<typeof listen>[0]) {
      outgoing = this;
      return listen.call(this, {...ev, changed: () => {
        ev.changed();
        if (original && !reset.replacement && this.text && this.text !== original) {
          reset.replacement = this.text;
          if (event !== "no editor event") f.note.cm.contentDOM.dispatchEvent(new win.FocusEvent("focus"));
          if (event === "typing before live") f.note.cm.dispatch({ changes: { from: YAML.length, insert: "mine " } });
        }
      }});
    });
    f.report(); await f.live();
    original = outgoing!.text;
    f.replica.editElsewhere(f.record.id, {body:"replacement"}, {snapshot:true});
    await until(() => !!reset.replacement, "SDK reported the replacement");
    await delay(90);
    assert.deepEqual({live:f.rooms.isLive(f.note.view), pane:f.note.text(), leaves:f.calls("room_leave").length},
      event === "typing before live" ? {live:false, pane:YAML+"mine "+BODY, leaves:1} :
        {live:true, pane:YAML+"replacement", leaves:0});
    assert.equal(reset.replacement?.toString(), "replacement");
    assert.equal((await f.client.get(f.record.id, {include:{body:true}})).body, "replacement");
  });

for (const reused of [false, true])
  test("round 5 a peer moves their cursor after the pane " + (reused ? "changes file" : "keeps the file"), async t => {
    const f = await fixture(t);
    const other = await f.peerClient();
    const peer = await f.join(other);
    const Y = await import("yjs");
    const position = Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(peer.text!, 2));
    f.report(); await f.live();
    let decorations = 0;
    f.note.cm.dispatch({ effects: StateEffect.appendConfig.of(EditorView.updateListener.of(update => {
      if (update.transactions.some(tr => tr.effects.some(effect => effect.is(showRoomPeers)))) decorations++;
    })) });
    if (reused) f.note.view.file = {path:"Folder/another.md"};
    await other.presence.join(f.record.id, {selection:{anchor:position,head:position}});
    await delay(100);
    const drawn = !!peerCaret(f.note.cm, "");
    f.rooms.viewsChanged(); await delay(20);
    assert.deepEqual({drawn, dispatched:decorations>0, remains:!!peerCaret(f.note.cm, "")},
      {drawn:!reused, dispatched:!reused, remains:!reused});
  });

for (const childrenFirst of [true,false])
  test("round 5 a folder rename when child file paths change " + (childrenFirst ? "before" : "after") + " the vault event", async t => {
    const f = await fixture(t);
    f.file.path = "Folder/old/note.md";
    f.replica.renameElsewhere(f.record.id,"old/note.md");
    const peer = await f.join(await f.peerClient());
    const {controller,report} = await attach(t,f);
    const ack = latch();
    try {
      await until(() => controller.isLiveNote(f.note.view), "live before folder move");
      const callbacks = new Map<string, (file:unknown, oldPath:string) => void>();
      const plugin = new MdbasePlugin({vault:{on:(name:string,callback:(file:unknown, oldPath:string)=>void) => {
        callbacks.set(name,callback); return {};
      }}} as never, {} as never);
      Object.assign(plugin,{syncController:controller,registerEvent:()=>{},onVaultFolderChange:()=>{}});
      plugin["registerVaultEvents"]();
      const {TFolder} = await import("obsidian");
      const folder = Object.assign(Object.create(TFolder.prototype),{path:"Folder/new"});
      report.mock.mockImplementation(async () => ack.wait);
      if (childrenFirst) f.file.path="Folder/new/note.md";
      callbacks.get("rename")!(folder,"Folder/old");
      const live = controller.isLiveNote(f.note.view);
      f.note.cm.dispatch({changes:{from:YAML.length,insert:"moved "}});
      if (!childrenFirst) f.file.path="Folder/new/note.md";
      await delay(80);
      assert.deepEqual({live, peer:peer.text!.toString()}, {live:false,peer:BODY});
    } finally {ack.release(); controller.stop();}
  });

test("round 5 controller acknowledges dirty and then clean while a split still has unsaved text", async t => {
  const f = await fixture(t);
  const split = editor(t,f.file,f.note.text());
  f.leaves.push({view:split.view,activeTime:0});
  const pending=latch(), deliver=latch();
  f.wire.mock.mockImplementation(async (...args) => {
    const result = await f.request(...args);
    if (args[0]==="room_join") {pending.release(); await deliver.wait;}
    return result;
  });
  const {controller,reports} = await attach(t,f);
  try {
    await pending.wait;
    split.cm.dispatch({changes:{from:YAML.length,insert:"unsaved "}});
    controller.reportFenceSoon();
    controller.roomViewsChanged();
    await until(() => reports.length===2 && reports[1][0].dirty, "controller sent the dirty report");
    deliver.release();
    await delay(75);
    controller.reportFenceSoon(false);
    await until(() => reports.length>=3, "next claim sent");
    assert.deepEqual({live:controller.isLiveNote(f.note.view),dirty:reports.at(-1)![0].dirty,split:split.text()},
      {live:false,dirty:true,split:YAML+"unsaved "+BODY});
  } finally { deliver.release(); controller.stop(); }
});


// Use a separate record to observe the plugin handle without introducing another
// writer into the note. Only the transition inside the callback is controlled.
async function observeRoomChanges(t: TestContext, f: Awaited<ReturnType<typeof fixture>>) {
  const other = f.replica.seed({path:"prototype.md", body:"other"});
  const sample = await f.join(await f.peerClient(), other.id);
  const proto = Object.getPrototypeOf(sample) as RoomHandle;
  const listen = proto.listen;
  let handle!: RoomHandle;
  let notify!: () => void;
  let during: (() => void) | undefined;
  t.mock.method(proto, "listen", function(this: RoomHandle, ev: Parameters<typeof listen>[0]) {
    handle = this;
    notify = ev.changed;
    listen.call(this, {...ev, changed() { ev.changed(); during?.(); }});
  });
  return {get handle() {return handle;}, changed() {notify();}, onChange(fn: () => void) {during=fn;}};
}

for (const event of ["layout", "editor-change"]) {
  test("round 6 a clean snapshot survives focus then " + event, async t => {
    const f = await fixture(t);
    const hook = await observeRoomChanges(t, f);
    const { controller } = await attach(t, f);
    t.after(() => controller.stop());
    await until(() => controller.isLiveNote(f.note.view), "initial membership");
    const original = hook.handle.text;
    const close = t.mock.method(hook.handle, "close");
    hook.onChange(() => {
      if (hook.handle.text === original) return;
      f.note.cm.contentDOM.dispatchEvent(new win.FocusEvent("focus"));
      // Both workspace events call the same handler, even without a document edit.
      controller.reportFenceSoon();
      controller.roomViewsChanged();
    });
    f.replica.editElsewhere(f.record.id, { body: "replacement" }, { snapshot: true });
    await until(() => f.note.text() === YAML + "replacement", "latest room text shown");
    assert.equal(close.mock.callCount(), 0);
    assert.ok(controller.isLiveNote(f.note.view));
  });
}

test("round 6 a suspended binding resumes the same text after an unchanged layout", async t => {
  const f = await fixture(t);
  const hook = await observeRoomChanges(t, f);
  f.report(); await f.live();
  let status: RoomHandle["status"] = "moving";
  t.mock.getter(hook.handle, "status", () => status);
  const close = t.mock.method(hook.handle, "close");
  hook.changed();
  f.note.cm.contentDOM.dispatchEvent(new win.FocusEvent("focus"));
  status = "live";
  hook.changed();
  f.rooms.viewsChanged();
  await Promise.resolve();
  f.note.cm.dispatch({changes: {from: YAML.length, insert: "again "}});
  assert.equal(close.mock.callCount(), 0);
  assert.equal(hook.handle.text!.toString(), "again " + BODY);
});

test("round 6 cursor arrives between a real snapshot and replacement binding", async t => {
  const f = await fixture(t);
  const hook = await observeRoomChanges(t,f);
  const sub = t.mock.method(f.client.presence,"subscribe");
  f.report(); await f.live();
  const push = sub.mock.calls[0].arguments[1];
  const old = hook.handle.text!;
  const Y = await import("yjs");
  const pos = Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(old,2));
  const peer = {session:new Uint8Array([7]),account:"u",app:"Reader",lastSeen:0,state:{selection:{anchor:pos,head:pos}}};
  let observed: {claimed:boolean;dispatched:number;caret:boolean} | undefined;
  hook.onChange(() => {
    if (observed || !hook.handle.text || hook.handle.text === old) return;
    const dispatch=t.mock.method(f.note.cm,"dispatch");
    const claimed = f.rooms.isLive(f.note.view);
    push([peer]);
    observed={claimed,dispatched:dispatch.mock.callCount(),caret:!!peerCaret(f.note.cm, "Reader")};
    dispatch.mock.restore();
  });
  f.replica.editElsewhere(f.record.id,{body:"replacement"},{snapshot:true});
  await until(() => !!observed && f.note.text() === YAML+"replacement","new document mounted");
  assert.deepEqual(observed,{claimed:false,dispatched:0,caret:false});
});

test("round 6 mounting the same clean pane repeatedly emits a layout event", async t => {
  const f = await fixture(t);
  const pause = latch();
  const {controller} = await attach(t,f,undefined,() => pause.wait);
  t.after(() => controller.stop());
  let layouts=0;
  f.note.cm.dispatch({effects:StateEffect.appendConfig.of(EditorState.transactionExtender.of(tr => {
    if (tr.annotation(Transaction.remote) && tr.reconfigured) {
      layouts++; controller.reportFenceSoon(); controller.roomViewsChanged();
    }
    return null;
  }))});
  pause.release();
  await until(() => layouts>0,"first installation triggered layout");
  await delay(1100);
  assert.deepEqual({live:controller.isLiveNote(f.note.view), joins:f.calls("room_join").length,
    layouts,leaves:f.calls("room_leave").length,pane:f.note.text()},
    {live:true,joins:1,layouts:1,leaves:0,pane:YAML+BODY});
});

for(const move of ["rename before child paths","rename after child paths","move outside collection","delete folder"])
  test("round 6 nested folder and prefix sibling on "+move, async t=>{
    const f=await fixture(t);
    f.file.path="Folder/a/nested/note.md";
    f.replica.renameElsewhere(f.record.id,"a/nested/note.md");
    const sibling=f.replica.seed({path:"ab/nested/note.md",body:"sibling"});
    const s=editor(t,{path:"Folder/ab/nested/note.md"},YAML+"sibling");
    f.leaves.push({view:s.view,activeTime:1});
    const p=await f.peerClient(), peer=await f.join(p), other=await f.join(p,sibling.id);
    const {controller}=await attach(t,f);
    t.after(()=>controller.stop());
    await until(()=>controller.isLiveNote(f.note.view)&&controller.isLiveNote(s.view),"both live");
    const target=move==="move outside collection"?"Elsewhere/a":"Folder/abc";
    if(move==="rename after child paths"||move==="move outside collection") f.file.path=target+"/nested/note.md";
    if(move==="delete folder") controller.reportDelete({path:"Folder/a"});
    else controller.reportRename({path:target},"Folder/a");
    assert.equal(controller.isLiveNote(f.note.view),false);
    assert.equal(controller.isLiveNote(s.view),true);
    f.note.cm.dispatch({changes:{from:YAML.length,insert:"local "}});
    s.cm.dispatch({changes:{from:YAML.length,insert:"same "}});
    await until(()=>other.text?.toString()==="same sibling","sibling still broadcasts");
    assert.equal(peer.text!.toString(),BODY);
  });

for (const when of ["volume recovers","volume becomes read-only","volume becomes read-only during the first read"])
  test("round 6 a layout uses current storage status when "+when,async t=>{
    // Give the in-memory replica a volume incident switch. All status messages,
    // including the handshake and later pushes, use the SDK's real wire codec.
    const proto=MemoryReplica.prototype as unknown as {status(): MdbaseClient["status"]};
    const status=proto.status;
    let readOnly=when==="volume recovers";
    t.mock.method(proto,"status",function(this:MemoryReplica){
      return {...status.call(this),incidents:readOnly?[{kind:"read_only" as const}]:[]};
    });
    const f=await fixture(t);
    const initial=readOnly;
    if(when==="volume becomes read-only") f.note.view.getMode=()=>"preview";
    const gate=latch(), began=latch();
    if(when.endsWith("first read")) {
      const get=f.client.get.bind(f.client);
      t.mock.method(f.client,"get",async(...args:Parameters<typeof get>)=>{
        const result=await get(...args);began.release();await gate.wait;return result;
      });
    }
    const {controller,reports}=await attach(t,f);
    t.after(()=>controller.stop());
    if(when.endsWith("first read")) await began.wait;
    else await delay(50);
    assert.equal(f.calls("room_join").length,0);
    readOnly=!readOnly;
    // The replica double has no volume write policy. Record the attempted
    // join and decline it when the volume is read-only.
    f.wire.mock.mockImplementation(async(...args)=>{
      if(args[0]==="room_join" && readOnly) throw Error("read-only test volume");
      return f.request(...args);
    });
    (f.replica as unknown as {pushStatus():void}).pushStatus();
    try{
      await until(()=>controller.snapshot.live?.incidents.some(i=>i.kind==="read_only")===readOnly,"current incident delivered");
      assert.equal(f.client.hello.status.incidents.some(i=>i.kind==="read_only"),initial);
      if(!when.endsWith("first read")){
        f.note.view.getMode=()=>"source";
        const count=reports.length;
        controller.reportFenceSoon();controller.roomViewsChanged();
        await until(()=>reports.length>count,"independent layout claim");
      }
      gate.release();
      await delay(150);
      assert.deepEqual({incident:f.client.status.incidents.some(i=>i.kind==="read_only"),live:controller.isLiveNote(f.note.view),
        joins:f.calls("room_join").length},{incident:readOnly,live:!readOnly,joins:Number(!readOnly)});
    }finally{gate.release();}
  });

for (const nested of [true,false])
  test("round 6 replacement after "+(nested?"synchronous":"deferred")+" editor autoformat", async t=>{
    const f=await fixture(t);
    const hook=await observeRoomChanges(t,f);
    const typing=StateEffect.define<null>();
    let formatted=false;
    f.note.cm.dispatch({effects:StateEffect.appendConfig.of(EditorView.updateListener.of(u=>{
      if(!u.transactions.some(tr=>tr.effects.some(e=>e.is(typing))))return;
      const format=()=>{f.note.cm.dispatch({changes:{from:f.note.cm.state.doc.length,insert:"!"}});formatted=true;};
      if(nested)format();else queueMicrotask(format);
    }))});
    f.report();await f.live();
    f.note.cm.dispatch({effects:typing.of(null),changes:{from:YAML.length,insert:"local "}});
    await until(()=>formatted,"formatter finished");
    assert.equal(hook.handle.text!.toString(),"local "+BODY+"!");
    await hook.handle.flush();
    await until(()=>f.replica.allRecords[0].body==="local "+BODY+"!" && hook.handle.saved,"local edit and punctuation confirmed");
    f.note.save();
    const close=t.mock.method(hook.handle,"close");
    f.replica.editElsewhere(f.record.id,{body:"replacement"},{snapshot:true});
    await until(()=>close.mock.callCount()>0 || f.note.text()===YAML+"replacement","processed snapshot");
    assert.deepEqual({pane:f.note.text(),closed:close.mock.callCount(),live:f.rooms.isLive(f.note.view),record:f.replica.allRecords[0].body},
      {pane:YAML+"replacement",closed:0,live:true,record:"replacement"});
  });

for(const keep of [true,false])
  test("round 6 incoming presence sees that its pane "+(keep?"still shows":"has stopped showing")+" the note",async t=>{
    const f=await fixture(t);
    const other=await f.peerClient();
    const peer=await f.join(other);
    const handles=t.mock.method(Object.getPrototypeOf(peer) as RoomHandle,"listen");
    const watch=f.client.presence.subscribe.bind(f.client.presence);
    let notifications=0, watching=0;
    t.mock.method(f.client.presence,"subscribe",(id:string,fn:(peers:Peer[])=>void)=>{
      watching++;
      const off=watch(id,(peers:Peer[])=>{fn(peers);notifications++;});
      return ()=>{watching--;off();};
    });
    f.report();await f.live();
    const close=t.mock.method(handles.mock.calls[0].this as RoomHandle,"close");
    const leave=t.mock.method(f.client.presence,"leave");
    const pos=(await import("yjs")).createRelativePositionFromTypeIndex(peer.text!,1);
    const json=(await import("yjs")).relativePositionToJSON(pos);
    if(!keep) f.note.view.file={path:"Folder/another.md"};
    const before=notifications;
    await other.presence.join(f.record.id,{selection:{anchor:json,head:json}});
    await until(()=>notifications>before,"peer state delivered to the plugin");
    const observed={active:f.rooms.isLive(f.note.view),closed:close.mock.callCount(),watching,leave:leave.mock.callCount(),
      caret:!!peerCaret(f.note.cm, "")};
    // Ordinary later reconciliation establishes whether the delivery itself closed the handle.
    f.rooms.viewsChanged();
    assert.deepEqual({onDelivery:observed,eventualCloses:close.mock.callCount()},
      {onDelivery:{active:keep,closed:Number(!keep),watching:Number(keep),leave:Number(!keep),caret:keep},eventualCloses:Number(!keep)});
  });

for(const change of ["same position", "advances", "retreats", ...markers.map(m=>"advances without "+m)])
  test("round 6 first report was refused and the confirmed position "+change,async t=>{
    const f=await fixture(t);
    const missing=change.startsWith("advances without ")?change.slice("advances without ".length):undefined;
    const {controller,reports}=await attach(t,f,missing,async()=>{throw Error("first report refused");});
    t.after(()=>controller.stop());
    const base=f.client.status.confirmedThrough;
    assert.ok(base>0,"there is a previous position");
    const delta=change==="same position"?0:change==="retreats"?-1:1;
    const replica=f.replica as unknown as {status():MdbaseClient["status"];pushStatus():void};
    const status=replica.status.bind(replica);
    t.mock.method(replica,"status",()=>({...status(),headKnown:base+1,confirmedThrough:base+delta,
      incidents:delta<0?[{kind:"log_regressed" as const}]:[]}));
    replica.pushStatus();
    await until(()=>controller.snapshot.live?.headKnown===base+1,"new status delivered");
    await delay(480);
    const admit=delta>0 && !missing;
    assert.deepEqual({reports:reports.length,roomRequests:f.calls("room_join").length},
      {reports:admit?2:1,roomRequests:admit?1:0});
  });

for (const ending of ["view destroyed", "ordinary leave", "replacement then leave"]) {
  test("round 6 binding destruction closes its room once: " + ending, async t => {
    const f = await fixture(t);
    const hook = await observeRoomChanges(t, f);
    f.report(); await f.live();
    const close = t.mock.method(hook.handle, "close");
    const presenceLeave = t.mock.method(f.client.presence, "leave");
    if (ending === "replacement then leave") {
      f.replica.editElsewhere(f.record.id, { body: "replacement" }, { snapshot: true });
      await until(() => f.note.text() === YAML + "replacement", "new text bound");
      assert.ok(f.rooms.isLive(f.note.view));
      assert.equal(close.mock.callCount(), 0);
    }
    if (ending === "view destroyed") f.note.cm.destroy();
    else f.rooms.stop();
    assert.equal(close.mock.callCount(), 1);
    assert.equal(presenceLeave.mock.callCount(), 1);
    assert.equal(f.rooms.isLive(f.note.view), false);
    await until(() => f.calls("room_leave").length === 1, "one leave sent");
    assert.equal(close.mock.callCount(), 1, "extension cleanup left the handle alone");
    assert.equal(presenceLeave.mock.callCount(), 1);
  });
}

test("round 4c edits are disconnected before the Yjs guard and room are released", async (t) => {
  const f = await fixture(t);
  const peer = await f.join(await f.peerClient());
  const handles = t.mock.method(Object.getPrototypeOf(peer) as RoomHandle, "listen");
  f.report();
  await f.live();
  const handle = handles.mock.calls[0].this as RoomHandle;
  const text = handle.text!,
    doc = text.doc!;
  const off = doc.off.bind(doc);
  let inspected = false;
  t.mock.method(doc, "off", (...args: Parameters<typeof off>) => {
    if (args[0] === "beforeObserverCalls") {
      assert.equal(f.rooms.isLive(f.note.view), false);
      assert.equal(handle.status, "live");
      f.note.cm.dispatch({ changes: { from: YAML.length, insert: "after cutoff " } });
      inspected = true;
    }
    off(...args);
  });
  f.rooms.stop();
  assert.ok(inspected);
  assert.equal(f.note.text(), YAML + "after cutoff " + BODY);
  assert.equal(text.toString(), BODY);
});

test("a daemon link rebinds the same pane and both moved cursors resolve after a checkpoint", async t => {
  const f = await fixture(t);
  const { controller } = await attach(t, f);
  t.after(() => controller.stop());
  const other = await f.peerClient();
  const peer = await f.join(other);
  const y = await import("yjs");
  let seen: Peer[] = [];
  t.after(other.presence.subscribe(f.record.id, peers => { seen = peers; }));
  await until(() => controller.isLiveNote(f.note.view), "first binding");
  await other.presence.join(f.record.id, { selection: null });

  const move = async (index: number) => {
    f.note.cm.focus();
    f.note.cm.dispatch({ selection: { anchor: YAML.length + index } });
    const at = y.relativePositionToJSON(y.createRelativePositionFromTypeIndex(peer.text!, index + 1));
    other.presence.update(f.record.id, { selection: { anchor: at, head: at } });
    await until(() => {
      const caret = peerCaret(f.note.cm, "");
      const head = (seen[0]?.state as { selection?: { head: object } })?.selection?.head;
      const incoming = head && y.createAbsolutePositionFromRelativePosition(y.createRelativePositionFromJSON(head), peer.text!.doc!);
      return !!caret && f.note.cm.posAtDOM(caret) === YAML.length + index + 1 &&
        incoming?.type === peer.text && incoming?.index === index;
    }, "both selections resolved in the visible body");
  };

  peer.text!.insert(0, "new ");
  await until(() => f.note.text() === YAML + "new " + BODY, "edit reached pane");
  await peer.flush();
  f.note.save();
  await move(1);
  f.session.close(); // B stays in its original room while A gets a new session.
  assert.equal(controller.isLiveNote(f.note.view), false);
  await until(() => controller.isLiveNote(f.note.view), "same pane rebound");
  await move(3);
});
