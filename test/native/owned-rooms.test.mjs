import assert from "node:assert/strict";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createRequire } from "node:module";
import { JSDOM } from "jsdom";
import { MemoryReplica } from "@mdbase-dev/sdk/testing";
import { joinRoom } from "@mdbase-dev/sdk/room";

const dom = new JSDOM("<body></body>", { pretendToBeVisual: true });
const win = dom.window;
Object.assign(globalThis, { window: win, Window: win.Window, document: win.document, MutationObserver: win.MutationObserver });
win.Range.prototype.getClientRects = () => [];
win.Range.prototype.getBoundingClientRect = () => new win.DOMRect();
const { EditorView, PageRooms, fixture, digest } = await import("./sync-fixture.mjs");
globalThis.window = win;
win.require = createRequire(import.meta.url);
after(() => win.close());

const path = "note.md";
const generation = "one";
const events = { changed() {}, ended() {} };
const latch = () => Promise.withResolvers();
async function until(predicate, message) {
  const end = Date.now() + 3500;
  while (!await predicate()) {
    if (Date.now() > end) assert.fail(message);
    await delay(5);
  }
}

async function vault(t, prepare) {
  const f = fixture(t), n = f.native;
  const replica = new MemoryReplica({ confirmDelayMs: 0 });
  const { id } = replica.seed({ path, body: "body" });
  const a = await replica.client(), b = await replica.client();

  const read = async () => {
    const r = await a.get(id, { include: { document: true, body: true } });
    return { ...r, confirmed: r.state.state === "confirmed" && !r.state.hold && !r.state.unresolved,
      choice: !!(r.state.hold || r.state.unresolved), confirmedSeq: r.state.confirmedSeq, kind: "record" };
  };
  const original = await read();
  f.put(path, original.document);
  n.remember(path, original, digest(original.document));
  const cm = new EditorView({ doc: original.document, parent: document.body });
  const view = { file: n.app.vault.getAbstractFileByPath(path), dirty: false, saving: false, lastSavedData: original.document,
    getViewData: () => cm.state.sliceDoc(), getMode: () => "source", save: async () => {
      f.put(view.file.path, view.getViewData()); view.lastSavedData = view.getViewData();
    }, editor: { cm,
      offsetToPos: offset => { const line = cm.state.doc.lineAt(offset); return { line: line.number - 1, ch: offset - line.from }; },
      transaction: ({ changes }) => cm.dispatch({ changes: changes.map(({ from, to, text }) => ({
        from: cm.state.doc.line(from.line + 1).from + from.ch, to: cm.state.doc.line(to.line + 1).from + to.ch, insert: text,
      })) }),
      setValue: insert => cm.dispatch({ changes: { from: 0, to: cm.state.doc.length, insert } }),
    } };
  const leaves = [{ view }];
  n.app.workspace.getLeavesOfType = () => leaves;
  n.phase = { kind: "ready", roomGeneration: generation };
  const c = { records: a, generation, isCurrent: () => n.phase.roomGeneration === c.generation };
  const page = new PageRooms(() => c.isCurrent() ? c : undefined, (token, peers) => n.ownedRooms?.peers.get(token)?.(structuredClone(peers)), () => n.ownedRooms?.refresh());
  const rpc = n.call.bind(n), writes = [], joins = [];
  n.call = async (method, ...args) => {
    if (method === "roomRead") return page.read(...args);
    if (method === "roomOpen") {
      joins.push(args[1]); const reply = page.open(...args);
      return structuredClone(reply, { transfer: [reply.port] });
    }
    if (method === "roomPresence") return page.presence(...args);
    if (method === "all" || method === "at") {
      const out = [];
      for (const record of replica.allRecords) {
        if (method === "at" && !args[0].includes(record.path)) continue;
        const v = await a.get(record.id, { include: { document: true } });
        out.push({ ...v, confirmed: v.state.state === "confirmed" && !v.state.hold && !v.state.unresolved,
          choice: !!(v.state.hold || v.state.unresolved), kind: "record" });
      }
      return out;
    }
    if (method === "create") {
      const w = await a.create({ path: args[0], document: args[1] }); await w.confirmed;
      return a.get(w.recordId, { include: { document: true } });
    }
    if (method === "get") return read();
    if (method === "replace") {
      const [id, base, next, ifRevision] = args;
      writes.push(next.doc);
      const w = await a.submit([{ kind: "document", id, base, new: next, ifRevision }]);
      await w.confirmed;
      return read();
    }
    return rpc(method, ...args);
  };
  const peer = await joinRoom(b, id);
  peer.listen(events);
  await until(() => peer.status === "live", "peer admitted");
  if (prepare) await prepare({ n, a, view, leaves, joins });
  await n.startRooms();
  await until(() => n.ownedRooms.notes.isLive(view), "owned pane admitted on clean disk and journal");
  t.after(() => { n.stopRooms(); page.retire(); cm.destroy(); peer.close(); a.close(); b.close(); });
  const type = text => cm.dispatch({ changes: { from: cm.state.doc.length, insert: text } });
  const close = () => { leaves.length = 0; n.ownedRooms.viewsChanged(); };
  return { ...f, n, a, b, peer, page, connection: c, replica, id, view, cm, leaves, type, close, writes, joins, record: read };
}

