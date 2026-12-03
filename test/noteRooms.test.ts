import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { history, undo } from "@codemirror/commands";
import { StateEffect, Text, Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { roomBinding, showRoomPeers } from "@mdbase-dev/ui/room";
import { joinRoom, type RoomHandle } from "@mdbase-dev/sdk/room";
import { MemoryReplica, type MemoryReplicaOptions } from "@mdbase-dev/sdk/testing";
import type { MdbaseClient, Peer } from "@mdbase-dev/sdk/thin-client";
import * as sdk from "@mdbase-dev/sdk/thin-client";
import { bodyFrom, NoteRooms, roomCursors } from "../src/sync/noteRooms";
import { EditorFence, hashText, type FenceEntry, type MarkdownViewLike } from "../src/sync/editorFence";
import MdbasePlugin from "../main";
import { SyncController } from "../src/sync/controller";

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
async function fixture(t: TestContext, options: MemoryReplicaOptions = {}, body = BODY, head = YAML) {
  const replica = new MemoryReplica({ confirmDelayMs: 0, features: markers, ...options });
  const record = replica.seed({ path: "note.md", body });
  const connector = replica.connector();
  const client = await sdk.connect({ connector, app: { name: "Obsidian", version: "test" }, features: markers, reconnect: { minDelayMs: 10, maxDelayMs: 15 } });
  // Start ledger restoration exactly as the controller does on capability admission.
  await until(() => client.ledger.getSnapshot().restored, "restored device ledger");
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
  f.replica.editElsewhere(f.record.id, { body: BODY + " mine" });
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
    await until(() => f.calls("room_join").length > 0, "replica asked to admit note");
    await delay(30);
    assert.ok(!f.rooms.isLive(f.note.view));
    assert.equal(f.calls("presence_join").length, 0);
    f.note.cm.dispatch({ changes: { from: 0, insert: "+" } });
    assert.equal(f.note.text(), "+" + body);
    assert.equal(f.calls("submit").length, 0);
  });
}

