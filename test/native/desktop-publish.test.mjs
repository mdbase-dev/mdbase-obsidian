import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { DownloadPull, digest, fixture } from "./sync-fixture.mjs";

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test("DesktopHost.publish preserves birthtimeMs and inode when updating existing files (grow, shrink, empty)", async t => {
  const f = fixture(t);
  const target = path.join(f.root, "note.md");
  fs.writeFileSync(target, "initial content");
  const before = fs.statSync(target);
  const incoming = path.join(f.root, ".mdbase", "incoming");
  fs.mkdirSync(incoming, { recursive: true });

  await wait(40);
  let expected = digest("initial content");
  for (const next of ["longer updated content with extra text", "short", ""]) {
    const staged = path.join(incoming, `${f.native.host.uuid()}.tmp`);
    fs.writeFileSync(staged, next);
    await f.native.host.publish(staged, target, expected, digest(next), () => {}, () => {});
    const after = fs.statSync(target);
    assert.equal(fs.readFileSync(target, "utf8"), next);
    assert.equal(fs.existsSync(staged), false);
    assert.equal(after.ino, before.ino, "inode preserved across in-place update");
    assert.equal(after.birthtimeMs, before.birthtimeMs, "birthtimeMs preserved across in-place update");
    expected = digest(next);
  }
});

test("pulling a remote edit into an existing note preserves birthtimeMs and disk identity", async t => {
  const f = fixture(t);
  f.baseline("note.md");
  const target = path.join(f.root, "note.md");
  const before = fs.statSync(target);

  await wait(40);
  f.putRemote("note.md", "remote updated body", "r2");
  assert.equal(await f.pass(), true);

  const after = fs.statSync(target);
  assert.equal(f.read("note.md"), "remote updated body");
  assert.equal(after.ino, before.ino);
  assert.equal(after.birthtimeMs, before.birthtimeMs);
  assert.equal(f.native.data.paths["note.md"].disk.ino, before.ino);
  assert.equal(f.native.data.paths["note.md"].disk.birthtimeMs, before.birthtimeMs);
});

test("pullFile updating an existing large attachment (>64 KiB) streams in place and preserves birthtimeMs", async t => {
  const f = fixture(t);
  const p = "assets/photo.bin";
  const initial = Buffer.alloc(100_000, 0x11);
  const updated = Buffer.alloc(150_000, 0x22);
  f.put(p, initial);
  const target = path.join(f.root, p);
  const before = fs.statSync(target);

  const streams = new Map();
  const baseCall = f.native.call;
  f.native.call = async (method, ...args) => {
    if (method === "filesAll") return [{ id: "att-1", path: p, digest: digest(updated), size: updated.length, confirmed: true }];
    if (method === "downloadOpen") {
      streams.set("tok", new DownloadPull((async function* () {
        yield updated.subarray(0, 80_000);
        yield updated.subarray(80_000);
      })()));
      return "tok";
    }
    if (method === "downloadNext") return streams.get(args[0]).next();
    if (method === "downloadClose") { await streams.get(args[0]).close(); streams.delete(args[0]); return true; }
    return baseCall(method, ...args);
  };
  f.native.data.paths[p] = { id: "att-1", kind: "file", revision: digest(initial), hash: digest(initial), disk: f.native.diskIdentity(p) };

  await wait(40);
  assert.equal(await f.pass(), true);

  const after = fs.statSync(target);
  assert.deepEqual(fs.readFileSync(target), updated);
  assert.equal(after.ino, before.ino);
  assert.equal(after.birthtimeMs, before.birthtimeMs);
  assert.deepEqual(fs.readdirSync(path.join(f.root, ".mdbase/incoming")), []);
});