test("owned pane closes as a peer keeps typing; flush covers a file body never confirmed", async t => {
  const f = await vault(t);
  const hold = latch(), issued = latch(), entries = [];
  const session = await f.a.ready(), request = session.request.bind(session);
  const off = session.onPush("room_entry", payload => entries.push(payload.get(3)));
  t.mock.method(session, "request", async (...args) => {
    if (args[0] === "submit") { issued.resolve(); await hold.promise; }
    return request(...args);
  });
  try {
    f.type("A"); await f.view.save(); await f.pass();
    assert.deepEqual(f.writes, []);
    await until(() => f.peer.text.toString() === "bodyA", "A reached peer before checkpoint");
    f.close(); await issued.promise;
    f.peer.text.insert(f.peer.text.length, "BCD"); await f.peer.flush();
    assert.equal(f.read(path), "bodyA");
    hold.resolve();
    await until(() => f.read(path) === "bodyABCD", "confirmed peer text written to closed file");
    assert.equal(entries.includes("bodyA"), false);
    assert.equal((await f.record()).body, "bodyABCD");
    assert.deepEqual(f.n.app.vault.getFiles().map(file => file.path), [path]);
    assert.deepEqual(f.writes, []);
  } finally { hold.resolve(); off(); }
});

test("owned mirror carries headers through one editor transaction and keeps unsaved body typing in the room", async t => {
  const f = await vault(t);
  f.type("!");
  f.cm.dispatch({ changes: { from: 0, insert: '---\ntitle: "local"\n---\n' } });
  await f.view.save(); await f.pass();
  assert.deepEqual(f.writes, ['---\ntitle: "local"\n---\nbody']);
  await until(() => f.peer.text.toString() === "body!", "typed body crossed the port");
  const w = await f.b.update(await f.b.get(f.id), { patch: { title: "peer" } });
  await w.confirmed;
  const tx = t.mock.method(f.view.editor, "transaction");
  await f.pass();
  assert.equal(tx.mock.callCount(), 1);
  assert.equal(f.view.getViewData(), '---\ntitle: "peer"\n---\nbody!');
  assert.ok(f.n.ownedRooms.notes.isLive(f.view));
});

