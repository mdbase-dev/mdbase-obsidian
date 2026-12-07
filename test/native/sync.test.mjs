import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { MessageChannel } from "node:worker_threads";
import * as fs from "node:fs";
import * as path from "node:path";
import { NativeSync, Notice, TFile, FileSystemAdapter, stageDownload, DownloadPull, BRIDGE_CHUNK_BYTES, RetryUploads, retryUpload, folderHost, SyncController, classifyMarker, MARKER_STALE_MS, digest, fixture } from "./sync-fixture.mjs";

for (const scenario of ["offline edit plus remote edit", "remote delete versus local edit", "remote rename versus local edit", "local rename versus remote edit"]) {
  test(scenario + " retains both versions", async t => {
    const f = fixture(t); f.baseline();
    if (scenario.startsWith("local rename")) {
      fs.renameSync(path.join(f.root, "note.md"), path.join(f.root, "moved.md"));
      f.putRemote("note.md", "remote edit", "r2");
    } else {
      f.put("note.md", "offline edit");
      if (scenario.startsWith("remote delete")) f.remote.clear();
      else if (scenario.startsWith("remote rename")) { f.remote.clear(); f.putRemote("moved.md", "remote edit", "r2"); }
      else f.putRemote("note.md", "remote edit", "r2");
    }
    await f.native.reconcileAll();
    const localDocuments = (await f.native.localPaths()).map(f.read);
    assert.ok(localDocuments.includes(scenario.startsWith("local rename") ? "base" : "offline edit"));
    if (!scenario.startsWith("remote delete")) assert.ok(localDocuments.includes("remote edit"));
    assert.ok(!f.native.data.pathFailures || !Object.keys(f.native.data.pathFailures).length);
  });
}
test("remote rename preserves an untracked, unindexed occupant and syncs unrelated paths", async t => {
  const f = fixture(t); f.baseline();
  const occupant = "---\r\ntitle: café\r\n---\r\nunsynced target\r\n";
  f.put("target.md", occupant);
  const lookup = f.native.app.vault.getAbstractFileByPath;
  f.native.app.vault.getAbstractFileByPath = p => p === "target.md" ? null : lookup(p);
  f.remote.delete("note.md"); f.putRemote("target.md", "base", "r2");
  f.putRemote("incoming.md", "other remote note", "r1", "incoming");
  f.put("outgoing.md", "other local note");
  assert.equal(await f.native.reconcileAll(), true);
  assert.equal(f.read("target.md"), "base");
  assert.equal(fs.existsSync(path.join(f.root, "note.md")), false);
  const copies = Object.values(f.native.data.conflictCopies);
  assert.equal(copies.length, 1);
  assert.equal(copies[0].path, "target.md");
  assert.deepEqual(f.native.view().conflicts, [{ path: "target.md", copy: copies[0].copy }]);
  assert.match(copies[0].copy, /target \(conflict .* test-v\)\.md$/);
  assert.deepEqual(fs.readFileSync(path.join(f.root, copies[0].copy)), Buffer.from(occupant));
  assert.equal(f.remote.get(copies[0].copy).document, occupant);
  assert.equal(f.read("incoming.md"), "other remote note");
  assert.equal(f.remote.get("outgoing.md").document, "other local note");
  assert.equal(Object.keys(f.native.data.pathFailures ?? {}).length, 0);
  await f.native.reconcileAll();
  assert.equal(Object.values(f.native.data.conflictCopies).length, 1);
  assert.equal(f.read(copies[0].copy), occupant);
  await f.native.keepConflictCopies(copies[0].copy);
  assert.deepEqual(f.native.view().conflicts, []);
  assert.equal(f.read(copies[0].copy), occupant); assert.equal(f.read("target.md"), "base");
  assert.equal(f.remote.get(copies[0].copy).document, occupant);
});
test("Keep both accepts a synced edit to the preservation copy", async t => {
  const f = fixture(t);
  f.baseline();
  f.put("target.md", "local occupant");
  f.remote.delete("note.md");
  f.putRemote("target.md", "base", "r2");
  await f.pass();

  const conflicts = f.native.view().conflicts;
  assert.equal(conflicts.length, 1);
  const [{ copy }] = conflicts;
  f.put(copy, "reviewed draft");
  await f.native.keepConflictCopies(copy);
  assert.deepEqual(f.native.view().conflicts, conflicts, "the edit is still local");

  await f.pass();
  const synced = f.remote.get(copy);
  assert.equal(synced.document, "reviewed draft");
  f.remote.set(copy, { ...synced, confirmed: false });
  await f.native.keepConflictCopies(copy);
  assert.deepEqual(f.native.view().conflicts, conflicts, "optimistic bytes are insufficient");
  f.remote.set(copy, { ...synced, id: "replacement" });
  await f.native.keepConflictCopies(copy);
  assert.deepEqual(f.native.view().conflicts, conflicts, "a different item has the same bytes");
  f.remote.set(copy, synced);
  f.native.data.handledRejections = { pending: { path: "target.md", hash: digest("local occupant"), kind: "record", copy } };
  await f.native.keepConflictCopies(copy);
  assert.deepEqual(f.native.view().conflicts, conflicts, "a pending rejection still needs the preserved bytes");
  delete f.native.data.handledRejections.pending;
  await f.native.keepConflictCopies(copy);
  assert.deepEqual(f.native.view().conflicts, []);
  assert.equal(f.read(copy), "reviewed draft");
  assert.equal(f.remote.get(copy).document, "reviewed draft");
  assert.equal(f.read("target.md"), "base");
  assert.equal(f.remote.get("target.md").document, "base");
});
for (const vacated of ["moved", "deleted"]) test(`remote rename onto a tracked path ${vacated} in the batch converges within two passes`, async t => {
  const f = fixture(t); f.baseline();
  f.put("target.md", "old target");
  f.native.data.paths["target.md"] = { id: "target-id", kind: "record", revision: "r1", hash: digest("old target") };
  f.remote.delete("note.md"); f.putRemote("target.md", "base", "r2");
  if (vacated === "moved") f.putRemote("vacated.md", "old target", "r2", "target-id");
  f.putRemote("incoming.md", "independent", "r1", "incoming");
  assert.equal(await f.pass(), false);
  assert.equal(f.native.data.paths["note.md"].id, "original");
  assert.equal(f.read("note.md"), "base");
  assert.equal(f.read("incoming.md"), "independent");
  assert.equal(Object.keys(f.native.data.pathFailures ?? {}).length, 0);
  assert.equal(await f.pass(false, new Set(["incoming.md"])), true);
  assert.equal(f.read("target.md"), "base");
  assert.equal(fs.existsSync(path.join(f.root, "note.md")), false);
  if (vacated === "moved") assert.equal(f.read("vacated.md"), "old target");
  assert.equal(f.native.data.paths["target.md"].id, "original");
  assert.equal(Object.keys(f.native.data.pathFailures ?? {}).length, 0);
});
test("persistently blocked tracked renames report per-path failures without touching either source", async t => {
  const f = fixture(t); f.baseline(); f.put("target.md", "old target");
  f.native.data.paths["target.md"] = { id: "target-id", kind: "record", revision: "r1", hash: digest("old target") };
  f.remote.delete("note.md"); f.putRemote("target.md", "base", "r2");
  f.putRemote("note.md", "old target", "r2", "target-id");
  assert.equal(await f.pass(), false);
  f.putRemote("incoming.md", "unrelated", "r1", "incoming");
  assert.equal(await f.pass(), false);
  assert.equal(f.read("incoming.md"), "unrelated");
  assert.equal(f.read("note.md"), "base"); assert.equal(f.read("target.md"), "old target");
  assert.equal(f.native.data.pathFailures["note.md"].code, "remote_move_blocked");
  assert.equal(f.native.data.pathFailures["target.md"].code, "remote_move_blocked");
  assert.match(f.native.view().failures[0].detail, /occupies the rename destination/);
  assert.match(f.native.view().failures.find(failure => failure.path === "note.md").detail, /Destination: target.md/);
  f.put("outgoing.md", "still syncing");
  assert.equal(await f.pass(), false);
  assert.equal(f.remote.get("outgoing.md").document, "still syncing");
  assert.equal(f.native.data.paths["note.md"].id, "original");
  assert.equal(f.native.data.paths["target.md"].id, "target-id");
});
test("a deferred tracked rename schedules its own follow-up without another remote event", async t => {
  const f = fixture(t); f.baseline(); f.put("target.md", "old target");
  f.native.data.paths["target.md"] = { id: "target-id", kind: "record", revision: "r1", hash: digest("old target") };
  f.remote.delete("note.md"); f.putRemote("target.md", "base", "r2");
  const reconcile = f.native.reconcilePass.bind(f.native);
  let passes = 0;
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Deferred rename did not retry")), 2000);
    t.after(() => clearTimeout(timeout));
    f.native.reconcilePass = async (...args) => {
      try {
        const result = await reconcile(...args);
        if (++passes === 2) { clearTimeout(timeout); resolve(); }
        return result;
      } catch (error) { clearTimeout(timeout); reject(error); throw error; }
    };
    f.native.requestReconcile();
  });
  await f.native.jobs;
  assert.equal(passes, 2); assert.equal(f.read("target.md"), "base");
  assert.equal(Object.keys(f.native.data.pathFailures ?? {}).length, 0);
});
test("a folder blocking a remote rename is a retried path failure, cleared when vacated", async t => {
  const f = fixture(t); f.baseline(); fs.mkdirSync(path.join(f.root, "target.md"));
  f.remote.delete("note.md"); f.putRemote("target.md", "base", "r2");
  assert.equal(await f.pass(), false);
  assert.equal(await f.pass(), false);
  assert.equal(f.native.data.pathFailures["note.md"].code, "remote_move_blocked");
  assert.equal(f.read("note.md"), "base");
  fs.rmdirSync(path.join(f.root, "target.md"));
  assert.equal(await f.pass(), true);
  assert.equal(f.read("target.md"), "base");
  assert.equal(Object.keys(f.native.data.pathFailures).length, 0);
});
test("waiting for the source vault index does not stop unrelated sync", async t => {
  const f = fixture(t); f.baseline();
  const lookup = f.native.app.vault.getAbstractFileByPath;
  f.native.app.vault.getAbstractFileByPath = p => p === "note.md" ? null : lookup(p);
  f.remote.delete("note.md"); f.putRemote("target.md", "base", "r2");
  f.putRemote("incoming.md", "unrelated", "r1", "incoming");
  assert.equal(await f.native.reconcileAll(), false);
  assert.equal(f.native.data.pathFailures["note.md"].code, "vault_index_pending");
  assert.equal(f.read("incoming.md"), "unrelated"); assert.equal(f.read("note.md"), "base");
  assert.equal(fs.existsSync(path.join(f.root, "target.md")), false);
  f.native.app.vault.getAbstractFileByPath = lookup;
  assert.equal(await f.native.reconcileAll(), true);
  assert.equal(f.read("target.md"), "base");
  assert.equal(Object.keys(f.native.data.pathFailures).length, 0);
});
test("an occupant changed during preservation is never removed for a remote rename", async t => {
  const f = fixture(t); f.baseline(); f.put("target.md", "original occupant");
  f.remote.delete("note.md"); f.putRemote("target.md", "base", "r2");
  const preserve = f.native.preserveConflict.bind(f.native);
  f.native.preserveConflict = async (...args) => { const copy = await preserve(...args); f.put("target.md", "new occupant edit"); return copy; };
  f.putRemote("incoming.md", "unrelated", "r1", "incoming");
  assert.equal(await f.native.reconcileAll(), false);
  assert.equal(f.native.data.pathFailures["note.md"].code, "local_changed");
  assert.equal(f.read("note.md"), "base"); assert.equal(f.read("target.md"), "new occupant edit");
  const [copy] = Object.values(f.native.data.conflictCopies);
  assert.equal(f.read(copy.copy), "original occupant");
  assert.equal(f.remote.get(copy.copy).document, "original occupant");
  assert.equal(f.read("incoming.md"), "unrelated");
});
test("a refused preservation upload leaves both rename paths untouched and retries the same copy", async t => {
  const f = fixture(t); f.baseline(); f.put("target.md", "unsynced occupant");
  f.remote.delete("note.md"); f.putRemote("target.md", "base", "r2");
  f.putRemote("incoming.md", "unrelated", "r1", "incoming");
  const call = f.native.call;
  f.native.call = async (method, ...args) => {
    if (method === "create") throw Object.assign(new Error("Collection full"), { code: "quota_exceeded" });
    return call(method, ...args);
  };
  assert.equal(await f.native.reconcileAll(), false);
  assert.equal(f.read("note.md"), "base"); assert.equal(f.read("target.md"), "unsynced occupant");
  assert.equal(f.read("incoming.md"), "unrelated");
  const [copy] = Object.values(f.native.data.conflictCopies);
  assert.equal(f.read(copy.copy), "unsynced occupant");
  assert.equal(f.native.data.pathFailures["note.md"].code, "quota_exceeded");
  await f.native.keepConflictCopies(copy.copy);
  assert.equal(Object.values(f.native.data.conflictCopies).length, 1);
  assert.equal(f.native.mirroring, true);
  f.native.call = call;
  assert.equal(await f.native.reconcileAll(), true);
  assert.equal(f.read("target.md"), "base");
  assert.equal(f.remote.get(copy.copy).document, "unsynced occupant");
  assert.equal(Object.values(f.native.data.conflictCopies).length, 1);
  assert.equal(Object.keys(f.native.data.pathFailures).length, 0);
});
test("a refused local rename is per-path, retains its baseline and waits for retry", async t => {
  const f = fixture(t); f.baseline();
  fs.renameSync(path.join(f.root, "note.md"), path.join(f.root, "moved.md"));
  f.putRemote("incoming.md", "unrelated", "r1", "incoming");
  const call = f.native.call; let refused = 0;
  f.native.call = async (method, ...args) => {
    if (method === "replace") { refused++; throw Object.assign(new Error("Not allowed"), { code: "forbidden" }); }
    return call(method, ...args);
  };
  assert.equal(await f.native.reconcileAll(), false);
  assert.equal(f.read("moved.md"), "base"); assert.equal(f.remote.get("note.md").document, "base");
  assert.equal(f.read("incoming.md"), "unrelated");
  assert.equal(f.native.data.paths["note.md"].id, "original");
  assert.equal(f.native.data.pathFailures["moved.md"].code, "forbidden");
  assert.equal(await f.native.reconcileAll(), false); assert.equal(refused, 1);
  f.native.call = call;
  assert.equal(await f.native.reconcileAll(false, undefined, true), true);
  assert.equal(f.remote.has("note.md"), false); assert.equal(f.remote.get("moved.md").document, "base");
  assert.equal(Object.keys(f.native.data.pathFailures).length, 0);
});
test("starting the mirror removes downloads interrupted by a killed app, once per load", async t => {
  const f = fixture(t);
  const incoming = path.join(f.root, ".mdbase", "incoming");
  fs.mkdirSync(incoming, { recursive: true });
  fs.writeFileSync(path.join(incoming, "11111111-dead.tmp"), Buffer.alloc(4096));
  fs.writeFileSync(path.join(incoming, "notes.txt"), "not a staging copy");
  const call = f.native.call;
  let leftAtWatch;
  f.native.call = async (method, ...args) => {
    if (method === "watch") { leftAtWatch = fs.readdirSync(incoming).sort(); return true; }
    return call(method, ...args);
  };
  await f.native.startMirror();
  assert.deepEqual(leftAtWatch, ["notes.txt"], "swept before the first pass can start a download");
  // A restarted mirror in the same load may have a transfer running: leave it.
  fs.writeFileSync(path.join(incoming, "22222222-active.tmp"), Buffer.alloc(16));
  await f.native.startMirror();
  assert.deepEqual(fs.readdirSync(incoming).sort(), ["22222222-active.tmp", "notes.txt"]);
});
test("a vault without an incoming folder starts the mirror normally", async t => {
  const f = fixture(t);
  const call = f.native.call;
  f.native.call = async (method, ...args) => method === "watch" ? true : call(method, ...args);
  await f.native.startMirror();
  assert.equal(fs.existsSync(path.join(f.root, ".mdbase", "incoming")), false);
});
test("crash after upload submission resumes saved bytes with the same identity", async t => {
  const f = fixture(t); f.put("image.bin", "original bytes");
  const identities = [];
  f.native.call = async (method, ...args) => {
    assert.equal(method, "upload"); identities.push(args[4]);
    throw Object.assign(new Error("timeout"), { code: "outcome_unknown" });
  };
  await assert.rejects(f.native.push("image.bin", await f.native.local("image.bin")));
  assert.equal(identities.length, 2);
  assert.deepEqual(identities[0], identities[1]);
  f.put("image.bin", "new edit after crash");
  f.native.data = await f.native.readData();
  f.native.call = async (method, ...args) => {
    if (method === "uploadForget") return true;
    assert.equal(method, "upload"); assert.equal(args[4].transferId, identities[0].transferId); assert.equal(args[4].mutationId, identities[0].mutationId);
    assert.equal(Buffer.from(args[1]).toString(), "original bytes");
    return { id: "attachment", path: "image.bin", digest: digest("original bytes"), confirmed: true };
  };
  await f.native.resumeUploads();
  assert.equal(f.read("image.bin"), "new edit after crash");
  assert.equal(f.native.data.paths["image.bin"].hash, digest("original bytes"));
  assert.deepEqual(f.native.data.uploads, {});
});
test("crash after conflict publication reuses the journaled copy", async t => {
  const f = fixture(t); f.baseline(); f.put("note.md", "offline edit"); f.putRemote("note.md", "remote edit", "r2");
  const call = f.native.call; let failed = false;
  f.native.call = async (method, ...args) => {
    const result = await call(method, ...args);
    if (method === "create" && !failed) { failed = true; throw Object.assign(new Error("crash after confirmation"), { code: "outcome_unknown" }); }
    return result;
  };
  await f.native.reconcileAll();
  assert.ok(Object.keys(f.native.data.conflictCopies).length);
  f.native.data = await f.native.readData(); f.native.call = call;
  await f.native.reconcileAll();
  const copies = (await f.native.localPaths()).filter(p => p.includes("(conflict "));
  assert.equal(copies.length, 1); assert.equal(f.read(copies[0]), "offline edit"); assert.equal(f.read("note.md"), "remote edit");
});
test("one recovery pass preserves the local edit when the remote conflict copy changed during a restart", async t => {
  const f = fixture(t);
  f.baseline();
  f.put("note.md", "offline edit");
  f.putRemote("note.md", "remote edit", "r2");
  const pull = f.native.pull.bind(f.native);
  f.native.pull = async () => { throw new Error("interrupted before applying the remote winner"); };
  assert.equal(await f.native.reconcileAll(), false);
  f.native.data = await f.native.readData();
  const old = Object.values(f.native.data.conflictCopies)[0].copy;
  const id = f.remote.get(old).id;
  assert.equal(f.native.data.paths[old].id, id, "the old copy was confirmed before the restart");
  f.putRemote(old, "another device's edit", "r3", id);
  f.native.pull = pull;
  assert.equal(await f.native.reconcileAll(), true);
  assert.equal(f.read("note.md"), "remote edit");
  assert.equal(f.remote.get(old).document, "another device's edit");
  const preserved = [...f.remote.values()].filter(r => r.document === "offline edit");
  assert.equal(preserved.length, 1);
  assert.notEqual(preserved[0].path, old);
  assert.equal(f.read(preserved[0].path), "offline edit");
});