test("DesktopHost.publish enforces expectedHash, guards, digest, brand-new atomicity, and symlink refusal", async t => {
  const f = fixture(t);
  const incoming = path.join(f.root, ".mdbase", "incoming");
  fs.mkdirSync(incoming, { recursive: true });
  const stage = text => {
    const file = path.join(incoming, `${f.native.host.uuid()}.tmp`);
    fs.writeFileSync(file, text);
    return file;
  };

  // Brand-new file publishes atomically and cleans up staged file.
  const created = path.join(f.root, "brand-new.md");
  const s1 = stage("fresh");
  await f.native.host.publish(s1, created, undefined, digest("fresh"), () => {}, () => {});
  assert.equal(fs.readFileSync(created, "utf8"), "fresh");
  assert.equal(fs.existsSync(s1), false);

  // Brand-new publish refuses if target appeared concurrently.
  const s2 = stage("overwrite attempt");
  let activeCalled = false;
  await assert.rejects(
    f.native.host.publish(s2, created, undefined, digest("overwrite attempt"), () => {}, () => { activeCalled = true; }),
    { code: "local_changed" },
  );
  assert.equal(activeCalled, false);
  assert.equal(fs.readFileSync(created, "utf8"), "fresh");
  assert.equal(fs.existsSync(s2), true);
  fs.unlinkSync(s2);

  // Concurrent local edit on existing file refuses before active() without changing target.
  const s3 = stage("remote edit");
  await assert.rejects(
    f.native.host.publish(s3, created, digest("fresh"), digest("remote edit"), async () => {
      fs.writeFileSync(created, "concurrent local edit");
    }, () => { activeCalled = true; }),
    { code: "local_changed" },
  );
  assert.equal(activeCalled, false);
  assert.equal(fs.readFileSync(created, "utf8"), "concurrent local edit");
  fs.unlinkSync(s3);

  // Concurrent local delete on existing file refuses with local_changed and does not recreate target.
  const vanished = path.join(f.root, "vanished.md");
  const s4 = stage("remote edit");
  await assert.rejects(
    f.native.host.publish(s4, vanished, digest("old"), digest("remote edit"), () => {}, () => { activeCalled = true; }),
    { code: "local_changed" },
  );
  assert.equal(activeCalled, false);
  assert.equal(fs.existsSync(vanished), false);
  fs.unlinkSync(s4);

  // Failed active() guard refuses before modifying a single byte.
  const s5 = stage("should not write");
  await assert.rejects(
    f.native.host.publish(s5, created, digest("concurrent local edit"), digest("should not write"), () => {}, () => {
      throw Object.assign(new Error("editor changed"), { code: "local_changed" });
    }),
    { code: "local_changed" },
  );
  assert.equal(fs.readFileSync(created, "utf8"), "concurrent local edit");
  fs.unlinkSync(s5);

  // Digest mismatch on staged file refuses before calling guard() or active().
  const s6 = stage("corrupt bytes");
  let guardCalled = false;
  await assert.rejects(
    f.native.host.publish(s6, created, digest("concurrent local edit"), digest("expected bytes"), () => { guardCalled = true; }),
    /digest mismatch/,
  );
  assert.equal(guardCalled, false);
  assert.equal(fs.readFileSync(created, "utf8"), "concurrent local edit");
  fs.unlinkSync(s6);

  // Symlink target is refused.
  const linkTarget = path.join(f.root, "symlink.md");
  fs.symlinkSync(created, linkTarget);
  const s7 = stage("via symlink");
  await assert.rejects(
    f.native.host.publish(s7, linkTarget, digest("concurrent local edit"), digest("via symlink"), () => {}),
    { code: "unsafe_symlink" },
  );
  assert.equal(fs.readFileSync(created, "utf8"), "concurrent local edit");
  fs.unlinkSync(s7);
  fs.unlinkSync(linkTarget);
});

test("DesktopHost.publish rolls back original bytes and preserves birthtimeMs on mid-write I/O failure", async t => {
  const f = fixture(t);
  const target = path.join(f.root, "note.md");
  const original = "original intact document";
  fs.writeFileSync(target, original);
  const before = fs.statSync(target);
  const incoming = path.join(f.root, ".mdbase", "incoming");
  fs.mkdirSync(incoming, { recursive: true });
  const staged = path.join(incoming, `${f.native.host.uuid()}.tmp`);
  const replacement = "replacement that fails on truncate";
  fs.writeFileSync(staged, replacement);

  const realFs = f.native.host.fs;
  let failedOnce = false;
  f.native.host.fs = {
    ...realFs,
    ftruncateSync(fd, len) {
      if (!failedOnce) {
        failedOnce = true;
        throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
      }
      return realFs.ftruncateSync(fd, len);
    },
  };

  await wait(40);
  await assert.rejects(
    f.native.host.publish(staged, target, digest(original), digest(replacement), () => {}, () => {}),
    { code: "ENOSPC" },
  );
  const after = fs.statSync(target);
  assert.equal(fs.readFileSync(target, "utf8"), original, "original bytes restored after mid-write failure");
  assert.equal(after.ino, before.ino);
  assert.equal(after.birthtimeMs, before.birthtimeMs);
  assert.equal(fs.existsSync(staged), true);
  fs.unlinkSync(staged);
});