for (const first of ["file", "peer"]) test("owned link loss, " + first + " confirms first (ADR 0015 §10)", async t => {
  const f = await vault(t), hold = latch(), issued = latch();
  const session = await f.b.ready(), request = session.request.bind(session);
  t.mock.method(session, "request", async (...args) => {
    if (args[0] === "submit") { issued.resolve(); await hold.promise; }
    return request(...args);
  });
  try {
    f.type("!"); await f.view.save();
    await until(() => f.peer.text.toString() === "body!", "unsaved text reached peer");
    // The application loses its data session before its conditional checkpoint.
    f.a.currentSession().close();
    f.page.retire(); await f.n.onPhase({ kind: "ready", sync: { connection: "offline" } });
    assert.equal(f.n.ownedRooms, undefined);
    const flushed = f.peer.flush(); await issued.promise;
    // After recovery the ordinary mirror compares its saved file against the replica.
    // Use another local client for the recovered mirror's document read/write.
    const fresh = await f.replica.client(); t.after(() => fresh.close());
    const rpc = f.n.call.bind(f.n);
    f.n.call = async (method, ...args) => {
      const row = () => fresh.get(f.id, { include: { document: true, body: true } }).then(r => ({ ...r, kind: "record", confirmed: true }));
      if (method === "all" || method === "at") return [await row()];
      if (method === "replace") {
        const [id, base, next, ifRevision] = args;
        const w = await fresh.submit([{ kind: "document", id, base, new: next, ifRevision }]);
        await w.confirmed; return row();
      }
      return rpc(method, ...args);
    };
    if (first === "file") {
      await f.pass();
      await until(() => f.peer.text.toString() === "body!!", "dirty peer integrated ordinary capture");
    }
    hold.resolve(); await flushed;
    if (first === "peer") await f.pass();
    assert.equal(f.replica.allRecords[0].body, first === "file" ? "body!!" : "body!");
    assert.equal(f.read(path), "body!");
  } finally { hold.resolve(); }
});

for (const side of ["local", "local during reconciliation", "peer"]) test("owned live binding follows a " + side + " rename while typing", async t => {
  const f = await vault(t), to = "renamed.md", rooms = f.n.ownedRooms;
  const file = f.view.file, hostVault = f.n.app.vault, original = rooms.files.get(path).room;
  const rename = hostVault.rename.bind(hostVault);
  hostVault.rename = async (source, dest) => {
    const old = source.path;
    await rename(source, dest);
    file.path = dest; // Obsidian retains the TFile in the open MarkdownView.
    rooms.viewsChanged(); // The workspace can refresh before the vault rename listener.
    rooms.viewsChanged(file, old);
  };
  f.peer.text.insert(4, " peer");
  await f.peer.flush();
  await until(() => f.view.getViewData() === "body peer", "new checkpoint in the pane");
  f.type(" typing");
  await f.view.save();
  if (side !== "peer") {
    await hostVault.rename(file, to);
    if (side === "local during reconciliation") await f.pass();
    await f.n.renameLocal(file, path);
  } else {
    await (await f.b.rename(await f.b.get(f.id), to)).confirmed;
    // A vault event may have queued an old-path-only pass before the move notification.
    await f.pass(true, new Set([path]));
    await f.pass();
  }
  assert.equal(file.path, to);
  assert.equal(rooms.files.get(to)?.room, original);
  assert.ok(rooms.notes.isLive(f.view));
  f.type(" more");
  await f.view.save();
  await until(() => f.peer.text.toString() === "body peer typing more", "typing continued in the original room");
  await f.peer.flush(); await f.pass();
  assert.deepEqual(f.n.app.vault.getFiles().map(f => f.path), [to]);
  assert.deepEqual(f.replica.allRecords.map(r => [r.id, r.path, r.body]), [[f.id, to, f.read(to)]]);
  assert.equal(f.read(to), "body peer typing more");
  assert.deepEqual(f.joins, [f.id]);
});