test("handover removes only its own marker after reconcile, drain and stop", async t => {
  const f = fixture(t), order = []; f.native.data.collectionId = "collection";
  f.native.data.markerSince = 1; await f.native.writeMarker();
  f.native.reconcileAll = async () => { order.push("reconcile"); return true; };
  f.native.call = async method => { order.push(method); assert.ok(fs.existsSync(f.native.markerPath)); };
  await f.native.handover();
  assert.deepEqual(order, ["reconcile", "unwatch", "drain", "stop"]); assert.equal(fs.existsSync(f.native.markerPath), false);
});
test("a finished handover is its own calm state, which later SDK notices don't replace (prod F5)", async t => {
  const f = fixture(t), seen = []; f.native.data.collectionId = "collection";
  f.native.data.markerSince = 1; await f.native.writeMarker();
  f.native.changed = (text, phase) => seen.push([text, phase.kind]);
  f.native.reconcileAll = async () => true;
  f.native.call = async () => {};
  await f.native.handover();
  assert.deepEqual(seen.at(-1), ["Obsidian has stopped syncing this vault. To keep it syncing, add this folder in the mdbase app and pick the same collection.", "handed_over"]);
  await f.native.onPhase({ kind: "closed" });
  assert.equal(f.native.phase.kind, "handed_over");
  assert.equal(seen.at(-1)[1], "handed_over");
});
test("start over signs out of an unfinished sign-in only when nothing can be lost (prod F1)", async t => {
  const f = fixture(t), calls = [];
  f.native.mirroring = false;
  f.native.data.markerSince = 1; await f.native.writeMarker();
  const marker = fs.readFileSync(f.native.markerPath, "utf8");
  const stuck = { kind: "problem", collectionId: null, problem: { key: "recovery_required", action: "reload" } };
  // The SDK's sign-out ends the stop (it publishes signed_out before replying).
  f.native.call = async (method, ...args) => { calls.push([method, ...args]); if (method === "signOut") f.native.phase = { kind: "signed_out" }; return {}; };
  f.native.phase = stuck;
  assert.equal(f.native.canStartOver, true);
  await f.native.startOver();
  assert.deepEqual(calls, [["signOut"]], "the SDK's own sign-out, never with discard");
  f.native.phase = stuck;
  assert.equal(fs.readFileSync(f.native.markerPath, "utf8"), marker, "this vault's marker is kept as it was");
  assert.equal(f.native.data.vaultId, "test-vault", "the journal is kept");
  // Anything bound, synced or waiting rules it out.
  const unsafe = [
    d => { d.collectionId = "c"; }, d => { d.cursor = "9"; }, d => { d.paths["a.md"] = { id: "x", kind: "record", revision: "r", hash: "h" }; },
    d => { d.uploads = { "a.png": { transferId: "t", mutationId: "m", hash: "h" } }; }, d => { d.pendingPaths = { "a.md": 1 }; },
    d => { d.sending = { "a.md": "h" }; }, d => { d.handledRejections = { m: { path: "a.md", hash: "h", kind: "record" } }; },
    d => { d.conflictCopies = { k: { path: "a.md", hash: "h", copy: "b.md", kind: "record" } }; }, d => { d.pathFailures = { "a.md": { signature: "s" } }; },
  ];
  for (const change of unsafe) {
    const saved = JSON.parse(JSON.stringify(f.native.data));
    change(f.native.data);
    assert.equal(f.native.canStartOver, false, String(change));
    await f.native.startOver();
    f.native.data = saved;
  }
  f.native.phase = { kind: "ready", collectionId: "c" };
  assert.equal(f.native.canStartOver, false, "only from a stop");
  f.native.phase = { kind: "problem", collectionId: null, problem: {} }; f.native.mirroring = true;
  assert.equal(f.native.canStartOver, false);
  assert.equal(calls.length, 1);
});
test("sign in again and try again go to the SDK's own calls (prod F1)", async t => {
  const f = fixture(t), calls = [];
  f.native.call = async (method, ...args) => { calls.push([method, ...args]); return {}; };
  f.native.phase = { kind: "problem", collectionId: null, problem: { key: "refused", action: "sign_in" } };
  await f.native.signIn();
  // The SDK started but stayed in the same stop: the press must not look like it did nothing.
  await assert.rejects(f.native.retry(), /Tried again, but sync still can't continue\./);
  f.native.phase = { kind: "needs_approval", collectionId: "c" };
  await f.native.requestAccess();
  await f.native.retry();
  assert.deepEqual(calls, [["signIn"], ["start"], ["approve", "c"]], "retry only from a stop");
});
test("a stop the plugin noticed reads plainly, without the old 'Check Sync' tail (prod F4)", async t => {
  const f = fixture(t), seen = [];
  f.native.changed = text => seen.push(text);
  f.native.fail("ownership", new Error("Folder owned elsewhere (or ownership marker missing); waiting. Never remove another host's marker."));
  assert.equal(seen.at(-1), "Sync stopped. Another app may be syncing this folder, so Obsidian is waiting. Your files here are untouched.");
  f.native.fail("sync", { code: "unavailable" });
  assert.equal(seen.at(-1), "Sync stopped. Couldn't reach mdbase right now. Your files here are untouched. Check your connection and try again.");
  f.native.fail("sync", { code: "rate_limited" });
  assert.equal(seen.at(-1), "Sync stopped. mdbase is busy right now. Your files here are untouched. Wait a moment and try again.");
  f.native.fail("sync", { code: "timeout" });
  assert.equal(seen.at(-1), "Sync stopped. mdbase took too long to answer. Your files here are untouched. Try again in a moment.");
  f.native.fail("sync", { code: "conflict", reason: "revision" });
  assert.equal(seen.at(-1), "Sync stopped. Something went wrong (conflict revision). Your files here are untouched.");
  f.native.fail("sync", new Error("boom"));
  assert.equal(seen.at(-1), "Sync stopped. Something went wrong. Your files here are untouched.");
  for (const text of seen) assert.doesNotMatch(text, /: |\.\.|Check Sync/);
});
test("failed drain retains the marker and all local files", async t => {
  const f = fixture(t); f.native.data.collectionId = "collection"; f.native.data.markerSince = 1; await f.native.writeMarker(); f.put("note.md", "unsent");
  f.native.reconcileAll = async () => true;
  f.native.call = async method => { if (method === "drain") throw new Error("offline"); };
  await f.native.handover();
  assert.ok(fs.existsSync(f.native.markerPath)); assert.equal(f.read("note.md"), "unsent");
});
test("RPC timeout joins the running SDK upload instead of enqueueing another", async () => {
  const uploads = new RetryUploads(); const identity = { transferId: "transfer", mutationId: "mutation" };
  let finish, calls = 0; const promise = new Promise(resolve => { finish = resolve; });
  const send = () => { calls++; return promise; };
  const first = uploads.run(identity, send), second = uploads.run(identity, send);
  assert.equal(first, second); finish("receipt"); assert.equal(await second, "receipt"); assert.equal(calls, 1);
  let tries = 0; await retryUpload(async () => { if (!tries++) throw { code: "outcome_unknown" }; return true; });
  assert.equal(tries, 2);
});
test("ownership selection never falls back because desktop is unreachable or stale", () => {
  assert.equal(folderHost(null), "plugin");
  assert.equal(folderHost({ host: "obsidian" }), "plugin");
  assert.equal(folderHost({ host: "daemon", heartbeat_ms: 0 }), "desktop");
  for (const marker of [{}, [], { host: "other" }, "invalid"]) assert.equal(folderHost(marker), "wait");
});
test("controller starts the SDK only without a desktop marker and changes both directions", async t => {
  const f = fixture(t), events = [];
  let created = 0;
  const controller = new SyncController({ vaultPath: () => f.root, vaultTopLevel: () => [], workspace: () => ({}), binaryOverride: () => path.join(f.root, "missing-cli"), appVersion: "test", openUrl() {},
    createNative: async (_changed, id) => { created++; events.push(id); return { load() {}, unload() { events.push("stopped"); } }; },
  }, false);
  controller.stopped = false;
  t.after(() => controller.stop());
  await controller.refresh(); assert.equal(created, 1); assert.ok(controller.snapshot.direct);
  fs.mkdirSync(path.join(f.root, ".mdbase"), { recursive: true });
  const marker = path.join(f.root, ".mdbase/host.json");
  fs.writeFileSync(marker, JSON.stringify({ host: "daemon", collection_id: "same-collection", heartbeat_ms: 0 }));
  await controller.refresh(); assert.equal(controller.native, null); assert.equal(controller.snapshot.direct, undefined); assert.ok(events.includes("stopped"));
  await controller.refresh(); assert.equal(created, 1, "unreachable/stale desktop is never permission to take ownership");
  assert.equal(controller.snapshot.daemon, "daemon_status_unknown");
  assert.equal(controller.snapshot.error.reason, "not_installed");
  const status = { account: { signed_in: true }, collections: [] };
  controller.cli.status = async () => status;
  await controller.refresh(); assert.equal(controller.snapshot.daemon, "daemon_status_unknown");
  status.collections.push({ id: "same-collection", root: f.root, mode: "synced", state: "ready", notices: [] });
  controller.ensureLink = async () => {};
  await controller.refresh(); assert.equal(controller.snapshot.daemon, "running");
  assert.equal(controller.snapshot.collection.state, "ready");
  fs.unlinkSync(marker); await controller.refresh(); assert.equal(created, 2); assert.equal(events.at(-1), "same-collection");
  fs.writeFileSync(marker, "unreadable JSON"); await controller.refresh(); assert.equal(controller.native, null); assert.equal(created, 2);
});
/** A host on `root` given another vault's saved journal. */
function copiedTo(f, root, saved) {
  const app = { ...f.native.app, vault: { ...f.native.app.vault, adapter: new FileSystemAdapter(root) } };
  const other = new NativeSync(app, {}, () => {}); other.root = root; other.data = structuredClone(saved); other.log = () => {};
  return other;
}
test("copied vault journals cannot share a writable SDK namespace", async t => {
  const f = fixture(t); f.native.bindVault();
  f.native.data.collectionId = "c1"; f.native.data.cursor = "k"; f.native.data.device = { skip: ["video"], folders: [] };
  const saved = structuredClone(f.native.data);
  const otherRoot = path.join(f.root, "another-vault"); fs.mkdirSync(otherRoot);
  const other = copiedTo(f, otherRoot, saved);
  assert.throws(() => other.bindVault(), e => e.code === "folder_owned" && e.owner === "copied" && e.takeover === true && !/sync-state|host\b|replica/.test(e.message));
  assert.equal(other.data.vaultId, saved.vaultId, "refusal does not reset or discard the old journal");
  // Set up sync here: a new identity; only this device's file choices stay.
  other.bindVault(true);
  assert.notEqual(other.data.vaultId, saved.vaultId);
  assert.equal(other.data.collectionId, undefined); assert.equal(other.data.cursor, undefined); assert.equal(other.data.port, undefined);
  assert.deepEqual(other.data.device, saved.device);
  assert.equal(other.data.vaultLocation, other.host.location());
});
test("copied settings that never synced start afresh without asking", async t => {
  const f = fixture(t); f.native.bindVault(); const saved = structuredClone(f.native.data);
  const otherRoot = path.join(f.root, "another-vault"); fs.mkdirSync(otherRoot);
  const other = copiedTo(f, otherRoot, saved);
  other.bindVault();
  assert.notEqual(other.data.vaultId, saved.vaultId, "never the original vault's sign-in or storage");
});
test("a vault moved or renamed on this device keeps syncing as before", async t => {
  const f = fixture(t);
  const oldRoot = path.join(f.root, "old-place"); fs.mkdirSync(oldRoot);
  const before = copiedTo(f, oldRoot, f.native.data); before.bindVault();
  before.data.collectionId = "c1"; before.data.cursor = "k";
  const saved = structuredClone(before.data);
  const newRoot = path.join(f.root, "new-place"); fs.renameSync(oldRoot, newRoot);
  const after = copiedTo(f, newRoot, saved);
  after.bindVault();
  assert.equal(after.data.vaultId, saved.vaultId); assert.equal(after.data.collectionId, "c1"); assert.equal(after.data.cursor, "k");
  assert.equal(after.data.vaultLocation, after.host.location());
});
test("a vault reuses its saved port and refuses to move when it is occupied", async t => {
  const f = fixture(t); await f.native.startServer(); const port = f.native.data.port;
  assert.equal((await fetch(f.native.origin)).status, 403, "untrusted pages cannot load the authenticated iframe without its memory-only capability");
  await new Promise(resolve => f.native.host.server.close(resolve));
  f.native.data = await f.native.readData(); await f.native.startServer(); assert.equal(f.native.data.port, port);
  const other = new NativeSync(f.native.app, {}, () => {}); other.data = { port }; other.persist = () => {};
  await assert.rejects(other.startServer(), /not switching origins/);
  await new Promise(resolve => f.native.host.server.close(resolve));
});
test("50 MiB download crosses bridge in at most 4 MiB replies with one outstanding pull", async t => {
  const f = fixture(t), size = 50 * 1024 * 1024; let produced = 0, largest = 0, outstanding = 0, peak = 0;
  const hash = createHash("sha256");
  const stream = new DownloadPull((async function* () {
    while (produced < size) { const chunk = new Uint8Array(Math.min(BRIDGE_CHUNK_BYTES, size - produced)).fill(73); produced += chunk.length; hash.update(chunk); yield chunk; }
  })());
  const expected = createHash("sha256"); for (let n = 0; n < 50; n++) expected.update(Buffer.alloc(1024 * 1024, 73));
  const channel = new MessageChannel(); let resolveReply;
  t.after(() => { channel.port1.close(); channel.port2.close(); });
  channel.port1.on("message", reply => resolveReply(reply));
  channel.port2.on("message", async () => {
    const reply = await stream.next();
    channel.port2.postMessage(reply, reply.bytes ? [reply.bytes.buffer] : []);
  });
  const pullRpc = () => new Promise(resolve => { resolveReply = resolve; channel.port1.postMessage({ method: "downloadNext" }); });
  const target = path.join(f.root, "large.bin");
  await stageDownload({ directory: path.join(f.root, ".mdbase/incoming"), digest: `sha256:${expected.digest("hex")}`,
    next: async () => { outstanding++; peak = Math.max(peak, outstanding); const reply = await pullRpc(); outstanding--; largest = Math.max(largest, reply.bytes?.length ?? 0); return reply; },
    publish: async staged => fs.renameSync(staged, target), close: () => stream.close(),
  });
  assert.equal(fs.statSync(target).size, size); assert.equal(produced, size); assert.equal(peak, 1); assert.equal(largest, BRIDGE_CHUNK_BYTES);
});
for (const failure of ["verified EOF rejects", "digest mismatch"]) test(failure + " discards provisional bytes and leaves vault file untouched", async t => {
  const f = fixture(t); f.put("attachment.bin", "existing bytes");
  const stream = new DownloadPull((async function* () { yield new Uint8Array([1, 2, 3]); if (failure.startsWith("verified")) throw new Error("verification failed"); })());
  await assert.rejects(stageDownload({ directory: path.join(f.root, ".mdbase/incoming"), digest: digest("different bytes"), next: () => stream.next(),
    publish: async staged => fs.renameSync(staged, path.join(f.root, "attachment.bin")), close: () => stream.close(),
  }));
  assert.equal(f.read("attachment.bin"), "existing bytes"); assert.deepEqual(fs.readdirSync(path.join(f.root, ".mdbase/incoming")), []);
});

test("definitions sync as definitions, before the notes that use them", async t => {
  const f = fixture(t), order = [];
  f.put("mdbase.yaml", JSON.stringify({ settings: { types_folder: "_types" } }));
  f.put("_types/book.md", "---\nname: book\n---\n");
  f.put("Library/Dune.md", "---\ntype: book\n---\n");
  const call = f.native.call;
  f.native.call = async (method, ...args) => {
    if (["create", "resourcePut", "upload"].includes(method)) order.push(`${method} ${args[0]}`);
    if (method === "create" && !f.resources.has("_types/book.md")) throw Object.assign(new Error("unknown type"), { code: "invalid_record" });
    return call(method, ...args);
  };
  assert.equal(await f.native.reconcileAll(), true);
  assert.deepEqual(order, ["resourcePut mdbase.yaml", "resourcePut _types/book.md", "create Library/Dune.md"]);
  assert.equal(f.native.data.paths["_types/book.md"].kind, "resource");
  assert.ok(!f.remote.has("_types/book.md") && !f.remote.has("mdbase.yaml"), "never sent as records or files");
});
test("hidden, node_modules and settings.exclude paths are never sent", async t => {
  const f = fixture(t), sent = [];
  f.put("mdbase.yaml", JSON.stringify({ settings: { exclude: ["drafts/**", "*.tmp"] } }));
  for (const p of [".gitignore", "node_modules/x/index.md", "drafts/a/b.md", "scratch.tmp", "keep.md"]) f.put(p, "text");
  const call = f.native.call;
  f.native.call = async (method, ...args) => { if (["create", "upload"].includes(method)) sent.push(args[0]); return call(method, ...args); };
  assert.equal(await f.native.reconcileAll(), true);
  assert.deepEqual(sent, ["keep.md"]);
  assert.deepEqual(f.native.view().failures, []);
});
test("a refused note doesn't stop the others and retries once the definitions change", async t => {
  const f = fixture(t); f.put("bad.md", "bad"); f.put("good.md", "good"); f.putResource("_types/note.md", "v1");
  f.native.data.paths["_types/note.md"] = { id: "_types/note.md", kind: "resource", revision: "res-1", hash: digest("v1") };
  f.put("_types/note.md", "v1");
  const call = f.native.call; let strict = true;
  f.native.call = async (method, ...args) => {
    if (method === "create" && args[0] === "bad.md" && strict)
      throw Object.assign(new Error("invalid"), { code: "invalid_record", issues: [{ code: "missing_required", severity: "error", message: "Missing required field title" }] });
    return call(method, ...args);
  };
  assert.equal(await f.native.reconcileAll(), false);
  assert.ok(f.remote.has("good.md"));
  assert.deepEqual(f.native.view().failures.map(x => [x.path, x.title, x.detail]), [["bad.md", "Doesn't match its type", "Missing required field title. Fix the note and it will sync."]]);
  assert.equal(await f.native.reconcileAll(), false, "unchanged input is not resent");
  strict = false; f.putResource("_types/note.md", "v2"); // the type changed elsewhere
  assert.equal(await f.native.reconcileAll(), true);
  assert.ok(f.remote.has("bad.md")); assert.equal(f.read("_types/note.md"), "v2");
});
test("a refused or misclassified saved upload is dropped instead of failing every pass", async t => {
  const f = fixture(t); const uploadsDir = path.join(f.root, ".mdbase/uploads"); fs.mkdirSync(uploadsDir, { recursive: true });
  const ids = { ".gitignore": "11111111-1111-1111-1111-111111111111", "image.bin": "22222222-2222-2222-2222-222222222222" };
  f.native.data.uploads = {};
  for (const [p, id] of Object.entries(ids)) {
    f.put(p, "bytes"); fs.writeFileSync(path.join(uploadsDir, id), "bytes");
    f.native.data.uploads[p] = { transferId: id, mutationId: id, hash: digest("bytes") };
  }
  const calls = [];
  f.native.call = async (method, ...args) => {
    calls.push(`${method} ${args[0]}`);
    if (method === "upload") throw Object.assign(new Error("refused"), { code: "invalid_request" });
    return true;
  };
  await f.native.resumeUploads();
  assert.deepEqual(f.native.data.uploads, {});
  assert.ok(!calls.includes("upload .gitignore"), "an excluded path is never resent");
  assert.equal(f.read(".gitignore"), "bytes"); assert.equal(f.read("image.bin"), "bytes");
});
test("a definition changed on both sides waits for the user's choice, without a conflict copy", async t => {
  const f = fixture(t); const p = "_types/book.md";
  f.putResource(p, "base"); f.put(p, "base");
  f.native.data.paths[p] = { id: p, kind: "resource", revision: "res-1", hash: digest("base") };
  f.put(p, "local edit"); f.putResource(p, "remote edit");
  assert.equal(await f.native.reconcileAll(), false);
  const [failure] = f.native.view().failures;
  assert.equal(failure.path, p); assert.equal(failure.choose, true);
  assert.deepEqual(fs.readdirSync(path.join(f.root, "_types")), ["book.md"], "no second type file");
  f.native.admitting = true;
  await f.native.resolveDefinition(p, "remote"); await f.native.jobs;
  assert.equal(f.read(p), "remote edit"); assert.deepEqual(f.native.view().failures, []);
  const [stamp] = fs.readdirSync(path.join(f.root, ".mdbase/replaced"));
  assert.equal(fs.readFileSync(path.join(f.root, ".mdbase/replaced", stamp, p), "utf8"), "local edit");
});
test("first sync asks before combining a vault and a collection that both have notes", async t => {
  const f = fixture(t), phase = { kind: "ready", collectionId: "c1", collections: [{ id: "c1", name: "Test" }] };
  f.native.phase = phase; f.put("mine.md", "mine");
  assert.equal(await f.native.needsMergeConfirmation(phase), false, "empty collection: nothing to combine");
  f.putRemote("theirs.md", "theirs");
  assert.equal(await f.native.needsMergeConfirmation(phase), true);
  assert.deepEqual(f.native.view().merge, { collectionId: "c1", name: "Test", local: 1, remote: 1 });
  f.native.data.mergeConfirmed = "c1";
  assert.equal(await f.native.needsMergeConfirmation(phase), false, "asked once per collection");
  f.native.data.mergeConfirmed = undefined; f.native.data.cursor = "after-first-sync";
  assert.equal(await f.native.needsMergeConfirmation(phase), false, "never asked again once synced");
});

test("a failure recorded when a definition was sent as a note doesn't block it now", async t => {
  const f = fixture(t); f.put("_types/book.md", "type");
  // What an earlier build saved after sending it as a record and being refused.
  f.native.data.pathFailures = { "_types/book.md": { signature: JSON.stringify([digest("type"), undefined, undefined, undefined]), code: "invalid_request", reason: "not_a_record_path" } };
  assert.equal(await f.native.reconcileAll(), true);
  assert.equal(f.resources.get("_types/book.md")?.document, "type");
});

test("leaving a folder out forgets it here without deleting anything, and turning it back on restores it", async t => {
  const f = fixture(t); f.baseline("Archive/note.md");
  await f.native.setDevice({ skip: [], folders: ["Archive"] });
  assert.equal(f.native.data.paths["Archive/note.md"], undefined, "no synced state for a skipped path");
  assert.equal(f.read("Archive/note.md"), "base", "the local copy stays");
  assert.ok(f.remote.has("Archive/note.md"), "the collection keeps it");
  fs.rmSync(path.join(f.root, "Archive/note.md"));
  await f.native.reconcileAll();
  assert.ok(f.remote.has("Archive/note.md"), "deleting a skipped file here is not a delete");
  await f.native.setDevice({ skip: [], folders: [] });
  assert.equal(f.read("Archive/note.md"), "base", "turning the folder back on brings it here again");
  assert.equal(f.native.activity[0].kind, "downloaded");
});

test("moving a note into a folder this device leaves out is a move for other devices", async t => {
  const f = fixture(t); f.baseline("note.md");
  await f.native.setDevice({ skip: [], folders: ["Archive"] });
  fs.mkdirSync(path.join(f.root, "Archive"));
  fs.renameSync(path.join(f.root, "note.md"), path.join(f.root, "Archive/note.md"));
  await f.native.reconcileAll();
  assert.deepEqual([...f.remote.keys()], ["Archive/note.md"], "moved, not deleted");
  assert.equal(f.native.data.paths["Archive/note.md"], undefined);
  assert.equal(f.native.data.paths["note.md"], undefined);
  assert.deepEqual([f.native.activity[0].kind, f.native.activity[0].to], ["moved", "Archive/note.md"]);
});

test("a note moved elsewhere into a folder this device leaves out goes from here only", async t => {
  const f = fixture(t); f.baseline("note.md");
  await f.native.setDevice({ skip: [], folders: ["Archive"] });
  f.remote.delete("note.md"); f.putRemote("Archive/note.md", "base", "r2");
  await f.native.reconcileAll();
  assert.equal(fs.existsSync(path.join(f.root, "note.md")), false, "removed here");
  assert.equal(fs.existsSync(path.join(f.root, "Archive/note.md")), false, "not downloaded into the skipped folder");
  assert.ok(f.remote.has("Archive/note.md"), "kept in the collection");
});
test("an edit whose send was cut off by a reload is not a conflict when the server kept it", async t => {
  for (const known of [true, false]) {
    const f = fixture(t);
    if (known) f.baseline(); else f.put("note.md", "base");
    // The server applies the send, but the reply never arrives (plugin unloads).
    const call = f.native.call;
    f.native.call = async (method, ...args) => {
      if (method === "replace" || method === "create") { await call(method, ...args); throw new Error("unloaded"); }
      return call(method, ...args);
    };
    f.put("note.md", "typed i");
    await assert.rejects(f.native.push("note.md", await f.native.local("note.md"), known ? f.remote.get("note.md") && { ...f.remote.get("note.md"), kind: "record", hash: digest("base") } : undefined));
    f.native.call = call;
    // Reload: state comes back from disk, and typing continued meanwhile.
    f.native.data = await f.native.readData();
    f.put("note.md", "typed it");
    await f.native.reconcileAll();
    assert.equal(f.remote.get("note.md").document, "typed it", known ? "the newer edit is sent on" : "a cut-off create is adopted");
    assert.deepEqual(fs.readdirSync(f.root).filter(n => /conflict/.test(n)), [], "no conflict copy");
    assert.deepEqual(f.native.data.sending, {});
  }
});
test("files the collection's own settings leave out are neither sent, fetched nor deleted", async t => {
  const f = fixture(t);
  f.put("clip.mp4", "local video"); f.put("photo.png", "local image"); f.put("note.md", "note");
  const sent = [], call = f.native.call;
  f.native.call = async (method, ...args) => {
    if (method === "inclusion") return { include: ["image", "audio", "pdf", "other"], maxSize: 5 };
    if (method === "filesAll") return [{ id: "v2", path: "remote.mp4", size: 3, digest: digest("abc"), confirmed: true }];
    if (["create", "upload"].includes(method)) sent.push(args[0]);
    return call(method, ...args);
  };
  await f.native.reconcileAll();
  assert.deepEqual(sent, ["note.md"], "neither the video nor the image over the size limit is sent");
  assert.equal(f.read("clip.mp4"), "local video", "a left-out file stays here");
  assert.ok(!fs.existsSync(path.join(f.root, "remote.mp4")), "a left-out file isn't fetched");
  assert.equal(f.native.totals.byCollection, 1);
  assert.equal(f.native.view().inclusion.maxSize, 5);
});
test("device choices that match no file yet survive a reload (QA-1)", async t => {
  const f = fixture(t); f.put("note.md", "n"); await f.native.reconcileAll();
  await f.native.setDevice({ skip: ["video"], folders: ["future-private"] });
  f.native.data = await f.native.readData();
  assert.deepEqual(f.native.device, { skip: ["video"], folders: ["future-private"] });
  f.put("future-private/secret.md", "s");
  await f.native.reconcileAll();
  assert.ok(!f.remote.has("future-private/secret.md"), "nothing in a left-out folder is sent after reload");
});
test("leaving out a folder of refused notes clears their records, so Last synced updates (QA-5)", async t => {
  const f = fixture(t); f.put("note.md", "n"); await f.native.reconcileAll();
  f.native.data.pathFailures = { "qa/bad.md": { signature: "x", code: "invalid_request", reason: "invalid_frontmatter" } };
  f.native.data.pendingPaths = { "qa/bad.md": Date.now() + 60_000 };
  f.native.data.sending = { "qa/bad.md": "sha256:abc" };
  f.put("qa/bad.md", "bad");
  f.native.lastSynced = null;
  await f.native.setDevice({ skip: [], folders: ["qa"] });
  assert.deepEqual([f.native.data.pathFailures, f.native.data.pendingPaths, f.native.data.sending], [{}, {}, {}]);
  assert.ok(f.native.lastSynced, "a clean full pass records Last synced");
});
test("a pending full-scan retry keeps the status busy when the SDK reports synced (QA-2)", async t => {
  const f = fixture(t); const seen = [];
  f.native.changed = text => seen.push(text);
  f.native.admitting = true; f.native.syncingFiles = false;
  f.native.phase = { kind: "ready", collectionId: "c" };
  f.native.reconcileRetryTimer = 1;
  await f.native.onPhase({ kind: "ready", collectionId: "c", sync: { state: "saved", connection: "online", health: null, pending: 0 } });
  assert.ok(!seen.includes("Everything is up to date."));
});
test("going offline during an upload reaches the UI without replacing the progress text (QA2-1)", async t => {
  const f = fixture(t); const seen = [];
  f.native.changed = (text, phase) => seen.push([text, phase.sync?.state]);
  f.native.admitting = true; f.native.syncingFiles = true;
  f.native.statusText = "Uploading 83 of 500 notes";
  f.native.phase = { kind: "ready", collectionId: "c", sync: { state: "saving", connection: "online", health: null, pending: 16 } };
  await f.native.onPhase({ kind: "ready", collectionId: "c", sync: { state: "saving", connection: "online", health: null, pending: 15 } });
  assert.deepEqual(seen, [], "routine progress during a pass is not republished");
  await f.native.onPhase({ kind: "ready", collectionId: "c", sync: { state: "saved_on_device", connection: "reconnecting", health: "unreachable", pending: 16 } });
  await f.native.onPhase({ kind: "ready", collectionId: "c", sync: { state: "saving", connection: "online", health: null, pending: 14 } });
  assert.deepEqual(seen, [["Uploading 83 of 500 notes", "saved_on_device"], ["Uploading 83 of 500 notes", "saving"]]);
});
test("an active pass publishes loss and recovery of reachability within one SDK state", async t => {
  const { native } = fixture(t);
  const seen = [];
  native.admitting = true;
  native.syncingFiles = true;
  native.statusText = "Uploading notes";
  native.statusKind = "busy";
  const phase = health => ({ kind: "ready", collectionId: "c", sync: {
    state: "saved_on_device", connection: "reconnecting", pending: 2, health,
  } });
  native.phase = phase("server_busy");
  native.changed = (text, next) => seen.push([text, next.sync.health]);
  await native.onPhase(phase("unreachable"));
  await native.onPhase(phase("unreachable"));
  await native.onPhase(phase("server_busy"));
  assert.deepEqual(seen, [["Uploading notes", "unreachable"], ["Uploading notes", "server_busy"]]);
});

test("a locked Private collection waits for its key instead of stopping sync", async t => {
  const f = fixture(t); const seen = [], calls = [];
  f.native.changed = text => seen.push(text);
  f.native.admitting = true; f.native.mirroring = false;
  f.native.writeMarker = () => {}; f.native.ownsMarker = () => true;
  f.native.call = async (method, ...args) => { calls.push([method, ...args]); return {}; };
  const locked = { kind: "needs_unlock", collectionId: "c", unlock: { mode: "password", unlocking: false, name: "Journal" }, collections: [{ id: "c", name: "Journal", private: true }] };
  await f.native.onPhase(locked);
  assert.equal(f.native.data.collectionId, "c", "the vault is bound to the collection it is waiting on");
  assert.match(seen.at(-1), /encryption password/);
  await f.native.unlock({ password: "correct horse" });
  assert.deepEqual(calls, [["unlock", "c", { password: "correct horse" }]]);
  // A wrong password comes back on the phase. It is the form's to show.
  await f.native.onPhase({ ...locked, problem: { key: "wrong_secret", title: "That isn't right", message: "The password or recovery key doesn't match." } });
  assert.ok(!seen.some(text => /Sync stopped/.test(text)), "a wrong password is not a sync failure");
  await f.native.onPhase({ ...locked, unlock: { ...locked.unlock, unlocking: true } });
  assert.equal(seen.at(-1), "Unlocking your collection.");
  await f.native.unlock({ password: "again" });
  assert.equal(calls.length, 1, "no second attempt while one is running");
  await f.native.onPhase({ ...locked, unlock: { mode: "strict", unlocking: false, name: "Journal" } });
  assert.match(seen.at(-1), /can't be unlocked in Obsidian/);
  assert.equal(f.native.canChooseAnother, true, "nothing has synced, so another collection can still be chosen");
  f.native.data.paths["note.md"] = { id: "x", kind: "record", revision: "r", hash: "h" };
  assert.equal(f.native.canChooseAnother, false);
});
test("access removed: one clean sentence that later notices and a finishing pass don't replace (LAB F1, F4)", async t => {
  const f = fixture(t); const seen = [], calls = [];
  f.native.changed = (text, phase) => seen.push([text, phase.kind]);
  f.native.admitting = true; f.native.mirroring = true;
  f.native.phase = { kind: "ready", collectionId: "c", sync: { state: "saved", connection: "online", health: null, pending: 0 } };
  const problem = { code: "access_removed", reason: null, key: "installation_scope_removed", action: "approve", title: "Access was removed",
    message: "This app's previous installation cannot regain access to this collection. Request access again to approve a new installation for this collection. Your other collections keep their access." };
  const stopped = { kind: "problem", collectionId: "c", sync: { state: "saved", connection: "online", health: null, pending: 0 }, problem };
  await f.native.onPhase(stopped);
  const [text, kind] = seen.at(-1);
  assert.equal(kind, "problem");
  assert.match(text, /^Sync stopped\. Access to this collection was removed/);
  assert.doesNotMatch(text, /: |\.\.|Check Sync/);
  // The replica keeps publishing (counts, collection list) with the same problem.
  await f.native.onPhase({ ...stopped, sync: { ...stopped.sync, pending: 1 }, collections: [] });
  assert.deepEqual(seen.at(-1), [text, "problem"], "a later notice keeps the reason");
  // A pass that was running when access went keeps its counts but not "Synced".
  f.native.passStatus("Everything is up to date.");
  f.native.passStatus("Checking your files");
  assert.deepEqual(seen.at(-1), [text, "problem"]);
  // Request access again uses the SDK's approve for this collection.
  f.native.call = async (method, ...args) => { calls.push([method, ...args]); return {}; };
  await f.native.requestAccess();
  assert.deepEqual(calls, [["approve", "c"]]);
  f.native.phase = { ...stopped, problem: { ...problem, action: "retry" } };
  await f.native.requestAccess();
  assert.equal(calls.length, 1, "only a stop that asks for approval requests it");
});
test("unlock does nothing unless a collection is waiting for its key", async t => {
  const f = fixture(t); const calls = [];
  f.native.call = async (method, ...args) => { calls.push([method, ...args]); return {}; };
  f.native.phase = { kind: "ready", collectionId: "c" };
  await f.native.unlock({ password: "x" }); await f.native.recheckLock();
  assert.deepEqual(calls, []);
});
const tick = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms));
test("plain note sends run several at once, and every note arrives", async t => {
  const f = fixture(t);
  for (let i = 0; i < 100; i++) f.put(`bulk/n${i}.md`, `note ${i}`);
  const call = f.native.call; let flying = 0, most = 0;
  f.native.call = async (method, ...args) => {
    if (method !== "create") return call(method, ...args);
    most = Math.max(most, ++flying); await tick();
    try { return await call(method, ...args); } finally { flying--; }
  };
  const persist = f.native.persist.bind(f.native); let saves = 0;
  f.native.persist = () => { saves++; return persist(); };
  assert.equal(await f.native.reconcileAll(), true);
  assert.equal(f.remote.size, 100);
  for (let i = 0; i < 100; i++) assert.equal(f.remote.get(`bulk/n${i}.md`).document, `note ${i}`);
  assert.ok(most > 1 && most <= 16, `between 2 and 16 sends in flight, saw ${most}`);
  assert.ok(saves < 50, `state is saved per batch, not per note: ${saves} saves for 100 notes`);
  const saved = await f.native.readData();
  assert.equal(Object.keys(saved.paths).length, 100, "the finished pass is all on disk");
  assert.deepEqual(saved.sending, {});
  assert.equal(f.native.activity.filter(a => a.kind === "uploaded").length, 100);
});
test("every send is journaled on disk before it leaves", async t => {
  const f = fixture(t);
  for (let i = 0; i < 40; i++) f.put(`n${i}.md`, `note ${i}`);
  const call = f.native.call;
  f.native.call = async (method, ...args) => {
    if (method === "create") assert.equal((await f.native.readData()).sending?.[args[0]], digest(args[1]), `${args[0]} is journaled before sending`);
    return call(method, ...args);
  };
  assert.equal(await f.native.reconcileAll(), true);
  assert.equal(f.remote.size, 40);
});
test("a conflict among concurrent sends is resolved alone, after the others finish", async t => {
  const f = fixture(t);
  for (let i = 0; i < 30; i++) {
    const p = `n${i}.md`; f.put(p, "base"); f.putRemote(p, "base", "r1", `id-${i}`);
    f.native.data.paths[p] = { id: `id-${i}`, kind: "record", revision: "r1", hash: digest("base"), disk: f.native.diskIdentity(p) };
  }
  await f.native.persist();
  for (let i = 0; i < 30; i++) f.put(`n${i}.md`, `edit ${i}`);
  const call = f.native.call; let flying = 0; const duringConflict = [];
  f.native.call = async (method, ...args) => {
    if (method !== "replace") return call(method, ...args);
    flying++; await tick();
    try {
      // Another device changed n7 after this pass listed the collection.
      if (args[2].path === "n7.md") { f.putRemote("n7.md", "theirs", "r2", "id-7"); throw Object.assign(new Error("CAS"), { code: "conflict", reason: "revision" }); }
      return await call(method, ...args);
    } finally { flying--; }
  };
  const conflict = f.native.conflict.bind(f.native);
  f.native.conflict = async (...args) => { duringConflict.push(flying); return conflict(...args); };
  await f.native.reconcileAll();
  assert.deepEqual(duringConflict, [0], "no send is in flight while the conflict is resolved");
  for (let i = 0; i < 30; i++) if (i !== 7) assert.equal(f.remote.get(`n${i}.md`).document, `edit ${i}`);
  assert.equal(f.read("n7.md"), "theirs", "the other device's version takes the original path");
  const copy = fs.readdirSync(f.root).find(n => /^n7 \(conflict/.test(n));
  assert.equal(f.read(copy), "edit 7", "this device's edit is kept as a conflict copy");
});
test("a refused note among concurrent sends is listed; the rest still arrive", async t => {
  const f = fixture(t);
  for (let i = 0; i < 30; i++) f.put(`n${i}.md`, `note ${i}`);
  const call = f.native.call;
  f.native.call = async (method, ...args) => {
    if (method === "create" && args[0] === "n3.md") { await tick(); throw Object.assign(new Error("refused"), { code: "invalid_request", reason: "invalid_frontmatter" }); }
    return call(method, ...args);
  };
  assert.equal(await f.native.reconcileAll(), false);
  assert.equal(f.remote.size, 29);
  assert.deepEqual(f.native.view().failures.map(x => [x.path, x.title]), [["n3.md", "Properties can't be read"]]);
  assert.equal((await f.native.readData()).sending?.["n3.md"], undefined, "a refused send leaves no journal entry");
});
test("sync stopping mid-batch starts no further sends, and a restart finishes without conflicts", async t => {
  const f = fixture(t);
  for (let i = 0; i < 60; i++) f.put(`n${i}.md`, `note ${i}`);
  const call = f.native.call; let sent = 0;
  f.native.call = async (method, ...args) => {
    if (method !== "create") return call(method, ...args);
    await tick();
    // The plugin unloads partway: sends already out reach the server, their replies don't arrive.
    if (++sent === 20) f.native.mirroring = false;
    const r = await call(method, ...args);
    if (!f.native.mirroring) throw new Error("unloaded");
    return r;
  };
  await assert.rejects(f.native.reconcileAll());
  assert.ok(sent < 60, `stopped early: ${sent} sends started`);
  const landed = f.remote.size;
  // Restart: state from disk, and one note edited while the plugin was down.
  f.native.call = call; f.native.mirroring = true; f.native.data = await f.native.readData();
  f.put("n0.md", "note 0 edited");
  assert.equal(await f.native.reconcileAll(), true);
  assert.ok(landed > 0 && f.remote.size === 60);
  assert.equal(f.remote.get("n0.md").document, "note 0 edited");
  assert.deepEqual(fs.readdirSync(f.root).filter(n => /conflict/.test(n)), [], "no conflict copies");
  assert.equal(new Set([...f.remote.values()].map(r => r.id)).size, 60, "no note was created twice");
});

// ---- Restart sync (prod F1): a host whose SDK can't stop is still taken down and rebuilt ----
/** A host as Obsidian would load it, with Obsidian's registration calls stubbed and a fake iframe. */
function host(f, frames) {
  const app = { ...f.native.app, workspace: { ...f.native.app.workspace, containerEl: { createEl: (_tag, { attr }) => {
    const frame = { attr, style: {}, removed: false, contentWindow: { postMessage() {} }, remove() { frame.removed = true; } };
    frames.push(frame); return frame;
  } } }, vault: { ...f.native.app.vault, on: () => ({}) } };
  const native = new NativeSync(app, { dir: ".plugin" }, () => {});
  native.registerDomEvent = () => {}; native.registerEvent = () => {}; native.checkOwnership = () => {}; native.log = () => {};
  return native;
}
test("a host whose SDK can't stop is still fully torn down, and a new one starts in its place (prod F1)", async t => {
  const f = fixture(t), frames = [];
  const old = host(f, frames);
  await old.initialize();
  t.after(() => { if (old.host.server) old.host.server.close(); });
  assert.equal(frames.length, 1); const port = old.data.port, vaultId = old.data.vaultId;
  assert.ok(fs.existsSync(old.markerPath), "the host claimed the folder");
  // The SDK's Worker quarantined itself: every call hangs or fails, stop included.
  old.phase = { kind: "problem", collectionId: null, problem: { key: "application_failed", action: "reload", code: "application_worker_binding" } };
  assert.equal(old.workerGone, true); assert.equal(old.needsRestart, true);
  const { port1 } = new MessageChannel(); old.bridge = port1;
  const stopping = old.call("stop");
  assert.equal((await fetch(old.origin)).status, 403);
  old.onunload();
  await assert.rejects(stopping, /unloaded/, "a call the SDK will never answer ends with the host");
  assert.equal(frames[0].removed, true, "the SDK's page (and with it its Worker) is gone");
  for (const k of ["markerTimer", "stallTimer", "bridge", "frame"]) assert.equal(old[k], null, k);
  await old.released;
  assert.throws(() => old.persist(), /not written/, "the old host writes no more state");
  old.onMessage({ origin: old.origin, source: undefined, data: { type: "hello" } });
  assert.equal(old.bridge, null, "a late hello from the old page starts nothing");
  // The new host takes the same port and journal at once.
  const fresh = host(f, frames);
  await fresh.initialize();
  t.after(() => { fresh.onunload(); });
  assert.equal(fresh.data.port, port); assert.equal(fresh.data.vaultId, vaultId);
  assert.equal(frames.length, 2); assert.equal(frames[1].removed, false);
  assert.notEqual(frames[1].attr.src, frames[0].attr.src, "a fresh page, with a fresh capability");
  assert.equal((await fetch(fresh.origin)).status, 403, "the new server answers");
  assert.ok(fs.existsSync(fresh.markerPath), "the ownership marker was kept throughout");
});
test("unloading while a host is still starting leaves no page or listener behind", async t => {
  const f = fixture(t), frames = [];
  const native = host(f, frames);
  const starting = native.initialize();
  native.onunload();
  await starting;
  assert.equal(frames.length, 0); assert.equal(native.host.server, null);
  await native.released;
  const port = native.data.port;
  if (port) { const again = host(f, frames); again.data = { port }; again.persist = () => {}; await again.startServer(); again.closeServer(); await again.released; }
});
test("starting that takes too long says so and offers Restart sync; any other state ends the wait", async t => {
  const f = fixture(t), seen = [];
  f.native.changed = (text, phase) => seen.push([text, phase]);
  f.native.stallMs = 5;
  f.native.phase = { kind: "starting" }; f.native.watchStart();
  assert.equal(f.native.stalled, false);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(f.native.stalled, true); assert.equal(f.native.needsRestart, true);
  assert.equal(seen.at(-1)[0], "Sync hasn't started. Your notes here are untouched. Choose Restart sync to try again.");
  assert.equal(seen.at(-1)[1].stalled, true);
  f.native.endStartWatch();
  assert.equal(f.native.stalled, false); assert.equal(f.native.needsRestart, false);
  f.native.stallMs = 5; f.native.watchStart(); f.native.phase = { kind: "signed_out" };
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(f.native.stalled, false, "only a host still starting stalls");
});
test("only a reload request, a gone Worker or a stalled start needs a restart", async t => {
  const f = fixture(t);
  const stop = problem => { f.native.phase = { kind: "problem", collectionId: null, problem }; };
  stop({ action: "retry", code: "application_worker_fenced" }); assert.equal(f.native.workerGone, true); assert.equal(f.native.needsRestart, true);
  stop({ action: "reload", code: "response" }); assert.equal(f.native.workerGone, false); assert.equal(f.native.needsRestart, true);
  stop({ action: "sign_in", code: "refused" }); assert.equal(f.native.needsRestart, false);
  f.native.phase = { kind: "starting" }; assert.equal(f.native.needsRestart, false);
});
test("a sign-in that breaks with nothing bound says Start over; a bound vault says Restart sync (prod retest 2)", async t => {
  const f = fixture(t), seen = [];
  f.native.changed = text => seen.push(text);
  f.native.admitting = true; f.native.mirroring = false;
  const warn = console.warn; console.warn = () => {}; t.after(() => { console.warn = warn; });
  const problem = { key: "application_failed", action: "reload", code: "response" };
  await f.native.onPhase({ kind: "problem", collectionId: null, problem });
  assert.equal(f.native.canStartOver, true);
  assert.equal(seen.at(-1), "Sign-in stopped working. Your notes here are untouched. Choose Start over to sign in again.");
  f.native.data.collectionId = "c1";
  await f.native.onPhase({ kind: "problem", collectionId: "c1", problem: { ...problem, code: "application_worker_binding" } });
  assert.equal(seen.at(-1), "Sync stopped. Something inside sync stopped working. Your notes here are untouched. Choose Restart sync to continue.");
});
test("a Start over the SDK couldn't finish says so", async t => {
  const f = fixture(t); f.native.mirroring = false;
  f.native.phase = { kind: "problem", collectionId: null, problem: { action: "reload", code: "application_worker_binding" } };
  f.native.call = async () => ({});
  await assert.rejects(f.native.startOver(), /Start over didn't finish\. Choose Restart sync, then Start over again\./);
});
function fakeHost(events, name, phase = { kind: "starting" }) {
  let release;
  // As on the real host, a sign-in in progress is not a stop to start over from.
  const h = { name, phase, canStartOver: phase.kind !== "authorizing", workerGone: false, released: new Promise(r => { release = r; }),
    load() { events.push(`load ${name}`); }, unload() { events.push(`unload ${name}`); setTimeout(release, 10); throw new Error("SDK can't stop"); },
    async startOver() { events.push(`startOver ${name}`); } };
  return h;
}
function restartController(t, f, events, phases) {
  const callbacks = [];
  const controller = new SyncController({ vaultPath: () => f.root, vaultTopLevel: () => [], workspace: () => ({}), binaryOverride: () => "", appVersion: "test", openUrl() {},
    createNative: async changed => {
      const n = callbacks.length; events.push(`create ${n}`); callbacks.push(changed);
      return fakeHost(events, n, phases[n]);
    },
  }, false);
  controller.stopped = false;
  controller.cli.status = async () => { throw new Error("Desktop unreachable"); };
  t.after(() => controller.stop());
  return { controller, callbacks };
}
test("Restart sync takes the old host down before building a new one, and the old one is ignored after", async t => {
  const f = fixture(t), events = [];
  const { controller, callbacks } = restartController(t, f, events, []);
  const warn = console.warn; console.warn = () => {}; t.after(() => { console.warn = warn; });
  await controller.refresh();
  assert.deepEqual(events, ["create 0", "load 0"]);
  await controller.restartNative();
  assert.deepEqual(events, ["create 0", "load 0", "unload 0", "create 1", "load 1"], "an unload that throws still lets go before the new host starts");
  callbacks[0]("Old host speaking", { kind: "problem" });
  assert.notEqual(controller.snapshot.direct.text, "Old host speaking");
  callbacks[1]("Synced", { kind: "ready" });
  assert.equal(controller.snapshot.direct.text, "Synced");
});
test("Start over with the Worker gone restarts sync, then signs out on the new host", async t => {
  const f = fixture(t), events = [];
  const { controller } = restartController(t, f, events, [undefined, { kind: "problem", problem: { action: "reload" } }]);
  const warn = console.warn; console.warn = () => {}; t.after(() => { console.warn = warn; });
  await controller.refresh();
  controller.native.workerGone = true;
  await controller.startOver();
  assert.deepEqual(events, ["create 0", "load 0", "unload 0", "create 1", "load 1", "startOver 1"], "never on the broken host");
  // Without a gone Worker, Start over runs on the host as it is.
  events.length = 0; await controller.startOver();
  assert.deepEqual(events, ["startOver 1"]);
});
test("Start over waits for a fresh host that first resumes the old sign-in, and says so if it never gets there (prod retest 2)", async t => {
  const f = fixture(t), events = [];
  // Host 1 comes up resuming the sign-in left in the browser, as on production.
  const { controller } = restartController(t, f, events, [undefined, { kind: "authorizing" }, { kind: "authorizing" }]);
  const warn = console.warn; console.warn = () => {}; t.after(() => { console.warn = warn; });
  await controller.refresh();
  controller.native.workerGone = true;
  const stopsAgain = setInterval(() => {
    const n = controller.native;
    if (n?.name === 1) { setTimeout(() => { n.phase = { kind: "problem", problem: { action: "reload" } }; n.canStartOver = true; }, 400); clearInterval(stopsAgain); }
  }, 5);
  t.after(() => clearInterval(stopsAgain));
  await controller.startOver();
  assert.deepEqual(events, ["create 0", "load 0", "unload 0", "create 1", "load 1", "startOver 1"], "one press is enough");
  // A fresh host that stays in the resumed sign-in: say so, don't sign out under it.
  events.length = 0; controller.startOverSettleMs = 300;
  controller.native.workerGone = true; controller.native.phase = { kind: "problem", problem: { action: "reload" } };
  await assert.rejects(controller.startOver(), /Sync restarted, but Start over couldn't run yet\. Try Start over again\./);
  assert.deepEqual(events, ["unload 1", "create 2", "load 2"]);
});

test("a first sync into an empty collection counts what it sent (issue 61)", async t => {
  const f = fixture(t);
  f.put("a.md", "one"); f.put("b.md", "two"); f.put("_types/book.md", "{}");
  await f.pass();
  assert.equal(f.remote.size, 2, "both notes were sent");
  assert.equal(f.native.totals.notes, 2);
  assert.equal(f.native.totals.definitions, 1);
});
test("choose another collection after a stop releases the vault, keeps the notes, and lets the person pick (issue 60)", async t => {
  const f = fixture(t); f.baseline();
  Object.assign(f.native.data, { collectionId: "gone", cursor: "9", mergeConfirmed: "gone", device: { skip: ["image"], folders: [] } });
  f.native.mirroring = false;
  const calls = [];
  f.native.call = async (method, ...args) => { calls.push([method, ...args]); return {}; };
  f.native.phase = { kind: "problem", collectionId: "gone", problem: { key: "collection_access_removed", action: "approve" } };
  assert.equal(f.native.canChooseAgain, false, "only for a stop that asks for another collection");
  f.native.phase = { kind: "problem", collectionId: "gone", problem: { key: "collection_deleted", action: "choose_collection" } };
  assert.equal(f.native.canChooseAgain, true);
  await f.native.chooseAgain();
  assert.deepEqual(calls, [["chooseAnother"]]);
  assert.deepEqual(f.native.data, { version: 1, vaultId: "test-vault", paths: {}, device: { skip: ["image"], folders: [] } }, "released; device choices kept");
  assert.equal(f.read("note.md"), "base", "the notes stay");
  assert.equal(JSON.parse(fs.readFileSync(f.native.markerPath, "utf8")).collection_id, null);
  // The one remaining collection is offered, not picked for the person.
  await f.native.onPhase({ kind: "choosing", collections: [{ id: "other", name: "Other" }] });
  assert.deepEqual(calls.map(c => c[0]), ["chooseAnother"]);
});
for (const action of ["chooseAgain", "signOut"]) {
  test(`deleted collection recovery keeps ownership after ${action} and on reload`, async t => {
    const f = fixture(t);
    delete f.native.checkOwnership; // Exercise the same disk check as the heartbeat.
    f.native.mirroring = false;
    await f.native.claim("gone");
    f.baseline();
    const since = f.native.data.markerSince;
    await f.native.onPhase({ kind: "problem", collectionId: "gone", problem: {
      key: "collection_deleted", title: "Collection deleted", action: "choose_collection",
    } });
    assert.match(f.native.statusText, /Collection deleted/);
    const calls = [];
    f.native.call = async method => {
      calls.push(method);
      if (method === "chooseAnother") await f.native.onPhase({ kind: "choosing", collections: [{ id: "other", name: "Other" }] });
      if (method === "signOut") await f.native.onPhase({ kind: "signed_out" });
      return {};
    };
    await f.native[action]();
    await f.native.checkOwnership();
    f.native.data = await f.native.readData();
    await f.native.checkOwnership();
    assert.equal(f.native.data.markerSince, since);
    assert.equal(f.native.data.collectionId, undefined);
    if (action === "chooseAgain") await f.native.select("other");
    assert.deepEqual(calls, action === "chooseAgain" ? ["chooseAnother", "select"] : ["signOut"]);
    assert.equal(f.read("note.md"), "base");
  });
}
test("a heartbeat during collection release waits for the unbound marker", async t => {
  const f = fixture(t);
  delete f.native.checkOwnership;
  f.native.mirroring = false;
  await f.native.claim("gone");
  const persist = f.native.persist.bind(f.native);
  const saving = Promise.withResolvers();
  const resume = Promise.withResolvers();
  f.native.persist = async () => {
    saving.resolve();
    await resume.promise;
    return persist();
  };
  const release = f.native.releaseCollection();
  await saving.promise;
  const heartbeat = f.native.refreshMarker();
  resume.resolve();
  await Promise.all([release, heartbeat]);
  await f.native.checkOwnership();
});
test("sign out releases the vault and keeps the notes; a refusal changes nothing (issue 65)", async t => {
  const f = fixture(t); f.baseline();
  f.native.data.collectionId = "c"; f.native.data.cursor = "4";
  f.native.phase = { kind: "ready", collectionId: "c" };
  const real = f.native.call, calls = [];
  f.native.call = async (method, ...args) => {
    calls.push(method);
    if (method !== "signOut") return real(method, ...args);
    throw Object.assign(new Error("pending"), { code: "conflict", reason: "sign_out_pending_writes" });
  };
  await assert.rejects(f.native.signOut(), /pending/);
  assert.equal(f.native.data.collectionId, "c"); assert.ok(f.native.data.paths["note.md"]);
  f.native.call = async (method) => { calls.push(method); f.native.phase = { kind: "signed_out" }; return { kind: "signed_out", signOutResult: { server: "incomplete", local: "erased", webPush: false } }; };
  await f.native.signOut();
  assert.deepEqual(calls, ["signOut", "signOut"], "the SDK's own sign-out, never with discard");
  assert.deepEqual(f.native.data, { version: 1, vaultId: "test-vault", paths: {} });
  assert.equal(f.read("note.md"), "base");
});
test("a sign-in waiting in the browser can start over while nothing is bound (issue 62)", async t => {
  const f = fixture(t), calls = [];
  f.native.mirroring = false;
  f.native.call = async (method) => { calls.push(method); f.native.phase = { kind: "signed_out" }; return { kind: "signed_out", signOutResult: null }; };
  f.native.phase = { kind: "authorizing" };
  assert.equal(f.native.canStartOver, true);
  await f.native.startOver();
  assert.deepEqual(calls, ["signOut"]);
  f.native.phase = { kind: "authorizing", collectionId: "c" }; f.native.data.collectionId = "c";
  assert.equal(f.native.canStartOver, false, "Request access again on a bound vault is not a sign-in to drop");
});

// ---- A marker left behind (reinstall, lost data.json, or carried in by a file-sync service) ----
/** A real host starting on a vault whose .mdbase/host.json is `marker`, counting what would raise a notice. */
async function startOver(t, f, marker, journal, takeOverFrom) {
  fs.mkdirSync(path.join(f.root, ".mdbase"), { recursive: true });
  const markerPath = path.join(f.root, ".mdbase/host.json");
  const text = marker === null ? null : JSON.stringify(marker);
  if (text !== null) fs.writeFileSync(markerPath, text);
  if (journal) fs.writeFileSync(path.join(f.root, ".plugin/sync-state.json"), JSON.stringify(journal));
  const frames = [], notices = [], statuses = [];
  const native = host(f, frames);
  if (takeOverFrom !== undefined) native.takeOverFrom = { marker: takeOverFrom };
  delete native.checkOwnership; // the real check, not the fixture's stub
  native.changed = text => statuses.push(text);
  const fail = native.fail.bind(native);
  native.fail = (...args) => { notices.push(args); return fail(...args); };
  t.after(() => { native.onunload(); if (native.host.server) native.host.server.close(); });
  await native.initialize();
  return { native, frames, notices, statuses, markerPath, text, read: () => fs.readFileSync(markerPath, "utf8") };
}
const HOUR = 60 * 60_000;
const otherPid = process.pid + 1;

test("a fresh install over an earlier install's stale marker shows no notice, only Set up sync here", async t => {
  const f = fixture(t);
  const s = await startOver(t, f, { host: "obsidian", pid: otherPid, collection_id: null, since_ms: Date.now() - 2 * HOUR, heartbeat_ms: Date.now() - HOUR });
  assert.deepEqual(s.notices, [], "a vault that isn't set up to sync raises no notice");
  assert.equal(s.native.phase.kind, "blocked");
  assert.equal(s.native.phase.owner, "obsidian"); assert.equal(s.native.phase.takeover, true);
  assert.match(s.statuses.at(-1), /^This vault was set up for sync before, maybe by an earlier install of this plugin\./);
  for (const text of s.statuses) assert.doesNotMatch(text, /marker|host\b|owned/i);
  assert.equal(s.frames.length, 0, "nothing starts");
  assert.equal(s.read(), s.text, "the marker is untouched without the click");
  await s.native.recheckBlock();
  assert.equal(s.read(), s.text, "re-checking never touches it either");
});

test("a stale marker is replaced only after Set up sync here, and the next host then syncs", async t => {
  const f = fixture(t);
  const marker = { host: "obsidian", pid: otherPid, collection_id: null, since_ms: 1, heartbeat_ms: Date.now() - HOUR };
  const s = await startOver(t, f, marker);
  assert.equal(s.read(), s.text);
  s.native.onunload(); await s.native.released;
  // The click: the controller restarts with the marker text that was offered.
  const fresh = await startOver(t, f, marker, undefined, s.native.blockedMarker);
  const mine = JSON.parse(fresh.read());
  assert.equal(mine.host, "obsidian"); assert.equal(mine.pid, process.pid);
  assert.equal(mine.since_ms, fresh.native.data.markerSince);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, ".plugin/sync-state.json"), "utf8")).markerSince, mine.since_ms, "saved before the marker is written");
  assert.notEqual(fresh.native.phase.kind, "blocked");
  assert.equal(fresh.frames.length, 1, "the fresh host started sync");
  assert.deepEqual(fresh.notices, []);
});

