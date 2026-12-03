import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Doc } from "yjs";
import { JSDOM } from "jsdom";
import { history, undo } from "@codemirror/commands";
import { EditorState, StateEffect, Text, Transaction } from "@codemirror/state";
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

// Observe confirmed room entries and the replica's accepted leave. Tests drive
// file saves and fence acknowledgements independently of the editor buffer.
function fileRule(t: TestContext, f: Awaited<ReturnType<typeof fixture>>) {
  const rule = new RoomFileRule("note.md", f.note.text(), f.replica.allRecords[0].body,
    () => f.replica.allRecords[0].body, body => f.replica.editElsewhere(f.record.id, { body }),
    () => f.replica.hold(f.record.id));
  t.after(f.session.onPush("room_entry", payload => {
    const body = payload instanceof Map ? (payload as Map<unknown, unknown>).get(3) : undefined;
    rule.confirmed(typeof body === "string" ? body : f.replica.allRecords[0].body);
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
  assert.equal(caret()!.querySelector(".cm-roomCaretName"), null);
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
    rule.reported([]);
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
function replayPanes(t: TestContext, f: Awaited<ReturnType<typeof fixture>>, cms: EditorView[], after?: (target: EditorView) => void) {
  const timers = new Set<ReturnType<typeof setTimeout>>();
  t.after(() => { for (const timer of timers) clearTimeout(timer); });
  for (const source of cms) {
    source.dispatch({ effects: StateEffect.appendConfig.of(EditorView.updateListener.of(update => {
      for (const tr of update.transactions) {
        if (!tr.docChanged || tr.isUserEvent("set")) continue;
        const changes: { from: number; to: number; insert: Text }[] = [];
        tr.changes.iterChanges((from, to, _newFrom, _newTo, insert) => changes.push({ from, to, insert }));
        for (const target of cms) if (target !== source) {
          const timer = setTimeout(() => {
            timers.delete(timer);
            if (!f.leaves.some(l => l.view.editor.cm === target)) return;
            target.dispatch({ changes, userEvent: "set" });
            f.rooms.viewsChanged();
            after?.(target);
          }, 10);
          timers.add(timer);
        }
      }
    })) });
  }
}

for (const checkpoint of [false, true]) test("review handoff with peer insert and erase still awaiting split replay, checkpoint " + checkpoint, async t => {
  const f = await fixture(t);
  const a = f.note, b = editor(t, f.file, a.text());
  f.leaves.push({ view: b.view, activeTime: 0 });
  const peer = await f.join(await f.peerClient());
  f.report(); await f.live();
  let observedChange = false;
  const arm = (check: () => void) => a.cm.dispatch({ effects: StateEffect.appendConfig.of(EditorView.updateListener.of(u => {
    if (u.docChanged) check();
  })) });
  let transferred = false;
  replayPanes(t, f, [a.cm, b.cm]);
  arm(() => {
    if (a.text() === YAML + "P" + BODY) observedChange = true;
    if (observedChange && a.text() === YAML + BODY && b.text() === a.text()) {
      queueMicrotask(() => { b.cm.focus(); f.rooms.viewsChanged(b.cm); transferred = true; });
    }
  });
  // Two confirmed entries reach both SDK members, independently of frame pacing.
  await delay(180);
  const seen: string[] = [];
  const saved: string[] = [];
  peer.text!.observe(() => {
    seen.push(peer.text!.toString());
    if (checkpoint && seen.length === 3) queueMicrotask(() => {
      void peer.flush().then(() => saved.push(f.replica.allRecords[0].body));
    });
  });
  f.replica.editElsewhere(f.record.id, { body: "P" + BODY });
  f.replica.editElsewhere(f.record.id, { body: BODY });
  await until(() => transferred, "focus transferred before the two replays");
  await delay(180);
  assert.equal(a.text(), b.text());
  if (checkpoint) assert.deepEqual(saved, [], "a replay of already-confirmed changes got checkpointed again");
  else assert.deepEqual(seen, ["P" + BODY, BODY], "the two confirmed changes should each appear only once");
});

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
        rule.reported([]);
      }
      return result;
    });
    reconnect();
    await until(() => !controller.isLiveNote(f.note.view) && f.client.link === "open", "ordinary editing");
    // If a safe implementation never rejoins, the ordinary file path still runs.
    await delay(600);
    if (!captured) rule.reported([]);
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
    assert.deepEqual(reports[0], [{ path: "note.md", dirty: false, buffer: hashText(f.note.text()) }]);
    if (order === "capture first") await until(() => rule.result === "capture", "flush timed out before capture", 4600);
    checkpoint.release();
    await left.wait;
    await until(() => f.calls("room_leave").length === 1, "closed");
    await delay(60);
    assert.equal(rule.result, order === "checkpoint first" ? "equal" : "capture");
    assert.equal(f.replica.allRecords[0].body, confirmed);
    assert.equal(f.calls("submit").length, 1, "a closed handle never retries");
  } finally { checkpoint.release(); controller.stop(); }
});