for (const event of ["excluded rename", "delete", "choice", "ownership loss"]) test("owned binding retires on " + event, async t => {
  const f = await vault(t);
  if (event === "choice") {
    f.replica.hold(f.id);
    await f.pass();
  } else if (event === "ownership loss") {
    f.n.pauseForOwnership(new Error("other owner"));
  } else if (event === "excluded rename") {
    f.view.file.path = ".trash/note.md";
    f.n.ownedRooms.viewsChanged(f.view.file, path);
  } else f.n.ownedRooms.viewsChanged(f.view.file);
  assert.ok(!f.n.ownedRooms?.notes.isLive(f.view));
  const wire = t.mock.method(f.a.currentSession(), "request");
  f.type(" after leave"); await delay(30);
  // If the synthetic view still exists, ordinary mirroring may already
  // have captured its buffer. It must never send this edit as a room frame.
  assert.ok(!wire.mock.calls.some(c => c.arguments[0] === "room_send"));
});

test("owned close waits for Obsidian's pending save while a peer confirms its edit", async t => {
  const f = await vault(t), pending = latch(), called = latch();
  const write = f.view.save;
  f.view.save = async () => { called.resolve(); await pending.promise; await write(); };
  try {
    f.type("A"); f.close(); await called.promise;
    assert.equal(f.read(path), "body");
    f.peer.text.insert(0, "peer "); await f.peer.flush();
    await f.pass(); assert.equal(f.read(path), "body");
    pending.resolve();
    await until(() => f.read(path) === "peer bodyA", "disk after delayed save and flush");
    assert.deepEqual(f.n.app.vault.getFiles().map(file => file.path), [path]);
  } finally { pending.resolve(); }
});

test("a file changed on both sides while the pane closes keeps the independent disk version", async t => {
  const f = await vault(t);
  f.peer.text.insert(0, "peer "); await f.peer.flush();
  await until(() => f.view.getViewData() === "peer body", "peer visible");
  await f.view.save();
  f.close();
  f.put(path, "outside edit");
  await until(() => f.n.app.vault.getFiles().length === 2 && f.read(path) === "peer body", "conflict preserved");
  const copy = f.n.app.vault.getFiles().find(file => file.path !== path);
  assert.equal(f.read(copy.path), "outside edit");
});

test("owned admission requires disk and journal agreement across both reads", async t => {
  let checked = false;
  const f = await vault(t, ({ n, view, joins }) => {
    const base = n.local.bind(n); let block = true;
    n.local = async (p, diskOnly) => {
      if (diskOnly && block) {
        block = false;
        const disk = await base(p, true);
        setTimeout(() => { checked = joins.length === 0; n.ownedRooms.refresh(); }, 50);
        return { ...disk, hash: digest("editor save still in flight") };
      }
      return base(p, diskOnly);
    };
    assert.equal(view.lastSavedData, "body");
  });
  assert.ok(checked); assert.equal(f.joins.length, 1);
});

test("owned room publishes the body caret, receives the peer cursor and leaves presence with the pane", async t => {
  const f = await vault(t);
  let peers = [];
  const off = f.b.presence.subscribe(f.id, p => { peers = p; });
  try {
    f.cm.focus(); f.cm.dispatch({ selection: { anchor: 2 } });
    await until(() => peers[0]?.state?.selection, "caret crossed from the parent");
    const selection = peers[0].state.selection;
    await f.b.presence.join(f.id, { selection });
    const caret = () => [...f.cm.contentDOM.querySelectorAll("[aria-hidden=true]")].find(el => f.cm.posAtDOM(el) === 2);
    await until(caret, "peer caret at the same body offset");
    await f.b.presence.leave(f.id);
    await until(() => !caret(), "remote caret removed");
    f.close();
    await until(() => peers.length === 0, "left presence on pane close");
  } finally { off(); }
});

test("a refused owned room leaves ordinary sync in charge and retries at the next open", async t => {
  let attempts = 0;
  const f = await vault(t, ({ n }) => {
    const rpc = n.call.bind(n);
    n.call = async (method, ...args) => {
      if (method === "roomOpen" && ++attempts === 1) {
        setTimeout(() => n.ownedRooms.viewsChanged(), 1050);
        throw Object.assign(new Error("busy"), { code: "conflict" });
      }
      return rpc(method, ...args);
    };
  });
  assert.equal(attempts, 2);
  assert.equal(f.joins.length, 1);
});