test("a vault already released by 0.6.1 can reclaim its marker through Set up sync here", async t => {
  const f = fixture(t);
  f.put("witness.md", "local note");
  const marker = { host: "obsidian", pid: process.pid, collection_id: null, heartbeat_ms: Date.now() };
  const journal = { version: 1, vaultId: "test-vault", paths: {} };
  const blocked = await startOver(t, f, marker, journal);
  assert.equal(blocked.native.phase.takeover, true);
  blocked.native.onunload();
  await blocked.native.released;
  const recovered = await startOver(t, f, marker, undefined, blocked.native.blockedMarker);
  assert.equal(recovered.frames.length, 1);
  await recovered.native.checkOwnership();
  assert.equal(recovered.native.data.vaultId, journal.vaultId);
  assert.equal(f.read("witness.md"), "local note");
});

test("Set up sync here refuses when the marker changed or came alive since it was offered", async t => {
  const f = fixture(t);
  const s = await startOver(t, f, { host: "obsidian", pid: otherPid, collection_id: null, since_ms: 1, heartbeat_ms: Date.now() - HOUR });
  s.native.onunload(); await s.native.released;
  const live = { host: "obsidian", pid: otherPid, collection_id: null, since_ms: 1, heartbeat_ms: Date.now() };
  // The other install woke up and wrote its heartbeat before the click.
  const fresh = await startOver(t, f, live, undefined, s.native.blockedMarker);
  assert.equal(fresh.read(), JSON.stringify(live), "a live marker is never replaced");
  assert.equal(fresh.native.phase.kind, "blocked");
  assert.equal(fresh.native.phase.takeover, false, "and the offer goes away");
  assert.equal(fresh.frames.length, 0);
});