test("DesktopHost.publish falls back to renameSync when hard links are unsupported for brand-new files", async t => {
  const f = fixture(t);
  const incoming = path.join(f.root, ".mdbase", "incoming");
  fs.mkdirSync(incoming, { recursive: true });
  const staged = path.join(incoming, `${f.native.host.uuid()}.tmp`);
  fs.writeFileSync(staged, "brand new via fallback");
  const target = path.join(f.root, "fallback.md");

  const realFs = f.native.host.fs;
  f.native.host.fs = {
    ...realFs,
    linkSync() { throw Object.assign(new Error("not supported"), { code: "ENOTSUP" }); },
  };

  await f.native.host.publish(staged, target, undefined, digest("brand new via fallback"), () => {}, () => {});
  assert.equal(fs.readFileSync(target, "utf8"), "brand new via fallback");
  assert.equal(fs.existsSync(staged), false);
});

// Helper that simulates a case-insensitive filesystem (Windows NTFS / macOS APFS)
// on top of a real directory on Linux by resolving paths case-insensitively.
function simulateCaseInsensitiveHost(f) {
  const resolveOnDisk = rel => {
    const parts = rel.split("/").filter(Boolean);
    let current = f.root;
    const actualParts = [];
    for (const part of parts) {
      if (!fs.existsSync(current)) return null;
      const entries = fs.readdirSync(current);
      const match = entries.find(e => e.toLowerCase() === part.toLowerCase());
      if (!match) return null;
      actualParts.push(match);
      current = path.join(current, match);
    }
    return { actualRel: actualParts.join("/"), actualFull: current };
  };
  const relOf = full => {
    const rel = path.relative(f.root, full);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
    return rel.split(path.sep).join("/");
  };
  const host = f.native.host;
  const origExists = host.exists.bind(host);
  const origReadBytes = host.readBytes.bind(host);
  host.actualPath = rel => resolveOnDisk(rel)?.actualRel ?? null;
  host.exists = file => {
    const rel = relOf(file);
    return rel ? resolveOnDisk(rel) !== null : origExists(file);
  };
  host.readBytes = async file => {
    const rel = relOf(file);
    const hit = rel ? resolveOnDisk(rel) : null;
    return origReadBytes(hit ? hit.actualFull : file);
  };
  const origRename = f.native.app.vault.rename;
  f.native.app.vault.rename = async (file, to) => {
    const fromHit = resolveOnDisk(file.path);
    const src = fromHit ? fromHit.actualFull : path.join(f.root, file.path);
    const dst = path.join(f.root, to);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (fromHit && fromHit.actualRel.toLowerCase() === to.toLowerCase() && fromHit.actualRel !== to) {
      const tmp = path.join(f.root, `.case-rename-${Date.now()}.tmp`);
      fs.renameSync(src, tmp);
      fs.renameSync(tmp, dst);
      return;
    }
    return origRename(file, to);
  };
  return { resolveOnDisk };
}

test("case-insensitive host: remote case-only rename does not create a spurious conflict copy or delete source", async t => {
  const f = fixture(t);
  f.baseline("Tasks/Buy milk.md");
  simulateCaseInsensitiveHost(f);

  const before = fs.statSync(path.join(f.root, "Tasks/Buy milk.md"));
  f.remote.delete("Tasks/Buy milk.md");
  f.putRemote("Tasks/buy milk.md", "base", "r2");

  assert.equal(await f.pass(), true);
  assert.equal(f.read("Tasks/buy milk.md"), "base");
  assert.deepEqual(fs.readdirSync(path.join(f.root, "Tasks")), ["buy milk.md"]);
  assert.deepEqual(f.native.view().conflicts, []);
  assert.deepEqual(f.native.view().failures, []);
  assert.equal(f.remote.size, 1);
  assert.equal(f.remote.get("Tasks/buy milk.md")?.id, "original");
  assert.equal(fs.statSync(path.join(f.root, "Tasks/buy milk.md")).birthtimeMs, before.birthtimeMs);
});

