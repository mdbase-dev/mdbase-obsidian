import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { BRIDGE_CHUNK_BYTES, DownloadPull, TFile, digest, fixture } from "./sync-fixture.mjs";

// Fixed seeds give reproducible bytes, including NUL and non-UTF-8 octets.
function seededBytes(seed, size) {
  const bytes = Buffer.alloc(size);
  for (let i = 0; i < size; i++) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    bytes[i] = seed & 0xff;
  }
  return bytes;
}

function observeWrites(f) {
  const writes = [];
  const call = f.native.call;
  f.native.call = async (method, ...args) => {
    if (["create", "replace", "remove"].includes(method)) writes.push([method, ...args]);
    return call(method, ...args);
  };
  return writes;
}

test("a deeply nested folder rename preserves both note IDs and a later folder delete removes only its descendants", async t => {
  const f = fixture(t);
  const source = "Café [old]/2026/資料/Drafts";
  const target = "Café [old]/2026/資料/Final notes!";
  const notes = ["Résumé #1.md", "東京 (2).md"];
  // Identical bytes force move pairing to distinguish the two actual files.
  for (const name of notes) f.put(`${source}/${name}`, "same text");
  const sibling = "Café [old]/2026/資料/keep.md";
  f.put(sibling, "keep this");
  assert.equal(await f.pass(), true);
  const ids = notes.map(name => f.remote.get(`${source}/${name}`).id);
  const retained = f.remote.get(sibling);
  const writes = observeWrites(f);

  fs.renameSync(path.join(f.root, source), path.join(f.root, target));
  await f.native.renameLocal({ path: target }, source);
  for (const [i, name] of notes.entries()) {
    const moved = `${target}/${name}`;
    assert.equal(f.read(moved), "same text");
    assert.equal(f.remote.get(moved)?.id, ids[i]);
    assert.equal(f.native.data.paths[moved]?.id, ids[i]);
    assert.equal(f.remote.has(`${source}/${name}`), false);
  }
  assert.deepEqual(writes.map(([method]) => method), ["replace", "replace"]);

  writes.length = 0;
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 10, 30, 9, 7) });
  fs.rmSync(path.join(f.root, target), { recursive: true });
  assert.equal(await f.pass(true), true);
  assert.deepEqual(writes, [], "the folder deletion is staged during the move window");
  assert.deepEqual(Object.keys(f.native.data.pendingPaths).sort(), notes.map(name => `${target}/${name}`).sort());
  assert.equal(await f.pass(), true);
  assert.deepEqual(writes.map(([method, id]) => [method, id]).sort(), ids.map(id => ["remove", id]).sort());
  assert.deepEqual([...f.remote], [[sibling, retained]]);
  assert.deepEqual(Object.keys(f.native.data.paths), [sibling]);
  assert.deepEqual(Object.keys(f.native.data.pendingPaths), []);
  assert.equal(f.read(sibling), "keep this");
  assert.deepEqual(f.native.view().conflicts, []);
});

test("an explicit rename moves the original record at its newer revision", async t => {
  const f = fixture(t);
  const from = "Before.md", to = "After.md";
  f.baseline(from);
  f.putRemote(from, "base and peer edit", "r2");
  const writes = observeWrites(f);

  fs.renameSync(path.join(f.root, from), path.join(f.root, to));
  await f.native.renameLocal(new TFile(to), from);
  assert.equal(await f.pass(), true);

  assert.deepEqual(writes, [["replace", "original",
    { path: from, doc: "base and peer edit" }, { path: to, doc: "base and peer edit" }, "r2"]]);
  assert.deepEqual([...f.remote.keys()], [to]);
  assert.equal(f.remote.get(to).id, "original");
  assert.equal(f.read(to), "base and peer edit");
  assert.equal(fs.existsSync(path.join(f.root, from)), false);
  assert.deepEqual(f.native.view().conflicts, []);
});