test("the controller hands Set up sync here to the fresh host, and only for an offered takeover", async t => {
  const natives = [];
  const controller = new SyncController({ vaultPath: () => null, vaultTopLevel: () => [], workspace: () => ({}), binaryOverride: () => "", appVersion: "test", openUrl() {},
    createNative: async () => { const n = { phase: { kind: "blocked", owner: "desktop", takeover: false }, blockedMarker: "seen", takeOverFrom: null, load() {}, unload() {}, released: Promise.resolve() }; natives.push(n); return n; },
  }, true);
  controller.stopped = false; t.after(() => controller.stop());
  await controller.refresh();
  await controller.takeOver();
  assert.equal(natives.length, 1, "not offered: nothing restarts");
  natives[0].phase = { kind: "blocked", owner: "obsidian", takeover: true };
  await controller.takeOver();
  assert.equal(natives.length, 2);
  assert.deepEqual(natives[1].takeOverFrom, { marker: "seen", fresh: false });
  await controller.restartNative();
  assert.equal(natives[2].takeOverFrom, null, "a later restart takes nothing over");
});

for (const [name, marker, words] of [
  ["the desktop app's marker, however old", { host: "daemon", pid: otherPid, collection_id: "c", heartbeat_ms: 0 }, /^Another app is already syncing this vault: the mdbase desktop app\. Turn sync off there first\./],
  ["a live Obsidian marker from another process or device", { host: "obsidian", pid: otherPid, collection_id: null, since_ms: 1, heartbeat_ms: Date.now() }, /^Another copy of Obsidian is already syncing this vault/],
  ["an unknown app's marker", { host: "other" }, /^Another app is already syncing this vault\. Turn sync off there first\./],
]) test(`${name} still blocks, in plain words, and is never replaced`, async t => {
  const f = fixture(t);
  const s = await startOver(t, f, marker);
  assert.equal(s.native.phase.kind, "blocked"); assert.equal(s.native.phase.takeover, false);
  assert.match(s.statuses.at(-1), words);
  assert.doesNotMatch(s.statuses.at(-1), /marker|host\b|owned/i);
  assert.deepEqual(s.notices, [], "not set up here: no notice");
  s.native.onunload(); await s.native.released;
  // Even a forced takeover is refused by the check made at the click.
  const forced = await startOver(t, f, marker, undefined, s.text);
  assert.equal(forced.native.phase.kind, "blocked"); assert.equal(forced.native.phase.takeover, false);
  assert.equal(forced.frames.length, 0);
  assert.equal(s.read(), s.text);
});