test("after retirement two independently changed versions use the ordinary mirror and keep a copy", async t => {
  const f = await vault(t);
  // Neither side's change was available to the mirror during this gap.
  const pause = latch();
  void f.n.enqueue(() => pause.promise);
  try {
    f.page.retire();
    await f.n.onPhase({ kind: "ready", sync: { connection: "offline" } });
    assert.equal(f.n.ownedRooms, undefined);
    f.type(" local"); await f.view.save();
    f.peer.text.insert(0, "peer "); await f.peer.flush();
  } finally { pause.resolve(); }
  await f.pass();
  const files = f.n.app.vault.getFiles();
  assert.equal(files.length, 2);
  assert.equal(f.read(path), "peer body");
  assert.equal(f.read(files.find(file => file.path !== path).path), "body local");
  await f.n.onPhase({ kind: "ready", roomGeneration: generation });
  await until(() => f.n.ownedRooms?.notes.isLive(f.view), "fresh admission after ordinary reconciliation");
  f.type(" again");
  await until(() => f.peer.text.toString() === "peer body again", "readmitted pane sends exactly once");
});

test("a close captures an independently saved file when the confirmed record is unchanged", async t => {
  const f = await vault(t);
  f.close(); f.put(path, "outside edit");
  await until(() => f.replica.allRecords[0].body === "outside edit", "one ordinary capture");
  assert.deepEqual(f.writes, ["outside edit"]);
  assert.deepEqual(f.n.app.vault.getFiles().map(file => file.path), [path]);
});

test("restart from the durable journal captures saved typing whose room checkpoint never landed", async t => {
  const f = await vault(t);
  await f.n.persist();
  f.type(" saved on disk"); await f.view.save();
  await f.pass(); // a body-only autosave cannot advance the ordinary journal
  const journal = await f.n.readData();
  assert.equal(journal.paths[path].hash, digest("body"));
  f.page.retire(); f.n.onunload(); await f.n.jobs;
  f.leaves.length = 0;
  const next = new f.n.constructor(f.n.app, { dir: ".plugin" }, () => {});
  next.root = f.n.root; next.pluginDir = f.n.pluginDir;
  next.checkOwnership = f.n.checkOwnership;
  next.data = await next.readData(); next.mirroring = true; next.call = f.n.call;
  next.log = () => {};
  await next.reconcileAll(); await next.jobs;
  assert.equal((await f.record()).body, "body saved on disk");
  assert.equal(f.read(path), "body saved on disk");
  assert.deepEqual(f.writes, ["body saved on disk"]);
  assert.deepEqual(f.n.app.vault.getFiles().map(file => file.path), [path]);
});

test("a split replays typing through the owned room's one bound pane", async t => {
  const f = await vault(t);
  const follower = new EditorView({ doc: f.view.getViewData(), parent: document.body });
  const other = { ...f.view, editor: { ...f.view.editor, cm: follower }, getViewData: () => follower.state.sliceDoc() };
  f.leaves.unshift({ view: other, activeTime: 10 });
  try {
    follower.focus(); f.n.ownedRooms.viewsChanged();
    follower.dispatch({ changes: { from: 4, insert: "+" }, userEvent: "input.type" });
    assert.equal(f.peer.text.toString(), "body");
    await delay(10);
    f.cm.dispatch({ changes: { from: 4, insert: "+" }, userEvent: "set" });
    await until(() => f.peer.text.toString() === "body+", "split replay reached the peer once");
    assert.equal(f.n.ownedRooms.notes.isLive(other), false);
    assert.deepEqual(f.joins, [f.id]);
  } finally { f.leaves.shift(); follower.destroy(); }
});