test("split replay, cursor handoff, and fence use one editor", async t => {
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
  // Move focus before the follower receives a remote transaction from a.
  peer.text!.insert(0, "peer ");
  await until(() => a.text().includes("peer "), "peer edit in bound pane");
  b.cm.focus();
  f.rooms.viewsChanged(b.cm);
  await until(() => f.rooms.isLive(b.view), "focus handoff after replay");
  assert.equal(f.rooms.isLive(b.view), true);
  assert.equal(f.rooms.isLive(a.view), false);
  b.cm.dispatch({ changes: { from: YAML.length, insert: "b" } });
  await until(() => peer.text?.toString() === "bpeer a" + BODY && a.text() === b.text(), "second replay");
  assert.equal(edits, 3);
  assert.equal(f.calls("room_join").length, 1);

  b.save();
  a.view.dirty = true;
  assert.deepEqual(f.fence.report(), [{ path: "note.md", dirty: false, buffer: hashText(b.text()) }]);
  const before = b.text();
  const change = { path: "note.md", base: hashText(before), edits: [[4, 4, "x"]] as [number, number, string][], expected: hashText(before.slice(0, 4) + "x" + before.slice(4)) };
  assert.deepEqual(f.fence.apply(change), { outcome: "applied" });
  assert.equal(b.text()[4], "x");
  assert.equal(a.text(), before, "fence used only the bound editor before replay");
  assert.equal(f.fence.report()[0].buffer, hashText(b.text()), "report hashes the bound pane before replay");
  await until(() => a.text() === b.text(), "fence replay");
  assert.equal(edits, 3, "frontmatter-only apply stayed outside the room");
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
  const caret = () => f.note.cm.dom.querySelector<HTMLElement>(".cm-roomCaret");
  await until(() => !!caret(), "visible remote caret");
  assert.equal(caret()!.textContent, "", "no name is vouched for by MemoryReplica");
  assert.ok(caret()!.querySelector(".cm-roomCaretName:empty"), "UI 0.7.7 emits an empty label element");
  assert.match(caret()!.style.getPropertyValue("--room-peer"), /^#[\da-f]{6}$/);
  f.note.cm.dispatch({ selection: { anchor: 1 } });
  await until(() => selection() === null, "YAML selection cleared");
  await other.presence.leave(f.record.id);
  await until(() => !caret(), "departed peer removed");

  // MemoryReplica omits app/account metadata. Draw the real SDK selection
  // with the two possible vouches from a daemon.
  const peer = await f.join(other);
  const plain = new EditorView({ doc: BODY, extensions: [roomBinding(peer.text!)], parent: document.body });
  t.after(() => plain.destroy());
  for (const app of ["Editor", undefined]) {
    const input = { session: new Uint8Array([2, 255]), account: "account", app,
      state: { selection: selected, name: "forged", color: "pink" }, lastSeen: 0 };
    const cursors = roomCursors([input]);
    assert.equal(cursors[0].key, "02ff");
    plain.dispatch({ effects: showRoomPeers.of(cursors) });
    const rendered = plain.dom.querySelector<HTMLElement>(".cm-roomCaret")!;
    assert.equal(rendered.textContent, app ?? "");
    assert.equal(rendered.style.getPropertyValue("--room-peer"), "#7451a6");
  }
});

for (const reason of ["reading", "external rename", "external delete", "stop", "claim lost"]) {
  test(reason + " flushes before leaving; ordinary fence reporting resumes", async t => {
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
async function attach(t: TestContext, f: Awaited<ReturnType<typeof fixture>>, missing?: string) {
  const reports: FenceEntry[][] = [];
  const report = t.mock.method(f.client, "reportFence", async (entries: FenceEntry[]) => { reports.push(entries); });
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

test("rename reports immediately, reconnect reclaims the note and keeps its binding, failed reports release it", async t => {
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
    assert.ok(controller.isLiveNote(f.note.view));
    assert.equal(reports.at(-1)?.[0].path, "moved.md");
    const peer = await f.join(await f.peerClient());
    f.note.cm.dispatch({ changes: { from: YAML.length, insert: "back " } });
    await until(() => peer.text?.toString() === "back " + BODY, "same binding on new connection");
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

test("ineligible views never join", async t => {
  const f = await fixture(t);
  f.note.view.getMode = () => "preview";
  // Canvas cards and embeds aren't workspace Markdown leaves, even with a CM editor.
  const embedded = editor(t, f.file, f.note.text());
  f.report();
  await delay(30);
  f.rooms.viewsChanged(embedded.cm);
  assert.equal(f.calls("room_join").length, 0);
});

for (const typed of [true, false]) test("SDK moves documents with " + (typed ? "typing while detached" : "unchanged buffer"), async t => {
  const f = await fixture(t);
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
    f.replica.editElsewhere(f.record.id, { body: BODY + " first outside" });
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

test("orderly leave waits for confirmation and closes after four seconds when confirmation stalls", async t => {
  const f = await fixture(t, { confirmDelayMs: null });
  f.report(); await f.live();
  f.note.cm.dispatch({ changes: { from: f.note.cm.state.doc.length, insert: " pending" } });
  f.note.view.getMode = () => "preview";
  f.rooms.viewsChanged();
  assert.equal(f.rooms.isLive(f.note.view), false);
  await until(() => f.calls("submit").length > 0, "flush requested a real checkpoint");
  await delay(75);
  assert.equal(f.calls("room_leave").length, 0, "flush waits for confirmation");
  await until(() => f.calls("room_leave").length === 1, "bounded leave", 4200);
  assert.equal(f.note.text(), YAML + BODY + " pending");
  f.replica.confirmAll();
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

for (const duration of ["brief", "long"]) test(duration + " outage preserves typing exactly once", async t => {
  const f = await fixture(t);
  const { controller, reports } = await attach(t, f);
  const wire = t.mock.method(sdk.Session.prototype, "request");
  const calls = (method: string) => wire.mock.calls.filter(c => c.arguments[0] === method);
  try {
    await until(() => controller.isLiveNote(f.note.view), "initial room");
    const reconnect = await interruptLink(t, f);
    assert.equal(controller.isLiveNote(f.note.view), true, "grace keeps the binding");
    f.note.cm.dispatch({ changes: { from: f.note.cm.state.doc.length, insert: " offline" } });
    f.note.save();
    const body = BODY + " offline";
    const count = reports.length;
    if (duration === "brief") {
      reconnect();
      await until(() => reports.length > count, "new connection reported its fence");
      const peer = await f.join(await f.peerClient());
      await until(() => peer.text?.toString() === body, "peer received offline typing once");
      await delay(3100);
      assert.ok(controller.isLiveNote(f.note.view), "reconnect cancelled the original grace timer");
    } else {
      await until(() => !controller.isLiveNote(f.note.view), "grace released room", 3500);
      assert.equal(f.note.text(), YAML + body);
      reconnect();
      await until(() => reports.length > count, "fence reclaimed after long outage");
      await delay(50);
      assert.equal(controller.isLiveNote(f.note.view), false, "file capture needed");
      for (const method of ["room_join", "room_send", "submit"]) assert.equal(calls(method).length, 0, method);
      f.replica.editElsewhere(f.record.id, { body }); // Daemon's ordinary file capture.
      controller.afterSave();
      await until(() => controller.isLiveNote(f.note.view), "fresh admission after capture");
      assert.equal(calls("room_join").length, 1);
      assert.equal(f.note.text(), YAML + body);
    }
  } finally { controller.stop(); }
});

test("unload cancels a reconnect timer and terminal close detaches immediately", async t => {
  for (const unload of [true, false]) {
    const f = await fixture(t);
    const { controller } = await attach(t, f);
    await until(() => controller.isLiveNote(f.note.view), "initial room");
    const timer = t.mock.method(window, "setTimeout");
    const clear = t.mock.method(window, "clearTimeout");
    const reconnect = await interruptLink(t, f);
    const grace = timer.mock.calls.find(c => c.arguments[1] === 3000);
    assert.ok(grace);
    if (unload) controller.stop();
    else f.client.close();
    assert.equal(controller.isLiveNote(f.note.view), false);
    assert.ok(clear.mock.calls.some(c => c.arguments[0] === grace.result));
    reconnect();
    controller.stop();
    timer.mock.restore(); clear.mock.restore();
  }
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

test("plugin unload keeps the SDK client alive through the final checkpoint", async t => {
  const f = await fixture(t, { confirmDelayMs: null });
  const { controller } = await attach(t, f);
  await until(() => controller.isLiveNote(f.note.view), "attached");
  f.note.cm.dispatch({ changes: { from: f.note.cm.state.doc.length, insert: " last" } });
  controller.stop();
  assert.equal(controller.isLiveNote(f.note.view), false, "Obsidian unload proceeds immediately");
  await until(() => f.calls("submit").length === 1, "final checkpoint pending");
  assert.equal(f.client.link, "open", "connection retained for flush");
  f.replica.confirmAll();
  await until(() => f.client.link === "closed", "client closed after flush");
  assert.equal(f.replica.allRecords[0].body, BODY + " last");
});