test("a marker this same desktop process wrote (uninstall and reinstall without restarting) is offered at once", async t => {
  const f = fixture(t);
  const s = await startOver(t, f, { host: "obsidian", pid: process.pid, collection_id: null, since_ms: 1, heartbeat_ms: Date.now() });
  assert.equal(s.native.phase.takeover, true);
  assert.equal(s.read(), s.text);
});

test("a vault set up to sync here still says, with a notice, that another app holds it", async t => {
  const f = fixture(t);
  const s = await startOver(t, f, { host: "daemon", collection_id: "c" }, { version: 1, vaultId: "v", paths: {}, collectionId: "c", markerSince: 5 });
  assert.equal(s.notices.length, 1);
  assert.match(s.notices[0][2], /the mdbase desktop app/);
  assert.equal(s.read(), s.text);
});

test("a stale marker that a file-sync service carried from another device is judged by its heartbeat, not its pid", () => {
  const now = Date.now();
  const fromAnotherDevice = { host: "obsidian", pid: 4242, collection_id: "c", since_ms: 1 };
  assert.equal(classifyMarker({ ...fromAnotherDevice, heartbeat_ms: now - 60_000 }, now, 9999).takeover, false, "a phone backgrounded a minute ago may still be syncing");
  assert.equal(classifyMarker({ ...fromAnotherDevice, heartbeat_ms: now - 11 * 60_000 }, now, 9999).takeover, true);
  assert.equal(classifyMarker({ host: "obsidian", collection_id: null, since_ms: 1 }, now).takeover, false, "no heartbeat: never offered");
  assert.equal(classifyMarker({ host: "daemon", heartbeat_ms: 0 }, now).takeover, false);
  assert.equal(MARKER_STALE_MS, 10 * 60_000);
});