test("a case-only rename with an edit keeps the note ID and reconciles the new bytes", async t => {
  const f = fixture(t);
  const from = "Café notes/Résumé #1.md", to = "Café notes/RÉSUMÉ #1.md";
  f.baseline(from);
  assert.equal(await f.pass(), true);
  const writes = observeWrites(f);
  const edited = seededBytes(0xf013, 24).toString("hex");

  fs.renameSync(path.join(f.root, from), path.join(f.root, to));
  f.put(to, edited);
  await f.native.renameLocal(new TFile(to), from);
  assert.equal(await f.pass(), true);

  assert.deepEqual(writes.map(([method, id, base, next]) => [method, id, base.path, next.path, next.doc]), [
    ["replace", "original", from, to, "base"],
    ["replace", "original", to, to, edited],
  ]);
  assert.deepEqual([...f.remote.keys()], [to]);
  assert.equal(f.remote.get(to).document, edited);
  assert.deepEqual(fs.readdirSync(path.join(f.root, "Café notes")), ["RÉSUMÉ #1.md"]);
  assert.equal(f.native.data.paths[to]?.hash, digest(edited));
  assert.equal(f.native.data.paths[from], undefined);
  assert.deepEqual(f.native.view().conflicts, []);
});

test("a move into a collection exclusion stays local and a move back out publishes the edited note", async t => {
  const f = fixture(t);
  const config = JSON.stringify({ settings: { exclude: ["Private drafts/**"] } });
  f.put("mdbase.yaml", config);
  f.baseline("Visible.md");
  assert.equal(await f.pass(), true);
  const writes = observeWrites(f);

  const hidden = "Private drafts/Résumé (draft).md";
  fs.mkdirSync(path.join(f.root, "Private drafts"));
  fs.renameSync(path.join(f.root, "Visible.md"), path.join(f.root, hidden));
  await f.native.renameLocal(new TFile(hidden), "Visible.md");
  assert.equal(await f.pass(), true);
  assert.equal(f.read(hidden), "base");
  assert.deepEqual(writes.map(([method]) => method), ["remove"]);
  assert.equal(f.remote.size, 0);
  assert.equal(f.native.data.paths[hidden], undefined);

  const edited = seededBytes(0x251d, 32).toString("hex");
  f.put(hidden, edited);
  const visible = "Ready [final].md";
  fs.renameSync(path.join(f.root, hidden), path.join(f.root, visible));
  await f.native.renameLocal(new TFile(visible), hidden);
  assert.equal(await f.pass(), true);
  assert.deepEqual(writes.slice(1), [["create", visible, edited, "external"]]);
  assert.deepEqual([...f.remote.keys()], [visible]);
  assert.equal(f.remote.get(visible).document, edited);
  assert.equal(f.native.data.paths[visible]?.hash, digest(edited));
  assert.deepEqual(f.native.view().failures, []);
  assert.deepEqual(f.native.view().conflicts, []);
});

function attachmentRemote(f, maxSize) {
  const files = new Map();
  const uploads = [], downloads = [], chunks = [];
  const streams = new Map();
  const put = (p, buffer) => {
    const bytes = Uint8Array.from(buffer);
    const metadata = { id: p, path: p, digest: digest(bytes), size: bytes.length, confirmed: true };
    files.set(p, { bytes, metadata });
    return metadata;
  };
  const call = f.native.call;
  f.native.call = async (method, ...args) => {
    const [key, bytes] = args;
    switch (method) {
      case "inclusion": return { include: ["image", "other"], maxSize };
      case "filesAll": return [...files.values()].map(file => file.metadata);
      case "upload":
        uploads.push(key);
        return put(key, bytes);
      case "uploadForget": return true;
      case "downloadOpen":
        downloads.push(key);
        streams.set(key, new DownloadPull((async function* () {
          const payload = files.get(key).bytes;
          if (payload.length) yield payload;
        })()));
        return key;
      case "downloadNext": {
        const reply = await streams.get(key).next();
        if (reply.bytes) chunks.push(reply.bytes.length);
        return reply;
      }
      case "downloadClose":
        await streams.get(key).close();
        streams.delete(key);
        return true;
      default: return call(method, ...args);
    }
  };
  return { put, files, uploads, downloads, chunks, streams };
}