for (const historyAllowed of [true, false]) test("former follower undo with replay history " + historyAllowed, async t => {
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
  b.cm.focus(); f.rooms.viewsChanged(b.cm);
  await until(() => f.rooms.isLive(b.view), "handoff");
  assert.equal(undo(b.cm), historyAllowed);
  await delay(60);
  assert.equal(peer.text!.toString(), historyAllowed ? BODY : "PEER " + BODY);
});

test("continuous follower typing hands off at the first quiet pause", async t => {
  const f = await fixture(t);
  const b = editor(t, f.file, f.note.text());
  f.leaves.push({ view: b.view, activeTime: 0 });
  replayPanes(t, f, [f.note.cm, b.cm]);
  const peer = await f.join(await f.peerClient());
  f.report(); await f.live();
  let inserted = "";
  peer.text!.observe(event => {
    for (const op of event.delta) if (typeof op.insert === "string") inserted += op.insert;
  });
  f.note.cm.dispatch({ changes: { from: YAML.length, insert: "a" } });
  b.cm.focus(); f.rooms.viewsChanged(b.cm);
  await until(() => b.text() === YAML + "a" + BODY, "old pane typing replayed");
  for (const letter of ["b", "c", "d", "e"]) {
    await delay(30);
    assert.ok(f.rooms.isLive(f.note.view), "still on the pane receiving replays");
    b.cm.dispatch({ changes: { from: YAML.length, insert: letter } });
  }
  await until(() => f.rooms.isLive(b.view), "quiet handoff");
  assert.equal(peer.text!.toString(), "edcba" + BODY);
  assert.equal([...inserted].sort().join(""), "abcde", "the wire may batch changes, but each insertion arrives once");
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
  if (order === "capture before close") rule.reported([]);
  peer.close();
  await until(() => f.calls("room_leave").length === 1, "SDK left");
  if (order === "capture after checkpoint") {
    assert.equal(f.replica.allRecords[0].body, body, "close checkpoint confirmed before file comparison");
    // A file comparison that sees the saved text already confirmed emits no edit.
    rule.reported([]);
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
  if (when === "before") rule.reported([]);
  room.close();
  if (when === "after") rule.reported([]);
  reconnect();
  await until(() => f.client.link === "open", "restored");
  await delay(50);
  assert.ok(!wire.mock.calls.some(c => ["room_join", "room_send", "submit"].includes(c.arguments[0])));
  assert.equal(f.replica.allRecords[0].body, body);
});

test("Reading during flush reports and answers from its real view", async t => {
  const f = await fixture(t, { confirmDelayMs: null });
  f.report(); await f.live();
  f.note.cm.dispatch({ changes: { from: YAML.length, insert: "last " } });
  f.note.view.getMode = () => "preview";
  f.rooms.viewsChanged();
  const hash = hashText(f.note.text());
  try {
    await until(() => f.calls("submit").length === 1, "checkpoint pending");
    assert.equal(f.fence.finishing?.size ?? 0, 0);
    assert.deepEqual(f.fence.report(), [{ path: "note.md", dirty: true, buffer: hash }]);
    assert.deepEqual(f.fence.apply({ path: "note.md", base: hash, expected: hash, edits: [] }), { outcome: "applied" });
    f.report();
    assert.equal(f.calls("room_leave").length, 0);
  } finally { f.replica.confirmAll(); }
  await until(() => f.calls("room_leave").length === 1, "left after confirmation");
  assert.equal(f.fence.report()[0].dirty, true, "ordinary save state visible again");
});

for (const exit of ["new change", "leave", "unload", "old pane closed"]) {
  test("handoff timer cleared on " + exit, async t => {
    const f = await fixture(t);
    const b = editor(t, f.file, f.note.text());
    f.leaves.push({ view: b.view, activeTime: 0 });
    f.report(); await f.live();
    const timer = t.mock.method(window, "setTimeout");
    const clear = t.mock.method(window, "clearTimeout");
    f.note.cm.dispatch({ changes: { from: YAML.length, insert: "p" } });
    b.cm.dispatch({ changes: { from: YAML.length, insert: "p" }, userEvent: "set" });
    b.cm.focus(); f.rooms.viewsChanged(b.cm);
    const armed = timer.mock.calls.find(c => Number(c.arguments[1]) > 0 && Number(c.arguments[1]) <= 100);
    assert.ok(armed);
    if (exit === "unload") await f.rooms.stop();
    else if (exit === "leave") { f.leaves.length = 0; f.rooms.viewsChanged(); }
    else if (exit === "old pane closed") { f.leaves.shift(); f.rooms.viewsChanged(); }
    else f.note.cm.dispatch({ changes: { from: YAML.length, insert: "q" } });
    assert.ok(clear.mock.calls.some(c => c.arguments[0] === armed.result));
    if (exit === "old pane closed") await until(() => f.calls("room_leave").length === 1, "unsafe transfer left");
    assert.ok(!f.rooms.isLive(b.view));
  });
}

test("disabled published binding leaves even when the leaf still exists", async t => {
  const f = await fixture(t);
  f.report(); await f.live();
  // A host reconfiguration removes the actual view plugin. Its old room handle still exists.
  f.note.cm.setState(EditorState.create({ doc: f.note.text() }));
  assert.equal(f.rooms.isLive(f.note.view), false);
  f.rooms.viewsChanged();
  await until(() => f.calls("room_leave").length === 1, "no writable detached member");
});

for (const stage of ["admission", "flush", "handoff"]) test("dropping the link during " + stage + " cancels outstanding work", async t => {
  const f = await fixture(t, { confirmDelayMs: null });
  const gate = latch();
  let heldJoin = false;
  f.wire.mock.mockImplementation(async (...args) => {
    const result = await f.request(...args);
    if (stage === "admission" && args[0] === "room_join") { heldJoin = true; await gate.wait; }
    return result;
  });
  const { controller, report } = await attach(t, f);
  const timers = t.mock.method(window, "setTimeout"), clears = t.mock.method(window, "clearTimeout");
  try {
    if (stage === "admission") await until(() => heldJoin, "join in flight");
    else {
      await until(() => controller.isLiveNote(f.note.view), "bound");
      f.note.cm.dispatch({ changes: { from: YAML.length, insert: "x" } });
      if (stage === "flush") {
        f.leaves.length = 0;
        controller.roomViewsChanged();
        await until(() => f.calls("submit").length === 1, "flush in flight");
      } else {
        const b = editor(t, f.file, f.note.text());
        f.leaves.push({ view: b.view, activeTime: 2 });
        b.cm.focus(); controller.roomViewsChanged(b.cm);
      }
    }
    const armed = timers.mock.calls.find(c => stage === "flush" ? c.arguments[1] === 4000 :
      Number(c.arguments[1]) > 0 && Number(c.arguments[1]) <= 100);
    const reconnect = await interruptLink(t, f);
    assert.equal(controller.isLiveNote(f.note.view), false);
    if (stage !== "admission") {
      assert.ok(armed);
      assert.ok(clears.mock.calls.some(c => c.arguments[0] === armed.result), "outstanding timer cancelled at drop");
    }
    gate.release();
    // The unanswered report on the new connection grants no admission.
    const ack = latch();
    report.mock.mockImplementation(async () => ack.wait);
    const wire = t.mock.method(sdk.Session.prototype, "request");
    reconnect();
    await until(() => f.client.link === "open", "new session");
    await delay(130);
    assert.ok(!wire.mock.calls.some(c => ["room_join", "room_send", "submit"].includes(c.arguments[0])));
    if (stage === "flush") assert.deepEqual(report.mock.calls.at(-1)!.arguments[0], [], "old path released");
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
    const drop = performance.now();
    const flushed = peer.flush();
    await submitted.wait;
    await delay(5000); // Reproduce the original five-second daemon comparison. The daemon owns this delay.
    assert.equal(f.replica.allRecords[0].body, BODY);
    rule.file = f.note.text();
    rule.reported([]);
    assert.equal(rule.result, "capture");
    await until(() => peer.text!.toString() === BODY + "!!", "surviving dirty peer integrated file capture");
    checkpoint.release();
    await flushed;
    console.log("surviving peer checkpoint confirmed", Math.round(performance.now() - drop), "ms after disconnect");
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

for (const cause of ["link loss", "late report failure"]) test("unload releases a pending flush at " + cause, async t => {
  const f = await fixture(t, { confirmDelayMs: null });
  const { controller, report } = await attach(t, f);
  const rejection = latch();
  try {
    await until(() => controller.isLiveNote(f.note.view), "bound");
    f.note.cm.dispatch({ changes: { from: YAML.length, insert: "once " } });
    if (cause === "late report failure") {
      report.mock.mockImplementation(async () => { await rejection.wait; throw new Error("claim refused"); });
      controller.reportRename();
    }
    f.leaves.length = 0;
    controller.roomViewsChanged();
    await until(() => f.calls("submit").length === 1, "closed pane already flushing");
    controller.stop();
    assert.equal(f.client.link, "open", "unload waits for the existing flush");
    if (cause === "link loss") f.session.close();
    else rejection.release();
    await until(() => f.client.link === "closed", "retired client closed promptly", 500);
  } finally { rejection.release(); f.replica.confirmAll(); controller.stop(); }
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

for (const how of ["reopen", "reading to source", "surviving split", "different file at the same path"]) {
  test("second review editable path during flush: " + how, async t => {
    const f = await fixture(t, { confirmDelayMs: null });
    f.report(); await f.live();
    f.note.cm.dispatch({ changes: { from: f.note.cm.state.doc.length, insert: " A" } });
    f.note.save();
    const old = f.note.text();
    const b = how === "reading to source" ? f.note :
      editor(t, how === "different file at the same path" ? { path: PATH } : f.file, old);
    if (how === "surviving split") {
      f.leaves.push({view: b.view, activeTime: 2});
      b.cm.focus(); f.rooms.viewsChanged(b.cm);
    }
    if (how === "reading to source") f.note.view.getMode = () => "preview";
    else f.leaves.shift();
    f.rooms.viewsChanged();
    try {
      await until(() => f.calls("submit").length === 1, "outgoing checkpoint awaiting confirmation");
      if (how === "reading to source") f.note.view.getMode = () => "source";
      else if (how !== "surviving split") f.leaves.push({view: b.view, activeTime: 3});
      b.cm.focus();
      f.rooms.viewsChanged(b.cm);
      b.cm.dispatch({changes: {from: b.cm.state.doc.length, insert: " B"}, userEvent: "input.type"});
      f.rooms.viewsChanged();
      b.save();
      f.report();
      const delta = {path:"note.md", base:hashText(old), expected:hashText("remote " + old), edits:[[0,0,"remote "]] as [number,number,string][]};
      const actual = {live:f.rooms.isLive(b.view), hashIsSaved:f.fence.report()[0]?.buffer === hashText(b.text()),
        answer:f.fence.apply(delta).outcome, joins:f.calls("room_join").length};
      assert.deepEqual(actual, {live:false, hashIsSaved:true, answer:"buffer_changed", joins:1},
        "newly editable note must protect its saved bytes from a stale file write");
    } finally { f.replica.confirmAll(); }
  });
}

test("second review successive holders of a reused path both close", async t => {
  const f = await fixture(t);
  f.replica.stallConfirmations();
  const recordB = f.replica.seed({path:"b.md",body:"B"});
  const fileB = {path:"Folder/b.md"};
  const b = editor(t,fileB,YAML + "B");
  f.leaves.push({view:b.view,activeTime:0});
  f.report(); await f.live();
  await until(() => f.rooms.isLive(b.view),"second record bound");
  f.note.cm.dispatch({changes:{from:f.note.cm.state.doc.length,insert:" A"}});
  b.cm.dispatch({changes:{from:b.cm.state.doc.length,insert:" B"}});
  f.leaves.shift();
  f.rooms.viewsChanged();
  await until(() => f.calls("submit").length >= 1,"A flushing");
  // A's file is moved away while its old path is retained. B takes that path.
  f.file.path = "Folder/old.md";
  f.replica.renameElsewhere(f.record.id,"old.md");
  f.replica.renameElsewhere(recordB.id,"note.md");
  fileB.path = PATH;
  f.report();
  assert.ok(f.rooms.isLive(b.view));
  f.leaves.length = 0;
  f.rooms.viewsChanged();
  f.replica.stallConfirmations(false); f.replica.confirmAll();
  await until(() => !f.fence.finishing?.size,"destination entry released");
  await delay(4100); // both independent deadlines have now expired
  f.leaves.push({view:f.note.view,activeTime:1});
  f.note.save();
  f.report(); await delay(120);
  assert.deepEqual({left:f.calls("room_leave").length, readmitted:f.rooms.isLive(f.note.view)},
    {left:2,readmitted:true},"old record can return after both deadlines");
});

test("second review outgoing serialized hash after a CRLF leaf is reused", async t => {
  const f = await fixture(t,{confirmDelayMs:null},BODY,YAML);
  f.note.view.getViewData = () => f.note.cm.state.doc.sliceString(0, undefined, "\r\n");
  f.note.save();
  f.report(); await f.live();
  f.note.cm.dispatch({changes:{from:f.note.cm.state.doc.length,insert:" typed"}});
  f.note.save();
  const saved = f.note.view.lastSavedData as string;
  const next = editor(t,{path:"Folder/different.md"},"other");
  Object.assign(f.note.view,next.view);
  f.rooms.viewsChanged();
  try {
    assert.equal(f.fence.report().find(e => e.path === "note.md")?.buffer,hashText(saved));
  } finally { f.replica.confirmAll(); }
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
    rule.reported([]);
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
    rule.reported([]);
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
  test("leaf reuse keeps the last bound document and flushes it: " + reuse, async t => {
    const f = await fixture(t, { confirmDelayMs: null });
    f.report(); await f.live();
    const peer = await f.join(await f.peerClient());
    const flush = t.mock.method(Object.getPrototypeOf(peer) as RoomHandle, "flush");
    f.note.cm.dispatch({changes: {from: YAML.length, insert: "last "}});
    f.note.save();
    const outgoing = f.note.text();
    await until(() => peer.text!.toString() === "last " + BODY, "peer received outgoing edit");
    if (reuse === "replace editor") Object.assign(f.note.view, editor(t, {path:"Folder/b.md"}, "second").view);
    else {
      f.note.view.file = {path:"Folder/b.md"};
      if (reuse === "reset state") f.note.cm.setState(EditorState.create({doc:"second"}));
      else f.note.cm.dispatch({changes:{from:0, to:f.note.cm.state.doc.length, insert:"second"}, userEvent:"set", filter:false});
    }
    f.rooms.viewsChanged();
    try {
      assert.equal(flush.mock.callCount(), 1, "an orderly leaf departure flushes its own document");
      assert.equal(f.fence.report().find(e => e.path === "note.md")?.buffer, hashText(outgoing));
      await delay(60);
      assert.equal(peer.text!.toString(), "last " + BODY, "replacement bytes stayed in the next note");
    } finally { f.replica.confirmAll(); }
  });
}

for (const cause of ["rename", "delete"]) test("vault event ends an existing flush at once: " + cause, async t => {
  const f = await fixture(t, {confirmDelayMs:null});
  const {controller, report} = await attach(t, f);
  try {
    await until(() => controller.isLiveNote(f.note.view), "bound");
    f.note.cm.dispatch({changes:{from:YAML.length, insert:"p"}});
    f.leaves.length = 0;
    controller.roomViewsChanged();
    await until(() => f.calls("submit").length === 1, "flush pending");
    const ack = latch();
    report.mock.mockImplementation(async () => ack.wait);
    if (cause === "rename") f.file.path = "Folder/other.md";
    // Drive the same callback used by Obsidian's vault.
    if (cause === "rename") controller.reportRename(f.file);
    else controller.reportDelete(f.file);
    await until(() => f.calls("room_leave").length === 1, "leave without waiting for confirmation", 350);
    ack.release();
  } finally { f.replica.confirmAll(); controller.stop(); }
});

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
  const peer = await f.join(await f.peerClient());
  const { controller, report } = await attach(t,f);
  const rule = fileRule(t,f);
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


test("second review plain save during a pending flush must reach capture in both modes", async t => {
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
    await until(() => rule.result === "capture","clean report after room departure");
    await delay(340);
    assert.ok(entries.every(e => e.includes("note.md")), "claim stayed held across the leave");
    assert.equal(f.replica.allRecords[0].body,BODY + " A B");
  } finally { f.replica.stallConfirmations(false); f.replica.confirmAll(); controller.stop(); }
});


test("file rule compares once after a release or a clean report matching the saved file", () => {
  for (const [file, record, prior, expected] of [
    ["new", "new", "", "equal"], ["past", "other", "past", "write"], ["ax", "abx", "", "write"],
    ["replacement", "base", "", "capture"], ["abc", "ac", "", "capture"], ["mine", "theirs", "other", "hold"],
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
    rule.reported([clean]); rule.reported([]);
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
  rule.reported([]);
  assert.deepEqual([rule.result,record],["capture","replacement"]);
});

test("the real editor answers even before layout reconciliation sees a reopened pane", async t => {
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

test("a Reading pane flushing through unload keeps its real fence answer", async t => {
  const f = await fixture(t, {confirmDelayMs:null});
  const offer = t.mock.method(f.client,"offerFence");
  const {controller} = await attach(t,f);
  await until(() => controller.isLiveNote(f.note.view),"bound");
  f.note.cm.dispatch({changes:{from:YAML.length,insert:"R"}});
  f.note.save(); f.note.view.getMode = () => "preview";
  controller.roomViewsChanged();
  await until(() => f.calls("submit").length === 1,"Reading flush started");
  controller.stop();
  const hash = hashText(f.note.text());
  try {
    const handler = offer.mock.calls[0].arguments[0];
    assert.deepEqual(await handler({path:"note.md",base:hash,expected:hash,edits:[]}), {outcome:"applied"});
  } finally { f.replica.confirmAll(); }
  await until(() => f.client.link === "closed","flush finished");
});

test("stop sees a source pane reopened before its layout callback", async t => {
  const f = await fixture(t, {confirmDelayMs:null});
  f.report(); await f.live();
  f.note.cm.dispatch({changes:{from:YAML.length,insert:"p"}});
  f.leaves.length = 0; f.rooms.viewsChanged();
  await until(() => f.calls("submit").length === 1,"closed pane flushing");
  f.leaves.push({view:f.note.view,activeTime:1});
  try {
    void f.rooms.stop();
    await until(() => f.calls("room_leave").length === 1,"editable path released at unload",350);
  } finally { f.replica.confirmAll(); }
});

test("a second leave at the same path closes the first handle and keeps its own hash", async t => {
  const f = await fixture(t, {confirmDelayMs:null});
  f.replica.seed({path:"b.md",body:"B"});
  const fileB = {path:"Folder/b.md"};
  const b = editor(t,fileB,YAML + "B");
  f.leaves.push({view:b.view,activeTime:0});
  f.report(); await f.live();
  await until(() => f.rooms.isLive(b.view),"both bound");
  f.note.cm.dispatch({changes:{from:YAML.length,insert:"first "}});
  b.cm.dispatch({changes:{from:YAML.length,insert:"second "}});
  f.leaves.shift(); f.rooms.viewsChanged();
  await until(() => f.calls("submit").length === 1,"first leave flushing");
  // Both panes have closed by the next layout event. Two different TFiles
  // now name this path; there is no intervening open leaf to end the first leave.
  fileB.path = PATH;
  f.leaves.length = 0;
  f.rooms.viewsChanged();
  try {
    await until(() => f.calls("room_leave").length === 1,"old handle closed before either confirmation",400);
    assert.deepEqual(f.fence.report(),[{path:"note.md",dirty:false,buffer:hashText(b.text())}]);
  } finally { f.replica.confirmAll(); }
  await until(() => f.calls("room_leave").length === 2,"second handle closed");
  assert.deepEqual(f.fence.report(),[]);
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
  test("third review event after stop starts waiting: " + event, async (t) => {
    const f = await fixture(t, { confirmDelayMs: null });
    const { controller } = await attach(t, f);
    await until(() => controller.isLiveNote(f.note.view), "bound before shutdown");
    f.note.cm.dispatch({ changes: { from: YAML.length, insert: "A" } });
    f.note.save();
    f.leaves.length = 0;
    controller.roomViewsChanged();
    await until(() => f.calls("submit").length === 1, "flush sent");
    controller.stop();
    try {
      if (event === "source") {
        f.leaves.push({ view: f.note.view, activeTime: 2 });
        controller.roomViewsChanged(f.note.cm);
        f.note.cm.dispatch({ changes: { from: YAML.length, insert: "B" } });
      } else if (event === "rename") {
        f.file.path = "Folder/else.md";
        controller.reportRename(f.file);
      } else controller.reportDelete(f.file);
      await until(() => f.calls("room_leave").length === 1, "retiring flush ended at event", 400);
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