test("pushing a new or updated record reflects collection lifecycle rewrites back into the vault (issue 166)", async t => {
  const f = fixture(t);
  const localDraft = "---\ntype: event\ntitle: Guarded Party\nstarts: 2026-11-24T10:00:00.000Z\n---\n";
  const afterOnCreate = "---\ntype: event\ntitle: Guarded Party\nstarts: 2026-11-24T10:00:00.000Z\nid: 13e1bbc6-0000-4000-8000-000000000001\ndateCreated: 2026-11-23T13:11:15.000Z\ndateModified: 2026-11-23T13:11:15.000Z\nslug: guarded-party\nends: 2099-12-31T23:00:00Z\n---\n";
  const editedLocal = `${afterOnCreate}\nNotes\n`;
  const afterOnUpdate = "---\ntype: event\ntitle: Guarded Party\nstarts: 2026-11-24T10:00:00.000Z\nid: 13e1bbc6-0000-4000-8000-000000000001\ndateCreated: 2026-11-23T13:11:15.000Z\ndateModified: 2026-11-23T13:20:00.000Z\nslug: guarded-party\nends: 2099-12-31T23:00:00Z\n---\n\nNotes\n";

  let createCalls = 0;
  let replaceCalls = 0;
  const baseCall = f.native.call.bind(f.native);
  f.native.call = async (method, ...args) => {
    if (method === "create") {
      createCalls++;
      f.putRemote(args[0], afterOnCreate, digest(afterOnCreate), "ev-1");
      return f.remote.get(args[0]);
    }
    if (method === "replace") {
      replaceCalls++;
      const [id, , next] = args;
      f.putRemote(next.path, afterOnUpdate, digest(afterOnUpdate), id);
      return f.remote.get(next.path);
    }
    if (method === "get") {
      for (const r of f.remote.values()) if (r.id === args[0]) return r;
      throw Object.assign(new Error("not found"), { code: "not_found" });
    }
    return baseCall(method, ...args);
  };

  f.put("Guarded Party.md", localDraft);
  assert.equal(await f.pass(), true);
  assert.equal(createCalls, 1);
  assert.equal(f.read("Guarded Party.md"), afterOnCreate, "vault file must match the collection after on_create (including guarded ends)");
  assert.equal(f.native.data.paths["Guarded Party.md"].hash, digest(afterOnCreate));
  assert.equal(f.native.data.paths["Guarded Party.md"].revision, digest(afterOnCreate));

  // A subsequent pass must not create conflict copies or re-send.
  assert.equal(await f.pass(), true);
  assert.equal(createCalls, 1);
  assert.equal(replaceCalls, 0);
  assert.deepEqual(f.native.view().conflicts, []);

  // Editing the note locally triggers on_update in the collection; vault reflects the updated dateModified.
  f.put("Guarded Party.md", editedLocal);
  assert.equal(await f.pass(), true);
  assert.equal(replaceCalls, 1);
  assert.equal(f.read("Guarded Party.md"), afterOnUpdate, "vault file must match the collection after on_update");
  assert.equal(f.native.data.paths["Guarded Party.md"].hash, digest(afterOnUpdate));
});

test("createRecord evaluates lifecycle.on_create once in the collection and writes the authoritative document to the vault (issue 166)", async t => {
  const f = fixture(t);
  const preLifecycle = "---\ntype: event\ntitle: Guarded Party\nstarts: 2026-11-24T10:00:00.000Z\n---\n";
  const postLifecycle = "---\ntype: event\ntitle: Guarded Party\nstarts: 2026-11-24T10:00:00.000Z\nid: a4be0871-0000-4000-8000-000000000002\ndateCreated: 2026-11-23T13:00:55.000Z\ndateModified: 2026-11-23T13:00:55.000Z\nslug: guarded-party\nends: 2099-12-31T23:00:00Z\n---\n";
  let createCalls = 0;
  let getCalls = 0;
  const submitted = [];
  const baseCall = f.native.call.bind(f.native);
  f.native.call = async (method, ...args) => {
    if (method === "create") {
      createCalls++;
      submitted.push(args[1]);
      f.putRemote(args[0], postLifecycle, digest(postLifecycle), "ev-2");
      // Simulate a receipt-only reply with mismatched sha256 revision to test fallback get too.
      return { id: "ev-2", path: args[0], revision: digest(postLifecycle), via: "receipt" };
    }
    if (method === "get") {
      getCalls++;
      return f.remote.get("Guarded Party.md");
    }
    return baseCall(method, ...args);
  };

  const created = await f.native.createRecord("Guarded Party.md", preLifecycle, async (p, content) => {
    f.put(p, content);
    return new TFile(p);
  });
  assert.ok(created);
  assert.equal(created.path, "Guarded Party.md");
  assert.equal(createCalls, 1);
  assert.equal(getCalls, 1);
  assert.equal(submitted[0], preLifecycle);
  assert.equal(f.read("Guarded Party.md"), postLifecycle);
  assert.equal(f.remote.get("Guarded Party.md").document, postLifecycle);
  assert.equal(f.native.data.paths["Guarded Party.md"].hash, digest(postLifecycle));
  assert.equal(f.native.data.paths["Guarded Party.md"].revision, digest(postLifecycle));

  // Subsequent reconcile pass sees both sides identical and performs zero writes or conflicts.
  assert.equal(await f.pass(), true);
  assert.equal(createCalls, 1);
  assert.deepEqual(f.native.view().conflicts, []);
});

test("transient unavailable in resumeUploads preserves durable identity, lets unrelated paths sync, and recovers", async t => {
  const f = fixture(t);
  const uploadsDir = path.join(f.root, ".mdbase/uploads");
  fs.mkdirSync(uploadsDir, { recursive: true });
  const transferId = "11111111-1111-1111-1111-111111111111";
  const mutationId = "22222222-2222-2222-2222-222222222222";
  const savedBytes = "original attachment bytes";
  fs.writeFileSync(path.join(uploadsDir, transferId), savedBytes);
  f.put("photo.png", "newer local attachment bytes");
  f.native.data.uploads = { "photo.png": { transferId, mutationId, hash: digest(savedBytes) } };
  await f.native.persist();
  f.put("outgoing.md", "local note");
  f.putRemote("incoming.md", "remote note", "r1", "inc-1");

  const failCalls = [];
  f.native.fail = (...args) => failCalls.push(args);

  const remoteFiles = new Map();
  let uploadAvailable = false;
  const uploadCalls = [];
  const baseCall = f.native.call.bind(f.native);
  f.native.call = async (method, ...args) => {
    if (method === "filesAll") return [...remoteFiles.values()];
    if (method === "uploadForget") return true;
    if (method === "upload") {
      const [p, bytes, , , identity] = args;
      uploadCalls.push({ p, body: Buffer.from(bytes).toString(), identity: { ...identity } });
      if (!uploadAvailable) throw Object.assign(new Error("service unavailable"), { code: "unavailable" });
      const row = { id: "att-1", path: p, digest: digest(bytes), size: bytes.length, confirmed: true };
      remoteFiles.set(p, row);
      return row;
    }
    return baseCall(method, ...args);
  };

  // Pass 1: resumeUploads hits transient unavailable, does NOT call fail(), and lets unrelated notes sync.
  assert.equal(await f.pass(), false);
  assert.deepEqual(failCalls, []);
  assert.equal(f.remote.get("outgoing.md")?.document, "local note");
  assert.equal(f.read("incoming.md"), "remote note");
  assert.equal(uploadCalls.length, 1, "pending upload is not double-attempted in the same pass");
  assert.deepEqual(uploadCalls[0].identity, { transferId, mutationId, hash: digest(savedBytes) });
  assert.equal(f.native.data.uploads["photo.png"]?.transferId, transferId);
  assert.equal(f.native.data.uploads["photo.png"]?.mutationId, mutationId);
  assert.equal(fs.readFileSync(path.join(uploadsDir, transferId), "utf8"), savedBytes);
  assert.equal(f.read("photo.png"), "newer local attachment bytes");
  assert.equal(f.native.data.pathFailures["photo.png"]?.code, "unavailable");
  assert.deepEqual(f.native.view().failures.map(x => [x.path, x.title]), [["photo.png", "Temporarily unavailable"]]);
  const notSyncedCount = f.native.activity.filter(a => a.kind === "not_synced" && a.path === "photo.png").length;
  assert.equal(notSyncedCount, 1);

  // Pass 2: still unavailable; no duplicate activity spam, unrelated notes still sync.
  f.put("outgoing-2.md", "second local note");
  assert.equal(await f.pass(), false);
  assert.deepEqual(failCalls, []);
  assert.equal(f.remote.get("outgoing-2.md")?.document, "second local note");
  assert.equal(f.native.activity.filter(a => a.kind === "not_synced" && a.path === "photo.png").length, 1);

  // Pass 3: service recovers; resumes saved bytes with the exact same identity, then pushes newer local edit.
  uploadAvailable = true;
  assert.equal(await f.pass(), true);
  assert.deepEqual(failCalls, []);
  assert.equal(uploadCalls.length, 4);
  assert.equal(uploadCalls[2].body, savedBytes);
  assert.equal(uploadCalls[2].identity.transferId, transferId);
  assert.equal(uploadCalls[2].identity.mutationId, mutationId);
  assert.equal(uploadCalls[3].body, "newer local attachment bytes");
  assert.deepEqual(f.native.data.uploads, {});
  assert.deepEqual(f.native.view().failures, []);
  assert.equal(f.native.data.paths["photo.png"]?.hash, digest("newer local attachment bytes"));
});