test("empty and exact-limit attachments upload and download byte-for-byte while limit+1 stays on its source", async t => {
  const f = fixture(t);
  const limit = BRIDGE_CHUNK_BYTES + 1;
  const remote = attachmentRemote(f, limit);
  const accepted = new Map([
    ["assets/Empty.dat", Buffer.alloc(0)],
    ["assets/Café [large].BIN", seededBytes(0x8badf00d, limit)],
  ]);
  const oversize = seededBytes(0x12345678, limit + 1);
  for (const [p, bytes] of accepted) f.put(p, bytes);
  f.put("assets/local-only.bin", oversize);
  remote.put("assets/remote-only.bin", oversize);

  assert.equal(await f.pass(), true);
  assert.deepEqual(remote.uploads.sort(), [...accepted.keys()].sort());
  assert.deepEqual(remote.downloads, []);
  for (const [p, bytes] of accepted) {
    assert.equal(digest(remote.files.get(p).bytes), digest(bytes));
    assert.equal(f.native.data.paths[p]?.kind, "file");
  }
  assert.deepEqual(Object.keys(f.native.data.uploads), []);

  const reader = fixture(t);
  const replica = attachmentRemote(reader, limit);
  for (const [p, { bytes }] of remote.files) replica.put(p, bytes);
  assert.equal(await reader.pass(), true);
  assert.deepEqual(replica.downloads.sort(), [...accepted.keys()].sort());
  assert.deepEqual(replica.chunks, [BRIDGE_CHUNK_BYTES, 1]);
  assert.equal(replica.streams.size, 0);
  assert.deepEqual(fs.readdirSync(path.join(reader.root, ".mdbase/incoming")), []);
  for (const [p, bytes] of accepted) {
    assert.deepEqual(fs.readFileSync(path.join(reader.root, p)), bytes);
    assert.equal(reader.native.data.paths[p]?.hash, digest(bytes));
  }
  assert.equal(fs.existsSync(path.join(reader.root, "assets/remote-only.bin")), false);
  assert.equal(reader.native.data.paths["assets/remote-only.bin"], undefined);
  assert.deepEqual(fs.readFileSync(path.join(f.root, "assets/local-only.bin")), oversize);
  assert.deepEqual(f.native.view().failures, []);
  assert.deepEqual(reader.native.view().failures, []);
});

test("binary conflict skips existing local and remote copy names and preserves all four byte sequences", async t => {
  const f = fixture(t);
  const remote = attachmentRemote(f, 1024);
  const p = "assets/Résumé [1].BIN";
  const name = (suffix = "") => `assets/Résumé [1] (conflict 2026-11-30 0907 test-v${suffix}).BIN`;
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 10, 30, 9, 7) });
  f.put(p, seededBytes(0x1000, 64));
  assert.equal(await f.pass(), true);

  const localEdit = seededBytes(0x1001, 64), remoteEdit = seededBytes(0x1002, 64);
  const localOccupant = seededBytes(0x1003, 65), remoteOccupant = seededBytes(0x1004, 66);
  f.put(p, localEdit);
  remote.put(p, remoteEdit);
  f.put(name(), localOccupant);
  remote.put(name(" 2"), remoteOccupant);

  assert.equal(await f.pass(), true);
  const expected = new Map([[p, remoteEdit], [name(), localOccupant], [name(" 2"), remoteOccupant], [name(" 3"), localEdit]]);
  assert.deepEqual([...remote.files.keys()].sort(), [...expected.keys()].sort());
  for (const [candidate, bytes] of expected) {
    assert.deepEqual(fs.readFileSync(path.join(f.root, candidate)), bytes);
    assert.equal(digest(remote.files.get(candidate).bytes), digest(bytes));
  }
  const counts = [remote.uploads.length, remote.downloads.length];
  assert.equal(await f.pass(), true);
  assert.deepEqual([remote.uploads.length, remote.downloads.length], counts);
  assert.deepEqual(f.native.view().failures, []);
});