test("a conflicting header submission ends owned membership before ordinary reconciliation", async t => {
  const f = await vault(t);
  const rpc = f.n.call.bind(f.n);
  let refused = 0;
  f.n.call = async (method, ...args) => {
    if (method === "replace" && !refused++) throw Object.assign(new Error("revision moved"), { code: "conflict" });
    return rpc(method, ...args);
  };
  f.cm.dispatch({ changes: { from: 0, insert: '---\ntitle: "mine"\n---\n' } });
  await f.view.save(); await f.pass();
  assert.equal(f.n.ownedRooms.notes.isLive(f.view), false);
  await f.n.jobs;
  assert.equal((await f.record()).body, "body");
});

async function settleWhileBound(f) {
  f.type(" A");
  await until(() => f.peer.text.toString() === "body A", "A reached B");
  f.peer.text.insert(f.peer.text.length, " B");
  await f.peer.flush();
  await until(() => f.view.getViewData() === "body A B", "B reached A");
  // The editor can already match the record before autosave puts it on disk.
  await f.pass();
  assert.equal(f.n.data.paths[path].hash, digest("body"));
  await f.view.save();
  await f.pass();
}

for (const dirty of [false, true]) test("owned link loss after agreement with " + (dirty ? "unconfirmed typing on disk" : "a settled file"), async t => {
  const f = await vault(t);
  await settleWhileBound(f);
  if (dirty) {
    f.type(" mine"); await f.view.save(); await f.pass();
    assert.equal(f.n.data.paths[path].hash, digest("body A B"));
  }
  const pause = latch();
  void f.n.enqueue(() => pause.promise);
  try {
    f.page.retire();
    await f.n.onPhase({ kind: "ready", sync: { connection: "offline" } });
    f.peer.text.insert(0, "later ");
    await f.peer.flush();
  } finally { pause.resolve(); }
  await f.pass();
  await f.n.onPhase({ kind: "ready", roomGeneration: generation });
  const files = f.n.app.vault.getFiles();
  assert.equal(files.length, dirty ? 2 : 1);
  assert.equal(f.read(path), (await f.record()).body);
  assert.ok(f.read(path).startsWith("later body A B"));
  if (dirty) assert.equal(f.read(files.find(file => file.path !== path).path), "body A B mine");
  else assert.equal(f.read(path), "later body A B");
});

test("an owned exit captures a file ahead of the latest agreement", async t => {
  const f = await vault(t);
  await settleWhileBound(f);
  f.close(); f.put(path, "body A B outside");
  await until(() => f.replica.allRecords[0].body === "body A B outside", "captured since last agreement");
  assert.deepEqual(f.writes, ["body A B outside"]);
  assert.deepEqual(f.n.app.vault.getFiles().map(file => file.path), [path]);
});