test("resumeUploads still fails closed on corrupt recovery bytes or conflict without mutationId", async t => {
  const f = fixture(t);
  const uploadsDir = path.join(f.root, ".mdbase/uploads");
  fs.mkdirSync(uploadsDir, { recursive: true });
  const id = "33333333-3333-3333-3333-333333333333";
  fs.writeFileSync(path.join(uploadsDir, id), "tampered bytes");
  f.native.data.uploads = { "photo.png": { transferId: id, mutationId: id, hash: digest("expected bytes") } };
  await assert.rejects(f.native.resumeUploads(), /Upload recovery bytes differ/);

  fs.writeFileSync(path.join(uploadsDir, id), "expected bytes");
  f.native.call = async () => { throw Object.assign(new Error("conflict"), { code: "conflict", reason: "revision" }); };
  await assert.rejects(f.native.resumeUploads(), /conflict/);
});

test("rapid setDevice updates expose the new filter immediately during a running pass and coalesce reconciliation", async t => {
  const f = fixture(t);
  f.put("note.md", "base");
  const views = [];
  f.native.changed = (_text, _phase, view) => { if (view) views.push(view.device); };
  let passStarted, finishPass;
  const inPass = new Promise(resolve => { passStarted = resolve; });
  const unblock = new Promise(resolve => { finishPass = resolve; });
  const origCall = f.native.call;
  let allCalls = 0;
  f.native.call = async (method, ...args) => {
    if (method === "all") {
      allCalls++;
      if (allCalls === 1) { passStarted(); await unblock; }
    }
    return origCall(method, ...args);
  };
  const firstPass = f.pass();
  await inPass;

  // Two rapid changes while the pass is in flight: both immediately show in device/view,
  // and a mid-pass status update never reverts them.
  const firstSet = f.native.setDevice({ skip: ["image"], folders: ["Archive"] });
  assert.deepEqual(f.native.device, { skip: ["image"], folders: ["Archive"] });
  assert.deepEqual(views.at(-1), { skip: ["image"], folders: ["Archive"] });
  f.native.setStatus("Uploading 1 of 10", "busy");
  assert.deepEqual(views.at(-1), { skip: ["image"], folders: ["Archive"] });

  const secondSet = f.native.setDevice({ skip: ["image", "audio"], folders: ["Archive", "Drafts"] });
  assert.deepEqual(f.native.device, { skip: ["image", "audio"], folders: ["Archive", "Drafts"] });
  assert.deepEqual(views.at(-1), { skip: ["image", "audio"], folders: ["Archive", "Drafts"] });

  finishPass();
  await Promise.all([firstPass, firstSet, secondSet]);
  assert.equal(allCalls, 2, "superseded setDevice skips redundant full reconciliation");
  assert.deepEqual((await f.native.readData()).device, { skip: ["image", "audio"], folders: ["Archive", "Drafts"] });
});

test("long read RPCs stay alive on per-page progress and stalled reads time out as timeout instead of outcome_unknown", async t => {
  const f = fixture(t);
  const posted = [];
  const frameWindow = {};
  f.native.frame = { contentWindow: frameWindow };
  f.native.origin = "http://127.0.0.1:48300";
  f.native.bridge = { postMessage(msg) { posted.push(msg); } };
  f.native.call = NativeSync.prototype.call.bind(f.native);
  f.native.callTimeoutMs = 40;

  // Progress heartbeats keep a slow multi-page read alive past callTimeoutMs.
  const slowRead = f.native.call("all");
  const readId = posted.at(-1).id;
  for (let i = 0; i < 4; i++) {
    await new Promise(resolve => setTimeout(resolve, 20));
    await f.native.onMessage({ origin: f.native.origin, source: frameWindow, data: { type: "progress", id: readId } });
  }
  await f.native.onMessage({ origin: f.native.origin, source: frameWindow, data: { type: "result", id: readId, ok: true, value: [{ id: "1", path: "a.md", revision: "r1", document: "a" }] } });
  assert.equal((await slowRead).length, 1);

  // A silent stalled read times out with code "timeout"; a silent write still reports "outcome_unknown".
  await assert.rejects(f.native.call("all"), e => e.code === "timeout");
  await assert.rejects(f.native.call("create", "a.md", "body"), e => e.code === "outcome_unknown");
});

test("resolveDefinition reads resources directly before updating, without scanning all records first", async t => {
  const f = fixture(t); const p = "_types/book.md";
  f.putResource(p, "remote"); f.put(p, "local");
  f.native.data.pathFailures = { [p]: { signature: "x", code: "conflict", reason: "definition_conflict" } };
  const order = [];
  const origCall = f.native.call;
  f.native.call = async (method, ...args) => {
    order.push(method);
    return origCall(method, ...args);
  };
  f.native.admitting = true;
  await f.native.resolveDefinition(p, "local");
  await f.native.jobs;
  assert.equal(f.resources.get(p)?.document, "local");
  assert.deepEqual(f.native.view().failures, []);
  const putIdx = order.indexOf("resourcePut");
  assert.ok(putIdx > 0, "resourcePut ran");
  assert.equal(order.slice(0, putIdx).includes("all"), false, "did not scan all records before resolving definition");
  assert.equal(order.slice(0, putIdx).includes("filesAll"), false, "did not scan all files before resolving definition");
});

test("resolveDefinition refreshes status before follow-up reconcile, resolves remote resources across layout mismatches, and refuses silent no-ops", async t => {
  const f = fixture(t);
  const p = "custom-types/book.md";
  f.put("mdbase.yaml", "settings:\n  types_folder: _types\n");
  f.putResource("mdbase.yaml", "settings:\n  types_folder: custom-types\n");
  f.putResource(p, "remote");
  f.put(p, "local");
  f.native.phase = { kind: "ready", collectionId: "c1" };
  f.native.data.pathFailures = { [p]: { signature: "x", code: "conflict", reason: "definition_conflict" } };
  const views = [];
  const origChanged = f.native.changed;
  f.native.changed = (text, phase, view) => {
    views.push({ text, failures: view?.failures?.map(item => item.path) ?? [] });
    origChanged(text, phase, view);
  };
  let releaseReconcile;
  const reconcileStarted = new Promise(resolve => {
    const origReconcile = f.native.reconcileAll.bind(f.native);
    f.native.reconcileAll = async (...args) => {
      resolve();
      await new Promise(done => { releaseReconcile = done; });
      return origReconcile(...args);
    };
  });
  f.native.admitting = true;
  const resolving = f.native.resolveDefinition(p, "local");
  await reconcileStarted;
  // Status cleared the definition failure immediately, before follow-up reconcile finishes.
  assert.equal(f.resources.get(p)?.document, "local");
  assert.deepEqual(views.at(-1)?.failures, []);
  releaseReconcile();
  await resolving;
  await f.native.jobs;

  // When mirroring is off, resolveDefinition and keepConflictCopies reject instead of silently doing nothing.
  f.native.mirroring = false;
  await assert.rejects(f.native.resolveDefinition(p, "local"), /Mirror stopped/);
  await assert.rejects(f.native.keepConflictCopies("copy.md"), /Mirror stopped/);
});

test("concurrent ready phase updates during needsMergeConfirmation still start mirroring and signOut publishes cleared failures", async t => {
  const f = fixture(t);
  f.native.mirroring = false;
  f.native.phase = { kind: "opening", collectionId: "c1" };
  f.native.claim = async () => {};
  let releaseRemote;
  const remoteWaiting = new Promise(resolve => {
    const origRemoteAll = f.native.remoteAll.bind(f.native);
    f.native.remoteAll = async (...args) => {
      resolve();
      await new Promise(done => { releaseRemote = done; });
      return origRemoteAll(...args);
    };
  });
  let started = 0;
  f.native.startMirror = async () => { started++; f.native.mirroring = true; };

  const first = f.native.onPhase({ kind: "ready", collectionId: "c1", sync: { state: "catching_up", connection: "online", pending: 0 } });
  await remoteWaiting;
  // A second ready snapshot arrives while needsMergeConfirmation is still awaiting remoteAll.
  await f.native.onPhase({ kind: "ready", collectionId: "c1", sync: { state: "up_to_date", connection: "online", pending: 0 } });
  releaseRemote();
  await first;
  assert.equal(started, 1, "startMirror must still run after a same-collection ready update");
  assert.equal(f.native.mirroring, true);

  // releaseCollection during signOut publishes cleared failures/conflicts to observers.
  f.native.data.collectionId = "c1";
  f.native.data.pathFailures = { "_types/book.md": { signature: "x", code: "conflict", reason: "definition_conflict" } };
  f.native.data.conflictCopies = { k: { path: "note.md", hash: "h", copy: "note (conflict).md", kind: "record" } };
  let lastView;
  f.native.changed = (_text, _phase, view) => { lastView = view; };
  f.native.writeMarker = async () => {};
  f.native.call = async method => {
    assert.equal(method, "signOut");
    await f.native.onPhase({ kind: "signed_out" });
    return { kind: "signed_out", signOutResult: { server: "revoked", local: "erased" } };
  };
  await f.native.signOut();
  assert.deepEqual(lastView.failures, []);
  assert.deepEqual(lastView.conflicts, []);
  assert.equal(lastView.bound, false);
});

for (const seed of [169, 230, 241]) {
  test(`native mirror preserves documents and settles after mixed operations (seed ${seed})`, async t => {
    const f = fixture(t);
    let random = seed;
    const pick = length => {
      random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
      return Math.floor(random / 2 ** 32 * length);
    };
    const operations = ["create", "edit", "move", "delete", "toggle exclusion", "echo", "conflict", "excluded delete"];
    const expected = new Map();
    const excluded = new Map();
    const preserved = [];
    let skipArchive = false;
    const writes = [];
    const call = f.native.call;
    f.native.call = async (method, ...args) => {
      if (["create", "replace", "remove"].includes(method)) writes.push(method);
      return call(method, ...args);
    };
    for (let step = 0; step < 80; step++) {
      const paths = [...expected.keys()].filter(p => !skipArchive || !p.startsWith("Archive/"));
      const operation = paths.length ? operations[pick(operations.length)] : "create";
      const file = paths[pick(paths.length)];
      const doc = `document ${seed}/${step}\n`;
      const context = `seed ${seed}, step ${step}, operation ${operation}, path ${file}`;
      const writesBefore = writes.length;
      let moved;
      switch (operation) {
        case "create": {
          const next = `new-${step}.md`;
          f.put(next, doc);
          expected.set(next, doc);
          break;
        }
        case "edit":
          f.put(file, doc);
          expected.set(file, doc);
          break;
        case "move": {
          const next = `${pick(2) ? "Archive/" : ""}moved-${step}.md`;
          fs.mkdirSync(path.dirname(path.join(f.root, next)), { recursive: true });
          fs.renameSync(path.join(f.root, file), path.join(f.root, next));
          moved = { next, id: f.remote.get(file).id };
          const skipped = skipArchive && next.startsWith("Archive/");
          const edited = !skipped && pick(2) === 1;
          if (edited) f.put(next, doc);
          expected.set(next, edited ? doc : expected.get(file));
          expected.delete(file);
          if (skipped) excluded.set(next, expected.get(next));
          break;
        }
        case "delete":
          fs.unlinkSync(path.join(f.root, file));
          expected.delete(file);
          break;
        case "toggle exclusion":
          skipArchive = !skipArchive;
          await f.native.setDevice({ skip: [], folders: skipArchive ? ["Archive"] : [] });
          excluded.clear();
          if (skipArchive) {
            for (const [p, bytes] of expected) if (p.startsWith("Archive/")) excluded.set(p, bytes);
          }
          break;
        case "echo": {
          // The remote already has the bytes this device would send.
          const { id } = f.remote.get(file);
          f.put(file, doc);
          f.putRemote(file, doc, `echo-${step}`, id);
          expected.set(file, doc);
          break;
        }
        case "conflict": {
          const { id } = f.remote.get(file);
          f.put(file, doc);
          f.putRemote(file, `remote ${doc}`, `conflict-${step}`, id);
          expected.set(file, `remote ${doc}`);
          preserved.push(doc);
          break;
        }
        case "excluded delete": {
          // Local deletion under the device filter must never reach the server.
          const entry = [...excluded.keys()][pick(excluded.size)];
          if (entry) {
            fs.rmSync(path.join(f.root, entry), { force: true });
            excluded.set(entry, null);
          }
          break;
        }
      }
      await f.pass();
      if (operation === "echo") assert.equal(writes.length, writesBefore, context);
      if (moved) assert.equal(f.remote.get(moved.next)?.id, moved.id, context);
      const copies = [...f.remote].filter(([p]) => p.includes(" (conflict "));
      assert.deepEqual(copies.map(([, record]) => record.document).sort(), [...preserved].sort(), context);
      for (const [copy, record] of copies) assert.equal(f.read(copy), record.document, context);
      assert.deepEqual(new Map([...f.remote].filter(([p]) => !p.includes(" (conflict "))
        .map(([p, record]) => [p, record.document])), expected, context);
      for (const [p, bytes] of expected) {
        const local = excluded.has(p) ? excluded.get(p) : bytes;
        if (local === null) assert.equal(fs.existsSync(path.join(f.root, p)), false, context);
        else assert.equal(f.read(p), local, context);
        if (excluded.has(p)) assert.equal(f.native.data.paths[p], undefined, context);
      }
      const localPaths = async () => [...await f.native.localPaths(), ...await f.native.localPaths(true)].sort();
      const disk = await localPaths();
      assert.deepEqual(disk, [...expected.keys(), ...copies.map(([copy]) => copy)]
        .filter(p => excluded.get(p) !== null).sort(), context);
      const remote = structuredClone(f.remote);
      const writeCount = writes.length;
      await f.pass();
      assert.equal(writes.length, writeCount, context);
      assert.deepEqual(f.remote, remote, context);
      assert.deepEqual(await localPaths(), disk, context);
      assert.deepEqual(f.native.view().failures, [], context);
    }
  });
}