test("case-insensitive host: local folder case-only rename moves existing remote records without duplicating them", async t => {
  const f = fixture(t);
  f.baseline("Tasks/Buy milk.md");
  simulateCaseInsensitiveHost(f);

  const writes = [];
  const call = f.native.call;
  f.native.call = async (method, ...args) => {
    if (["create", "replace", "remove"].includes(method)) writes.push([method, ...args]);
    return call(method, ...args);
  };

  // Rename folder in case only outside Obsidian (or via TFolder rename).
  const tmp = path.join(f.root, "tasks-tmp");
  fs.renameSync(path.join(f.root, "Tasks"), tmp);
  fs.renameSync(tmp, path.join(f.root, "tasks"));

  assert.equal(await f.pass(), true);
  assert.deepEqual(writes.map(([m]) => m), ["replace"], "moved existing record instead of creating a duplicate");
  assert.deepEqual([...f.remote.keys()], ["tasks/Buy milk.md"]);
  assert.equal(f.remote.get("tasks/Buy milk.md")?.id, "original");
  assert.deepEqual(f.native.view().conflicts, []);
  assert.deepEqual(f.native.view().failures, []);
});

test("case-insensitive host: an unpaired local spelling cannot delete the original remote record", async t => {
  const f = fixture(t);
  const from = "Notes/mdbase.md", to = "Notes/Mdbase.md";
  f.baseline(from);
  delete f.native.data.paths[from].disk; // A valid journal without a saved file identity.
  fs.renameSync(path.join(f.root, from), path.join(f.root, to));
  f.put(to, "different local bytes");
  simulateCaseInsensitiveHost(f);

  const writes = [];
  const call = f.native.call;
  f.native.call = async (method, ...args) => {
    if (["create", "replace", "remove"].includes(method)) writes.push(method);
    return call(method, ...args);
  };

  await f.pass();
  await f.pass();
  assert.deepEqual(writes, [], "an ambiguous spelling must never send a delete or a create");
  assert.equal(f.remote.get(from)?.id, "original");
  assert.equal(f.remote.get(from)?.document, "base");
  assert.equal(f.read(to), "different local bytes");
  assert.equal(f.native.data.pathFailures?.[from]?.code, "case_collision");

  fs.unlinkSync(path.join(f.root, to));
  await f.pass();
  assert.deepEqual(writes, ["remove"], "a genuine absence still allows a delete");
  assert.equal(f.remote.size, 0);
  assert.deepEqual(f.native.view().failures, []);
});

test("case-insensitive host: a spelling change during reconciliation prevents a delete", async t => {
  const f = fixture(t);
  const from = "Notes/mdbase.md", to = "Notes/Mdbase.md";
  f.baseline(from);
  const parked = path.join(f.root, ".plugin", "parked.md");
  fs.renameSync(path.join(f.root, from), parked);
  simulateCaseInsensitiveHost(f);

  const local = f.native.local.bind(f.native);
  let reads = 0;
  f.native.local = async p => {
    const result = await local(p);
    // The source was absent in the topology scan and when read for the path decision.
    if (p === from && ++reads === 2) fs.renameSync(parked, path.join(f.root, to));
    return result;
  };

  assert.equal(await f.pass(), false);
  assert.equal(f.remote.get(from)?.id, "original");
  assert.equal(f.read(to), "base");
  assert.equal(f.native.data.pathFailures?.[from]?.code, "case_collision");
});

test("case-insensitive host: distinct remote file colliding in case with local file fails closed without looping or overwriting", async t => {
  const f = fixture(t);
  f.baseline("Notes/note.md");
  simulateCaseInsensitiveHost(f);
  const host = f.native.host;
  const realFs = host.fs;
  // Make lstatSync also resolve case-insensitively as NTFS/APFS do.
  host.fs = {
    ...realFs,
    lstatSync(p) {
      if (p === path.join(f.root, "Notes/Note.md")) return realFs.lstatSync(path.join(f.root, "Notes/note.md"));
      return realFs.lstatSync(p);
    },
  };

  f.putRemote("Notes/Note.md", "different remote content", "r1", "other-id");
  assert.equal(await f.pass(), false);
  assert.equal(f.read("Notes/note.md"), "base", "existing local file untouched");
  assert.equal(f.native.data.pathFailures["Notes/Note.md"]?.code, "case_collision");
  assert.deepEqual(f.native.view().conflicts, []);
});