for (const restart of [false, true]) for (const refuse of [false, true]) {
  test(`pending room checkpoint after ${restart ? "restart" : "disconnect"} is ${refuse ? "refused" : "confirmed"}`, async t => {
    const f = await vault(t);
    let mirror = f.n;
    f.replica.setOnline(false);
    f.type(" A"); await f.view.save();
    // The local replica has accepted the conditional checkpoint. Its optimistic
    // record survives losing the room port and restarting the mirror.
    void mirror.ownedRooms.files.get(path).room.flush().catch(() => {});
    await until(async () => (await f.record()).document === "body A" && !(await f.record()).confirmed, "checkpoint is pending");
    const mutation = f.a.ledger.getSnapshot().pending[0].mutationId;
    f.page.retire();
    await mirror.onPhase({ kind: "ready", sync: { connection: "offline" } });
    await mirror.jobs;
    if (restart) {
      await mirror.persist(); mirror.onunload(); await mirror.jobs;
      f.leaves.length = 0;
      const next = new mirror.constructor(mirror.app, { dir: ".plugin" }, () => {});
      next.root = mirror.root; next.pluginDir = mirror.pluginDir;
      next.data = await next.readData(); next.checkOwnership = mirror.checkOwnership;
      next.call = mirror.call; next.log = () => {}; next.mirroring = true;
      mirror = next;
      t.after(async () => { next.onunload(); await next.jobs; });
    }
    await mirror.reconcileAll(); await mirror.persist();
    assert.equal((await mirror.readData()).paths[path].hash, digest("body"), "pending bytes never entered the durable journal");
    if (refuse) {
      // B is on a separate replica and cannot receive A's unsent typing.
      const other = new MemoryReplica({ confirmDelayMs: 0 });
      other.seed({ id: f.id, path, body: "body" });
      const b = await other.client(), room = await joinRoom(b, f.id);
      try {
        room.listen(events);
        await until(() => room.status === "live", "independent peer joined");
        room.text.insert(4, " B");
        await room.flush();
        const confirmed = await b.get(f.id, { include: { body: true } });
        assert.equal(confirmed.state.state, "confirmed");
        // Restoration rolls back A's projection and exposes B's committed entry.
        f.replica.reject(mutation);
        f.replica.editElsewhere(f.id, { body: confirmed.body });
      } finally { room.close(); b.close(); }
    }
    f.replica.setOnline(true);
    await until(async () => (await f.record()).confirmed, "confirmed view is available");
    await mirror.reconcileAll(); await mirror.jobs;
    const docs = mirror.app.vault.getFiles().map(file => f.read(file.path));
    assert.deepEqual(docs.sort(), refuse ? ["body A", "body B"] : ["body A"]);
    assert.equal(mirror.data.paths[path].hash, digest(refuse ? "body B" : "body A"));
  });
}

test("bound checkpoint confirmation records agreement without a later vault event", async t => {
  const f = await vault(t);
  f.replica.setOnline(false);
  f.type(" local"); await f.view.save();
  const flush = f.n.ownedRooms.files.get(path).room.flush();
  await until(async () => !(await f.record()).confirmed, "local optimistic receipt");
  await f.pass();
  assert.equal(f.n.data.paths[path].hash, digest("body"));
  f.replica.setOnline(true); await flush;
  await until(() => f.n.data.paths[path].hash === digest("body local"), "confirmation woke the bound mirror");
});

test("a fresh owned generation draws the peer cursor in the same pane after a checkpoint", async t => {
  const f = await vault(t);
  const y = await import("yjs");
  let peers = [];
  t.after(f.b.presence.subscribe(f.id, value => { peers = value; }));
  await f.b.presence.join(f.id, { selection: null });
  const move = async index => {
    f.cm.focus();
    f.cm.dispatch({ selection: { anchor: index + 1 } });
    const head = y.relativePositionToJSON(y.createRelativePositionFromTypeIndex(f.peer.text, index));
    f.b.presence.update(f.id, { selection: { anchor: head, head } });
    await until(() => [...f.cm.contentDOM.querySelectorAll("[aria-hidden=true]")].some(el =>
      f.cm.posAtDOM(el) === index), "peer caret drawn at its new position");
    await until(() => {
      const head = peers[0]?.state?.selection?.head;
      const position = head && y.createAbsolutePositionFromRelativePosition(y.createRelativePositionFromJSON(head), f.peer.text.doc);
      return position?.type === f.peer.text && position.index === index + 1;
    }, "peer resolved the owned pane's moved selection");
  };
  f.peer.text.insert(0, "new ");
  await until(() => f.cm.state.doc.toString() === "new body", "live edit received");
  await f.view.save();
  await f.peer.flush();
  await f.n.reconcileAll();
  await move(1);
  f.page.retire();
  await f.n.onPhase({ kind: "ready", sync: { connection: "offline" } });
  assert.equal(f.n.ownedRooms, undefined);
  f.connection.records = await f.replica.client();
  t.after(() => f.connection.records.close());
  f.connection.generation = "two";
  await f.n.onPhase({ kind: "ready", roomGeneration: "two" });
  await until(() => f.n.ownedRooms?.notes.isLive(f.view), "same pane rebound");
  await move(3);
});