for (const seed of [170, 231]) {
  test(`controller follows vault ownership across daemon status changes (seed ${seed})`, async t => {
    const f = fixture(t);
    const marker = path.join(f.root, ".mdbase/host.json");
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    const note = "Never written by ownership detection";
    f.put("note.md", note);
    let state = "unconfigured";
    let active = 0, starts = 0, statusCalls = 0, links = 0;
    let lastCollection, reportNative;
    const controller = new SyncController({
      vaultPath: () => f.root,
      vaultTopLevel: () => [], workspace: () => ({}), binaryOverride: () => "", appVersion: "test", openUrl() {},
      createNative: async (changed, id) => {
        assert.equal(id, lastCollection);
        reportNative = changed;
        starts++;
        return {
          load() { assert.equal(++active, 1); },
          unload() { assert.equal(--active, 0); },
        };
      },
    }, false);
    controller.stopped = false;
    t.after(() => controller.stop());
    controller.cli.status = async () => {
      statusCalls++;
      if (state === "unreachable") throw new Error("daemon offline");
      return {
        account: { signed_in: true },
        collections: [{
          id: "collection", root: f.root, mode: "synced", state: "ready",
          notices: state === "approval" ? [{ code: "devices_waiting_for_approval" }] : [],
        }],
      };
    };
    controller.cli.run = async args => {
      assert.deepEqual(args, ["device", "pending", "collection"]);
      return [{ device_id: "device", name: "Tablet" }];
    };
    controller.ensureLink = async () => { links++; };

    const states = ["unconfigured", "reachable", "unreachable", "approval", "native"];
    let random = seed;
    let previous;
    for (let step = 0; step < 60; step++) {
      random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
      state = states[Math.floor(random / 2 ** 32 * states.length)];
      const context = `seed ${seed}, step ${step}, ${previous} → ${state}`;
      if (state === "unconfigured") fs.rmSync(marker, { force: true });
      else fs.writeFileSync(marker, JSON.stringify(state === "native" ? { host: "obsidian" }
        : { host: "daemon", collection_id: "collection", heartbeat_ms: 0 }));
      const counters = [starts, statusCalls, links];
      await controller.refresh();
      const native = state === "native" || state === "unconfigured";
      const linked = state === "reachable" || state === "approval";
      if (native) {
        const kind = state === "unconfigured" ? "signed_out" : "ready";
        reportNative(state, { kind });
        assert.equal(controller.snapshot.direct?.phase.kind, kind, context);
      }
      assert.equal(Boolean(controller.native), native, context);
      assert.equal(Boolean(controller.snapshot.direct), native, context);
      assert.equal(active, native ? 1 : 0, context);
      assert.equal(starts - counters[0], native && previous !== "native" && previous !== "unconfigured" ? 1 : 0, context);
      assert.equal(statusCalls - counters[1], native ? 0 : 1, context);
      assert.equal(links - counters[2], linked ? 1 : 0, context);
      assert.equal(controller.snapshot.daemon, state === "unreachable" ? "daemon_status_unknown" : "running", context);
      if (linked) assert.equal(controller.snapshot.collection?.id, "collection", context);
      if (!native) assert.deepEqual(controller.snapshot.approvals,
        state === "approval" ? [{ device: "device", name: "Tablet" }] : [], context);
      assert.equal(f.read("note.md"), note, context);
      if (state !== "native" && state !== "unconfigured") lastCollection = "collection";
      previous = state;
    }
    controller.stop();
    assert.equal(active, 0);
  });
}

test("guarded creates retain exact note bytes through a second mirror pass", async t => {
  const f = fixture(t);
  const documents = ["", "---\ntitle: [broken\n---\n", "\uFEFF---\r\ntitle: café\r\n---\r\n🙂\r\n", "---\ntitle: 東京\n---\n"];
  let seed = 257;
  for (let i = documents.length - 1; i > 0; i--) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const j = seed % (i + 1);
    [documents[i], documents[j]] = [documents[j], documents[i]];
  }
  const notes = documents.map((doc, i) => ({ path: `研究/📝/café-${i}.md`, doc }));
  const writeFile = async (path, content) => {
    f.put(path, content);
    return new TFile(path);
  };
  for (const note of notes) {
    assert.ok(await f.native.createRecord(note.path, note.doc, writeFile));
    assert.equal(await f.native.createRecord(note.path, "duplicate", writeFile), null);
  }
  for (let pass = 0; pass < 2; pass++) {
    assert.equal(await f.pass(), true);
    for (const note of notes) {
      assert.equal(f.remote.get(note.path)?.document, note.doc, note.path);
      assert.equal(f.read(note.path), note.doc);
      assert.equal(f.native.data.paths[note.path].hash, digest(note.doc));
      assert.equal(f.remote.get(note.path).revision, "created");
    }
    assert.deepEqual(f.native.view().conflicts, []);
  }
});

for (const [kind, folder, name] of [
  ["r13-check", "records", "R13 seed"],
  ["task", "Tasks", "Plan"],
  ["reader-annotation", "Reader/highlights", "Quote"],
  ["manuscript", "Drafts", "Chapter"],
]) test(`typed recovery keeps the ${kind} edit as one synced file outside the record list`, async t => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 11, 1, 10, 42) });
  f.native.data.vaultId = "0a19cc-test";
  const p = `${folder}/${name}.md`;
  f.baseline(p);
  f.putResource(`_types/${kind}.md`, `---\nkind: mdbase.type\nname: ${kind}\nversion: 1\nmatch:\n  path_glob: "${folder}/*.md"\nschema:\n  dialect: json-schema-2020-12\n  value: {type: object}\n---\n`);
  const header = `---\r\ntype: ${kind}\r\nid: shared-id\r\ntitle: ${name}\r\n---\r\n`;
  const mine = header + "offline café\r\n", theirs = header + "online\r\n";
  f.put(p, mine); f.putRemote(p, theirs, "r2");
  const uploads = new Map(), call = f.native.call;
  f.native.call = async (method, ...args) => {
    if (method === "upload") {
      const [target, bytes] = args;
      uploads.set(target, Buffer.from(bytes));
      return { id: "copy-id", path: target, digest: digest(bytes), size: bytes.length, confirmed: true };
    }
    if (method === "uploadForget") return true;
    if (method === "filesAll") return [...uploads].map(([path, bytes]) => ({
      id: "copy-id", path, digest: digest(bytes), size: bytes.length, confirmed: true,
    }));
    return call(method, ...args);
  };
  assert.equal(await f.native.reconcileAll(), true);
  assert.deepEqual([...f.remote.keys()], [p], "the original is the only record with this ID");
  const copy = `mdbase recovery/${folder}/${name} (conflict 2026-12-01 1042 0a19cc).md.mdbase-conflict`;
  assert.deepEqual(uploads.get(copy), Buffer.from(mine));
  assert.deepEqual(fs.readFileSync(path.join(f.root, copy)), Buffer.from(mine));
  assert.equal(f.read(p), theirs);
  assert.deepEqual(f.native.view().conflicts, [{ path: p, copy }]);
  f.native.data = await f.native.readData();
  assert.equal(Object.values(f.native.data.conflictCopies)[0].awaitingReview, true);
  assert.equal(Notice.latest.original, p);
  assert.equal(Notice.latest.action.text, "Open conflict copy");
  let opened;
  f.native.app.workspace.getLeaf = () => ({ openFile: async file => { opened = file.path; } });
  Notice.latest.action.onclick();
  assert.equal(opened, copy);
  f.put(copy, mine + "reviewed");
  await f.native.keepConflictCopies(copy);
  assert.deepEqual(f.native.view().conflicts, [{ path: p, copy }], "unsynced edit retained");
  await f.native.reconcileAll();
  assert.deepEqual(uploads.get(copy), Buffer.from(mine + "reviewed"));
  await f.native.keepConflictCopies(copy);
  assert.deepEqual(f.native.view().conflicts, []);
});

test("a collection that treats the recovery extension as a record keeps the original local edit", async t => {
  const f = fixture(t), p = "Tasks/A.md";
  f.baseline(p);
  f.putResource("mdbase.yaml", JSON.stringify({ settings: { record_extensions: ["md", "mdbase-conflict"] } }));
  f.putResource("_types/task.md", "---\nname: task\n---\n");
  f.put(p, "offline task"); f.putRemote(p, "online task", "r2");
  assert.equal(await f.native.reconcileAll(), false);
  assert.equal(f.read(p), "offline task");
  assert.equal(f.native.data.pathFailures[p].reason, "not_a_file_path");
  assert.deepEqual([...f.remote.keys()], [p]);
});

test("open views that briefly disagree settle on retry and sync without errors", async t => {
  const f = fixture(t);
  f.baseline("note.md");
  f.native.editorSettleDelaysMs = [5, 5, 5];
  Notice.latest = null;
  let reads = 0;
  let secondPane = "base";
  const view = getText => ({ view: { file: new TFile("note.md"), editor: {}, getViewData: getText } });
  f.native.app.workspace.getLeavesOfType = () => [
    view(() => "edited"),
    view(() => {
      // Catch up on the second read, mirroring Obsidian's ~10 ms sibling-pane sync.
      if (++reads >= 2) secondPane = "edited";
      return secondPane;
    }),
  ];
  assert.equal(await f.pass(), true);
  assert.equal(f.remote.get("note.md")?.document, "edited");
  assert.deepEqual(f.native.view().failures, []);
  assert.equal(f.native.data.pathFailures?.["note.md"], undefined);
  assert.equal(Notice.latest, null);
  assert.notEqual(f.native.statusKind, "problem");
});

test("open views that keep disagreeing skip quietly without failing or stopping sync and converge once settled", async t => {
  const f = fixture(t);
  f.baseline("note.md");
  f.put("other.md", "other base"); f.putRemote("other.md", "other base", "r1", "other-id");
  f.native.data.paths["other.md"] = { id: "other-id", kind: "record", revision: "r1", hash: digest("other base"), disk: f.native.diskIdentity("other.md") };
  f.put("other.md", "other edited");
  f.native.editorSettleDelaysMs = [1, 1];
  Notice.latest = null;
  let secondPane = "base";
  const view = getText => ({ view: { file: new TFile("note.md"), editor: {}, getViewData: getText } });
  f.native.app.workspace.getLeavesOfType = () => [
    view(() => "edited"),
    view(() => secondPane),
  ];

  // Persistent disagreement during initial scan: skip quietly, keep remote intact, sync unrelated files.
  assert.equal(await f.pass(), false);
  assert.equal(f.remote.get("other.md")?.document, "other edited");
  assert.equal(f.remote.get("note.md")?.document, "base");
  assert.deepEqual(f.native.view().failures, []);
  assert.equal(f.native.data.pathFailures?.["note.md"], undefined);
  assert.equal(Notice.latest, null);
  assert.notEqual(f.native.statusKind, "problem");
  assert.notEqual(f.native.editorRetryTimer, null);
  f.native.clearEditorRetry();

  // Disagreement appearing only on the second read (main loop) or third read (sendNotes)
  // must also defer quietly rather than throwing out of the pass or recording a failure.
  for (const disagreeOnCall of [2, 3]) {
    let localCalls = 0;
    const origLocal = f.native.local.bind(f.native);
    f.native.local = async p => {
      if (p === "note.md") {
        localCalls++;
        secondPane = localCalls === disagreeOnCall ? "base" : "edited";
      }
      return origLocal(p);
    };
    Notice.latest = null;
    assert.equal(await f.pass(), false, `disagreement on local() call ${disagreeOnCall} should defer quietly`);
    assert.equal(f.remote.get("note.md")?.document, "base");
    assert.deepEqual(f.native.view().failures, []);
    assert.equal(f.native.data.pathFailures?.["note.md"], undefined);
    assert.equal(Notice.latest, null);
    assert.notEqual(f.native.statusKind, "problem");
    f.native.clearEditorRetry();
    f.native.local = origLocal;
  }

  // Once the sibling pane catches up, the note syncs cleanly.
  secondPane = "edited";
  assert.equal(await f.pass(), true);
  assert.equal(f.remote.get("note.md")?.document, "edited");
  assert.deepEqual(f.native.view().failures, []);
  assert.equal(f.native.editorRetryCount, 0);
  assert.equal(Notice.latest, null);
});

test("the ordinary mirror remembers its own pending send before confirmation", async t => {
  const f = fixture(t), p = "note.md";
  f.baseline(p);
  f.put(p, "ordinary edit");
  const original = f.native.call.bind(f.native);
  let sends = 0;
  f.native.call = async (method, ...args) => {
    if (method !== "replace") return original(method, ...args);
    sends++;
    assert.equal((await f.native.readData()).sending[p], digest("ordinary edit"));
    // The store accepted the offline write; the confirmation reply was lost.
    f.putRemote(p, "ordinary edit", "pending"); f.remote.get(p).confirmed = false;
    throw Object.assign(new Error("receipt unavailable"), { code: "unavailable" });
  };
  await f.pass(); await f.pass(false, undefined, true);
  assert.equal(f.native.data.paths[p].hash, digest("ordinary edit"));
  assert.equal(f.native.data.sending[p], undefined);
  f.putRemote(p, "ordinary edit", "confirmed");
  await f.pass();
  assert.equal(f.native.data.paths[p].revision, "confirmed");
  assert.equal(sends, 1);
  assert.deepEqual(f.native.app.vault.getFiles().map(file => file.path), [p]);
});

for (const timing of ["before listing", "during delete"]) {
  test("kept delete reports a newer note once: " + timing, async t => {
    const f = fixture(t), p = "note.md"; f.baseline(p);
    fs.unlinkSync(path.join(f.root, p));
    const call = f.native.call;
    let removes = 0;
    f.native.call = async (method, ...args) => {
      if (method !== "remove") return call(method, ...args);
      removes++;
      f.putRemote(p, "newer", "r2");
      throw Object.assign(new Error("CAS"), { code: "conflict", reason: "revision" });
    };
    if (timing === "before listing") f.putRemote(p, "newer", "r2");
    const start = Notice.messages.length;
    await f.pass(); await f.pass();
    assert.equal(removes, timing === "before listing" ? 0 : 1);
    assert.equal(f.read(p), "newer");
    assert.deepEqual(f.native.activity.map(x => [x.path, x.kind]), [[p, "kept"]]);
    assert.deepEqual(Notice.messages.slice(start), ["Not deleted: changed on another device (note.md)"]);
  });
}

test("kept delete excludes first arrivals, replacements and uncontested deletes", async t => {
  const f = fixture(t), p = "note.md", start = Notice.messages.length;
  f.putRemote(p, "first"); await f.pass();
  assert.equal(f.native.activity[0].kind, "downloaded");
  fs.unlinkSync(path.join(f.root, p));
  f.putRemote(p, "replacement", "r2", "other"); await f.pass();
  assert.equal(f.read(p), "replacement");
  assert.equal(f.native.activity[0].kind, "downloaded");
  fs.unlinkSync(path.join(f.root, p)); await f.pass();
  assert.equal(f.remote.has(p), false);
  assert.equal(f.native.activity[0].kind, "deleted_remote");
  assert.deepEqual(Notice.messages.slice(start), []);
});

test("kept delete leaves refused definition deletes as definition conflicts", async t => {
  const f = fixture(t), p = "_types/book.md";
  f.putResource(p, "base"); await f.pass();
  fs.unlinkSync(path.join(f.root, p));
  const call = f.native.call;
  f.native.call = async (method, ...args) => {
    if (method === "resourceDelete") f.putResource(p, "newer");
    return call(method, ...args);
  };
  const start = Notice.messages.length;
  await f.pass();
  assert.equal(f.native.data.pathFailures[p].reason, "definition_conflict");
  assert.equal(f.native.activity[0].kind, "not_synced");
  assert.ok(!Notice.messages.slice(start).some(m => String(m).includes("Not deleted")));
});

test("kept delete restores a changed attachment and names it in one notice", async t => {
  const f = fixture(t), p = "scan.pdf", start = Notice.messages.length;
  const call = f.native.call;
  let bytes = Buffer.from("first"), done;
  f.native.call = async (method, ...args) => {
    if (method === "filesAll") return [{ path: p, id: "scan", digest: digest(bytes), size: bytes.length, confirmed: true }];
    if (method === "downloadOpen") { done = false; return "scan"; }
    if (method === "downloadNext") {
      if (done) return { done: true };
      done = true; return { done: false, bytes };
    }
    if (method === "downloadClose") return true;
    return call(method, ...args);
  };
  await f.pass();
  assert.equal(f.native.activity[0].kind, "downloaded");
  fs.unlinkSync(path.join(f.root, p)); bytes = Buffer.from("changed");
  await f.pass(); await f.pass();
  assert.equal(f.read(p), "changed");
  assert.deepEqual(f.native.activity.map(x => x.kind), ["kept", "downloaded"]);
  assert.deepEqual(Notice.messages.slice(start), ["Not deleted: changed on another device (scan.pdf)"]);
});