test("push retains sending intent if post-write reflection fails so retry recovers cleanly without conflict", async t => {
  const f = fixture(t);
  f.put("task.md", "initial task");
  const baseCall = f.native.call;
  let failGet = true;
  f.native.call = async (method, ...args) => {
    if (method === "create") {
      // Simulate receipt returning revision without document while server kept exact bytes
      await baseCall(method, ...args);
      const rec = f.remote.get(args[0]);
      rec.revision = `sha256:0000000000000000000000000000000000000000000000000000000000000000`;
      return { id: rec.id, path: rec.path, revision: rec.revision, via: "receipt" };
    }
    if (method === "get" && failGet) {
      failGet = false;
      throw Object.assign(new Error("transient read error"), { code: "unavailable" });
    }
    return baseCall(method, ...args);
  };

  await assert.rejects(f.native.push("task.md", await f.native.local("task.md")), { code: "unavailable" });
  assert.equal(f.native.data.sending["task.md"], digest("initial task"), "sending intent retained after post-create failure");

  // On next pass, server has the exact document we sent -> recovers via sending without conflict.
  f.native.call = baseCall;
  assert.equal(await f.pass(), true);
  assert.equal(f.native.data.sending["task.md"], undefined);
  assert.equal(f.native.data.paths["task.md"]?.hash, digest("initial task"));
  assert.deepEqual(f.native.view().conflicts, []);
});

test("vault-mirror pushes request external source while createRecord stays on API source", async t => {
  const f = fixture(t);
  const existingTask = "---\nid: orig-2023\ndateCreated: 2023-05-01T08:30:00.000Z\ndateModified: 2024-02-14T12:00:00.000Z\ntitle: Existing\n---\nBody\n";
  f.put("tasks/existing.md", existingTask);
  const target = path.join(f.root, "tasks/existing.md");
  const before = fs.statSync(target);

  const seenCreates = [];
  const seenReplaces = [];
  const baseCall = f.native.call;
  f.native.call = async (method, ...args) => {
    if (method === "create") {
      seenCreates.push(args);
      const [p, doc, source] = args;
      // Simulate collection lifecycle running only on Source::Api, never on Source::External.
      const stored = source === "external" ? doc : `${doc}dateCreated: 2026-12-02T00:00:00Z\n`;
      f.putRemote(p, stored, digest(stored), `rec-${seenCreates.length}`);
      return f.remote.get(p);
    }
    if (method === "replace") {
      seenReplaces.push(args);
      return baseCall(method, ...args);
    }
    return baseCall(method, ...args);
  };

  // 1. On-disk mirror push uses source: "external" -> preserves original fields and file birthtimeMs.
  assert.equal(await f.pass(), true);
  assert.equal(seenCreates.length, 1);
  assert.deepEqual(seenCreates[0], ["tasks/existing.md", existingTask, "external"]);
  assert.equal(f.read("tasks/existing.md"), existingTask);
  assert.equal(fs.statSync(target).birthtimeMs, before.birthtimeMs);

  // 2. On-disk edit mirrors via replace without rewriting local file.
  const editedTask = existingTask.replace("Body", "Updated body");
  f.put("tasks/existing.md", editedTask);
  assert.equal(await f.pass(), true);
  assert.equal(seenReplaces.length, 1);
  assert.equal(f.remote.get("tasks/existing.md")?.document, editedTask);

  // 3. Intentional UI creation (createRecord) stays on Source::Api (no "external" arg) so lifecycle runs.
  const uiDraft = "---\ntitle: New UI Task\n---\n";
  let writtenContent = "";
  await f.native.createRecord("tasks/new-ui.md", uiDraft, async (p, content) => {
    writtenContent = content;
    f.put(p, content);
    return { path: p };
  });
  assert.equal(seenCreates.length, 2);
  assert.deepEqual(seenCreates[1], ["tasks/new-ui.md", uiDraft]);
  assert.match(writtenContent, /dateCreated: 2026-12-02T00:00:00Z/);
});
