// The SDK host page. Runs in a loopback iframe inside Obsidian so the SDK sees a
// native app origin (http://127.0.0.1:<vault port>). Owns the WASM replica; the plugin
// drives it over postMessage and does all vault IO.
import { createMdbase, uuidv7, type MdbaseClient, type MutationSource, type Write, type WriteOptions, type RecordView, type FileView } from "@mdbase-dev/sdk";
import { PageRooms } from "./pageRooms";
import { engineManifest } from "./declaration";
import { errorInfo, isObject, type CallMessage } from "./protocol";
import { encode, hash } from "./encoding";
import { DownloadPull } from "./downloadPull";
import { RetryUploads } from "./upload";
// Sync carries files, and spec 04 never rejects those for validity: an invalid
// note syncs and its issues are reported on read. `validation` needs an SDK and
// replica with the submit validation param; older ones ignore it and refuse
// invalid notes as invalid_record.
const SYNC_WRITE: WriteOptions = { validation: "warn" };
// Mirroring observed on-disk vault files uses `source: "external"` so collection
// lifecycle (on_create / on_update) never rewrites existing vault notes.
const EXTERNAL_SYNC_WRITE: WriteOptions = { ...SYNC_WRITE, source: "external" };
const embedded = (window as typeof window & { mdbaseHost?: { namespace: string; collection?: string; origin?: string; capability?: string; workerUrl: string } }).mdbaseHost;
declare const __MDBASE_ENVIRONMENT__: "lab" | "staging" | "production";
const origin = embedded?.origin ?? location.origin;
const manifest = engineManifest(origin, !!embedded, __MDBASE_ENVIRONMENT__);
const namespace = embedded?.namespace ?? new URL(location.href).searchParams.get("vault");
if (!namespace) throw new Error("Missing stable vault storage namespace");
const worker = embedded ? (url: string) => {
  if (url !== new URL("./sdk/application/worker.js", window.document.baseURI).href) throw new Error("Unexpected sync Worker URL");
  return new Worker(embedded.workerUrl, { type: "module" });
} : undefined;

let bridge: MessagePort | null = null;
const queued: unknown[] = [];
if (parent === window) throw new Error("Native SDK must run inside its owning vault");
const post = (msg: unknown, transfer: Transferable[] = []) => {
  if (bridge) bridge.postMessage(msg, transfer); else queued.push(msg);
};
const log = (...parts: unknown[]) => post({ type: "log", text: parts.map(String).join(" ") });

const mdbase = createMdbase(
  { id: manifest.id, name: manifest.name, environment: __MDBASE_ENVIRONMENT__, origin, manifest, storage: { applicationNamespace: namespace } },
  { followVisibility: false, ...(embedded ? { worker, urlSelection: false } : {}), signIn: { open: (url: string) => post({ type: "open-url", url }) } },
);
// The iframe is deliberately hidden; Obsidian, not iframe visibility, owns IO.
mdbase.setForeground(true);
const confirmed = async <Written extends Pick<Write, "confirmed">>(w: Written) => {
  const receipt = await w.confirmed;
  // Confirmation means the log accepted an outcome, not necessarily our edit.
  // In particular two path-only moves can confirm with a recorded path conflict
  // (their document revision is identical). Preserve the losing intent before
  // explicitly dismissing that runtime conflict, just like a rejected CAS.
  if (receipt?.status === "conflicted" || receipt?.conflicts?.length) {
    throw Object.assign(new Error("Confirmed write contains unresolved conflicts"), { code: "conflict", reason: "recorded_conflict", mutationId: receipt.mutation });
  }
  return w;
};

// The record a confirmed write produced. An applied receipt carries its
// revision and path without the document text: skip the read-back only when
// both match what was submitted. When lifecycle or path policy rewrote the
// record, read the authoritative post-write document so the vault matches.
const written = async (w: Pick<Write, "confirmed">, id: string, submitted?: { path: string; revision: string }) => {
  const receipt = await w.confirmed;
  const r = receipt?.state === "confirmed" && receipt.status === "applied" ? receipt.records?.find((x) => x.id === id) : undefined;
  if (r && typeof r.revision === "string" && typeof r.path === "string"
    && (!submitted || (r.revision === submitted.revision && r.path === submitted.path))) {
    return { id: r.id, path: r.path, revision: r.revision, via: "receipt" };
  }
  return plain(await records().get(id, { include: { document: true } }));
};

// Room ports belong to exactly one ready, online application connection.
function roomConnection() {
  const { phase, sync } = mdbase.getSnapshot();
  if (phase.kind !== "ready" || sync?.connection !== "online" || !phase.connection.isCurrent()) return;
  const client = phase.connection.records;
  if (client.link !== "open" || !client.hello.features.includes("room-v1") || client.hello.grant.role === "viewer" ||
      !client.hello.grant.capabilities.includes("records.edit") || client.status.incidents.some(i => i.kind === "read_only")) return;
  return phase.connection;
}
const rooms = new PageRooms(roomConnection, (token, peers) => post({ type: "room-peers", token, peers }), () => post({ type: "room-ready" }));

export function phaseSummary() {
  const s = mdbase.getSnapshot();
  const p = s.phase;
  const problem = "problem" in p ? p.problem : null;
  return {
    kind: p.kind,
    roomGeneration: roomConnection()?.generation,
    collectionId: "collectionId" in p ? p.collectionId : null,
    sync: s.sync ? { state: s.sync.state, connection: s.sync.connection, pending: s.sync.pending, health: s.sync.health, live: s.sync.live, holds: s.sync.holds, conflicts: s.sync.conflicts,
      // The SDK reads a first download as catching up; the replica says which it is.
      installing: "connection" in p && p.connection.records.status?.installing !== undefined } : null,
    // `action` is the SDK's suggested next step ("approve" to request access again).
    problem: problem ? { code: problem.code, reason: errorInfo(problem).reason, key: problem.key ?? null, title: problem.title, message: problem.message, action: problem.action ?? null } : null,
    // A Private collection without its key on this device: how the account
    // unlocks it, and whether an attempt is running. Never the secret.
    unlock: p.kind === "needs_unlock" ? { mode: p.mode, unlocking: !!p.unlocking, name: p.displayName ?? null } : null,
    // The Connect page listing the apps that can reach the selected collection (SDK-4).
    manageAccess: s.links?.manageAccess ?? null,
    collections: (s.collections ?? []).map((c) => ({ id: c.collectionId, name: c.displayName ?? ("name" in c && typeof c.name === "string" ? c.name : c.collectionId), availability: (isObject(c.availability) && "kind" in c.availability ? c.availability.kind : undefined) ?? c.availability ?? null, private: c.mode === "private" })),
  };
}
let last = "";
mdbase.subscribe(() => {
  const summary = phaseSummary();
  rooms.retire(summary.roomGeneration);
  const key = JSON.stringify(summary);
  if (key !== last) { last = key; post({ type: "phase", phase: summary }); }
});

function records(): MdbaseClient {
  const p = mdbase.getSnapshot().phase;
  if (p.kind !== "ready") throw Object.assign(new Error(`not ready (${p.kind})`), { code: "not_ready" });
  return p.connection.records;
}
const files = () => {
  const phase = mdbase.getSnapshot().phase;
  if (phase.kind !== "ready") throw Object.assign(new Error(`not ready (${phase.kind})`), { code: "not_ready" });
  return phase.connection.files;
};
const fplain = (f: FileView) => ({ id: f.id, path: f.path, size: f.size, digest: f.digest, state: f.state, media: f.media, confirmed: f.confirmedSeq > 0 && f.state !== "pending_upload" && !f.hold });
const plain = (r: RecordView) => ({ id: r.id, path: r.path, revision: r.revision, document: r.document, state: ("kind" in r.state ? r.state.kind : undefined) ?? r.state, ...(r.state.hold || r.state.unresolved ? { choice: true } : {}), confirmed: r.state?.state === "confirmed" && !r.state?.hold && !r.state?.unresolved });

// A resource has no UUID; its path is its identity.
const rplain = (r: Awaited<ReturnType<MdbaseClient["resources"]["get"]>>) => ({ id: r.path, path: r.path, revision: r.revision, document: r.text, confirmed: r.state === "confirmed" });

const downloads = new Map<string, DownloadPull>();
const uploads = new RetryUploads<ReturnType<typeof fplain>>();
let watch: (() => void) | null = null;

// Every record with its exact source. Emits progress per page so large vaults
// do not trip the parent's RPC inactivity timeout while pages are streaming.
async function readAllRecords(onProgress?: () => void) {
  // Native QUERY budgets hydrated source bytes as well as row count. Even a
  // bounded page of 64 mixed-size notes can exceed 1 MiB. First shrink only the
  // oversized page from the same cursor; if the runtime refuses a smaller limit
  // on an existing cursor, fall back to restarting with the smaller limit.
  for (let limit = 64; ; limit = Math.max(1, Math.floor(limit / 2))) {
    const out: ReturnType<typeof plain>[] = [];
    let cursor: string | undefined, restarted = false, pageLimit = limit;
    try {
      for (;;) {
        let page;
        try {
          page = await records().query(cursor !== undefined ? { limit: pageLimit, cursor } : { limit: pageLimit }, { include: { document: true } });
        } catch (e) {
          const info = errorInfo(e);
          if (info.code === "too_large" && info.reason === "query_budget_exceeded" && pageLimit > 1) {
            pageLimit = Math.max(1, Math.floor(pageLimit / 2));
            onProgress?.();
            continue;
          }
          if (!restarted && info.code === "invalid_request" && ["cursor_stale", "cursor_expired"].includes(info.reason ?? "")) {
            restarted = true;
            out.length = 0;
            cursor = undefined;
            pageLimit = limit;
            onProgress?.();
            continue;
          }
          throw e;
        }
        if (page.hasMore && !page.cursor) throw Object.assign(new Error("Incomplete record listing"), { code: "unavailable" });
        for (const r of page.records) out.push(plain(r));
        onProgress?.();
        if (!page.cursor) return out;
        cursor = page.cursor;
        pageLimit = limit;
      }
    } catch (e) {
      const info = errorInfo(e);
      const retrySmaller = cursor !== undefined && pageLimit < limit && info.code === "invalid_request";
      if (limit === 1 || !retrySmaller) throw e;
    }
  }
}

async function readAllResources(onProgress?: () => void) {
  const out: ReturnType<typeof rplain>[] = []; let cursor: string | undefined;
  do {
    const page = await records().resources.list({ text: true, limit: 128, ...(cursor ? { cursor } : {}) });
    for (const r of page.resources) {
      // A listing may omit a large text; read that one resource on its own.
      const full = typeof r.text === "string" ? r : await records().resources.get(r.path);
      if (typeof full.text !== "string") throw Object.assign(new Error("Resource text unavailable"), { code: "unavailable" });
      out.push(rplain(full));
    }
    onProgress?.();
    cursor = page.complete ? undefined : page.cursor;
    if (!page.complete && !cursor) throw Object.assign(new Error("Incomplete resource listing"), { code: "unavailable" });
  } while (cursor);
  return out;
}

async function readAllFiles(onProgress?: () => void) {
  const out: ReturnType<typeof fplain>[] = [];
  for await (const f of files().list({})) {
    out.push(fplain(f));
    if (out.length % 64 === 0) onProgress?.();
  }
  return out;
}

async function readAt(paths: string[], onProgress?: () => void) {
  const out: (Awaited<ReturnType<typeof read>> & {})[] = []; let next = 0, done = 0;
  const read = async (path: string) => {
    try { return { ...plain(await records().get({ path }, { include: { document: true } })), kind: "record" as const }; }
    catch (e) { if (errorInfo(e).code !== "not_found") throw e; }
    try { return { ...fplain(await files().get({ path })), kind: "file" as const }; }
    catch (e) { if (errorInfo(e).code !== "not_found") throw e; }
    return null;
  };
  await Promise.all(Array.from({ length: Math.min(8, paths.length) }, async () => {
    while (next < paths.length) {
      const row = await read(paths[next++]);
      if (row) out.push(row);
      if (++done % 16 === 0) onProgress?.();
    }
  }));
  return out;
}

export const methods = {
  start: async () => { if (embedded?.collection) await mdbase.select(embedded.collection); await mdbase.start(); return phaseSummary(); },
  signIn: async () => { await mdbase.signIn(); return phaseSummary(); },
  // No discard flag: the SDK must refuse sign-out with unconfirmed writes.
  // signOutResult says whether mdbase and this device's storage were both cleared.
  signOut: async () => { await mdbase.signOut(); return { ...phaseSummary(), signOutResult: mdbase.getSnapshot().signOutResult ?? null }; },
  // Close the open collection and list the account's collections again.
  chooseAnother: async () => { await mdbase.chooseAnother(); return phaseSummary(); },
  addCollection: async () => { await mdbase.addCollection(); return phaseSummary(); },
  configure: async () => { await mdbase.configure(); return phaseSummary(); },
  approve: async (id?: string | null) => { await mdbase.approve(id ?? null); return phaseSummary(); },
  select: async (id: string) => { await mdbase.select(id); return phaseSummary(); },
  // The secret is used for this one call. A wrong one resolves, still locked,
  // with the problem on the phase; nothing here keeps or logs it.
  unlock: async (id: string, secret: { password: string } | { recoveryKey: string }) => { await mdbase.unlock(id, secret); return phaseSummary(); },
  // Replica reads can finish offline. Check Connect from the same network context as the SDK.
  checkReachability: async () => {
    const { links, phase } = mdbase.getSnapshot();
    if (!links || phase.kind !== "ready") return false;
    const response = await window.fetch(new URL("/health", links.account), {
      cache: "no-store", credentials: "omit", redirect: "error", signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return false;
    const health: unknown = await response.json();
    return isObject(health) && health.ok === true && health.service === "mdbase-connect";
  },
  // Every record with its exact source.
  roomRead: rooms.read,
  roomOpen: rooms.open,
  roomPresence: rooms.presence,
  all: () => readAllRecords(),
  get: async (id: string) => plain(await records().get(id, { include: { document: true } })),
  // Bounded ordinary reads for an event's affected paths. Only not_found means
  // absent: permission, budget and transient errors must never look like deletes.
  at: (paths: string[]) => readAt(paths),
  watch: async (cursor?: string) => {
    watch?.();
    const client = records();
    const feed = client.watchChanges(batch => post({ type: "changes", batch: {
      cursor: batch.cursor, reset: batch.reset, changes: batch.changes.map(({ id, path }) => ({ id, path })),
    } }), { cursor });
    // Confirmation can change only a record's state, with no change-feed
    // entry. A retired checkpoint still needs a read even if its room closed.
    const ledger = client.ledger;
    let previous = ledger.getSnapshot().pending;
    const off = ledger.subscribe(() => {
      const pending = ledger.getSnapshot().pending;
      const current = new Set(pending.map(w => w.mutationId));
      const ids = new Set(previous.filter(w => !current.has(w.mutationId)).flatMap(w => w.records));
      previous = pending;
      if (ids.size) post({ type: "changes", batch: { changes: [...ids].map(id => ({ id })) } });
    });
    watch = () => { off(); feed(); };
    // The ACK follows initial reset/replay; keep startup's barrier until then.
    await feed.ready;
    return true;
  },
  create: async (path: string, document: string, source: MutationSource = "api") => {
    if (source === "external") {
      const id = uuidv7();
      const w = await confirmed(await records().submit([{ kind: "document", id, new: { path, doc: document } }], EXTERNAL_SYNC_WRITE));
      return written(w, id, { path, revision: hash(encode(document)) });
    }
    const w = await confirmed(await records().create({ path, document }, SYNC_WRITE));
    return written(w, w.recordId, { path, revision: hash(encode(document)) });
  },
  replace: async (id: string, base: { path: string; doc: string }, next: { path: string; doc: string }, revision: string) => {
    const w = await confirmed(await records().submit([{ kind: "document", id, base, new: next, ifRevision: revision }], EXTERNAL_SYNC_WRITE));
    return written(w, id, { path: next.path, revision: hash(encode(next.doc)) });
  },
  // The collection's file policy (which attachments sync, for every device).
  inclusion: async () => {
    const i = (await records().describe()).inclusion;
    return i ? { include: [...(i.include ?? [])], exclude: i.exclude ? [...i.exclude] : undefined, maxSize: typeof i.maxSize === "bigint" ? Number(i.maxSize) : i.maxSize ?? undefined } : null;
  },
  // ---- definitions: mdbase.yaml, type and contract files (resources, §4.1) ----
  // They are not records, so the record change stream never reports them; the
  // plugin lists them on every pass. Revision is the CAS token for put/delete.
  resourcesAll: () => readAllResources(),
  resourcePut: async (path: string, doc: string, baseRevision?: string) => {
    await confirmed(await records().resources.put(path, doc, baseRevision ? { baseRevision } : { mustNotExist: true }));
    const got = await records().resources.get(path);
    // An empty document must never stand in for text a single read omits.
    if (typeof got.text !== "string") return { ...rplain(got), document: doc };
    return rplain(got);
  },
  resourceDelete: async (path: string, baseRevision: string) => {
    await confirmed(await records().resources.delete(path, { baseRevision })); return true;
  },
  // ---- files (attachments and anything not a record) ----
  filesAll: () => readAllFiles(),
  fileGet: async (id: string) => fplain(await files().get(id)),
  downloadOpen: async (id: string) => {
    const token = crypto.randomUUID();
    downloads.set(token, new DownloadPull(files().downloadStream(id)));
    return token;
  },
  downloadNext: async (token: string) => {
    const stream = downloads.get(token);
    if (!stream) throw new Error("Unknown download");
    return stream.next();
  },
  downloadClose: async (token: string) => {
    const stream = downloads.get(token); downloads.delete(token);
    await stream?.close(); return true;
  },
  upload: async (path: string, bytes: Uint8Array, fileId?: string, ifRevision?: string, identity?: { transferId: string; mutationId: string }) => uploads.run(identity, async () => {
    const w = await confirmed(await files().upload(path, bytes, { ...identity, ...(fileId ? { fileId } : {}), ...(ifRevision ? { ifRevision } : {}), onProgress: (p) => post({ type: "transfer", direction: "upload", done: p.done, total: p.total }) }));
    return fplain(await files().get(w.fileId));
  }),
  uploadForget: async (id: string) => { uploads.forget(id); return true; },
  // Obsidian rewrites links itself and those edits sync as record edits, so the replica must not too.
  fileMove: async (id: string, to: string, revision: string) => {
    await confirmed(await files().move(await files().get(id), to, { updateRefs: false, ifRevision: revision }));
    return fplain(await files().get(id));
  },
  fileDelete: async (id: string, revision: string) => { await confirmed(await files().delete(await files().get(id), { ifRevision: revision })); return true; },
  remove: async (id: string, revision: string) => { await confirmed(await records().delete(await records().get(id), { ifRevision: revision })); return true; },
  // Deliberately return identifiers only: ledger problems/receipts may contain
  // submitted documents. A legacy rejection without a recovery journal is NOT
  // evidence of which bytes were preserved.
  rejectedWrites: async () => {
    const client = records();
    const entries = new Map<string, { mutationId: string; records: string[]; code: string }>();
    for (const e of client.ledger.getSnapshot().rejected) entries.set(e.mutationId, { mutationId: e.mutationId, records: [...e.records], code: e.problem?.code ?? "unknown" });
    for (const e of await client.listConflicts()) {
      const entry = entries.get(e.mutation) ?? { mutationId: e.mutation, records: [] as string[], code: `recorded_${e.conflict.kind}` };
      if (!entry.records.includes(e.conflict.id)) entry.records.push(e.conflict.id);
      entries.set(e.mutation, entry);
    }
    return [...entries.values()];
  },
  acknowledge: async (mutationId: string) => {
    const client = records(), ledger = client.ledger;
    if (!ledger.getSnapshot().restored) throw new Error("Write ledger not restored");
    // The plugin calls this only with exact preservation proof (or an explicit
    // user-reviewed discard). Never clear other mutations or unproven conflicts.
    for (const entry of await client.listConflicts()) if (entry.mutation === mutationId) await confirmed(await client.dismissConflict(entry));
    await ledger.acknowledge(mutationId);
    return !ledger.getSnapshot().rejected.some((e) => errorInfo(e).mutationId === mutationId) && !(await client.listConflicts()).some((e) => e.mutation === mutationId);
  },
  unwatch: async () => { watch?.(); watch = null; return true; },
  drain: async () => {
    const until = Date.now() + 120_000;
    while (true) {
      const status = await records().getStatus();
      const writes = mdbase.getSnapshot().sync?.writes;
      if (writes?.rejected?.length || status.holds > 0 || status.unresolved > 0) {
        log(`drain blocked: rejected=${writes?.rejected?.length ?? 0} holds=${status.holds} unresolved=${status.unresolved} pending=${status.pending}`);
        throw new Error("Unresolved writes/holds; ownership retained");
      }
      if (writes?.restored !== false && status.pending === 0 && (writes?.pending?.length ?? 0) === 0) return true;
      if (Date.now() >= until) throw new Error("Drain timed out; ownership retained");
      await new Promise(resolve => window.setTimeout(resolve, 200));
    }
  },
  stop: async () => { watch?.(); watch = null; await mdbase.close(); return true; },
  debug: async () => {
    const s = mdbase.getSnapshot();
    const safe = (v: unknown): unknown => JSON.parse(JSON.stringify(v ?? null, (_k, x: unknown) => typeof x === "bigint" ? Number(x) : typeof x === "function" ? undefined : x));
    // Conflict values can contain documents/blob references. Diagnostics expose
    // identifiers only, even when the visible file namespace has been cleaned.
    const conflicts = s.phase.kind === "ready" ? (await records().listConflicts()).map((e) => ({ seq: e.seq, mutationId: e.mutation, id: e.conflict.id, kind: e.conflict.kind })) : [];
    return safe({ phase: { kind: s.phase.kind, slow: "slow" in s.phase ? s.phase.slow : undefined, progress: "progress" in s.phase ? s.phase.progress : undefined, problem: "problem" in s.phase ? s.phase.problem : undefined }, status: s.status, problem: s.problem, problemDetail: s.problemDetail, readiness: s.readiness, openingProgress: s.openingProgress, sync: s.sync, conflicts });
  },
  status: async (): Promise<Awaited<ReturnType<MdbaseClient["getStatus"]>> & { rejected: number; ledgerPending: number; restored: boolean }> => { const s = await records().getStatus(); const w = records().ledger.getSnapshot(); return JSON.parse(JSON.stringify({ ...s, rejected: w.rejected.length, ledgerPending: w.pending.length, restored: w.restored }, (_k, v: unknown) => typeof v === "bigint" ? Number(v) : v)) as Awaited<ReturnType<MdbaseClient["getStatus"]>> & { rejected: number; ledgerPending: number; restored: boolean }; },
};


async function receive(e: MessageEvent<CallMessage>) {
  if (!e.data || e.data.type !== "call") return;
  const { id, method, args } = e.data;
  try {
    const fn = methods[method];
    if (!fn) throw new Error(`unknown method ${method}`);
    const progress = () => post({ type: "progress", id });
    const value: unknown = method === "all" ? await readAllRecords(progress)
      : method === "filesAll" ? await readAllFiles(progress)
      : method === "resourcesAll" ? await readAllResources(progress)
      : method === "at" ? await readAt((args?.[0] as string[]) ?? [], progress)
      : await Reflect.apply(fn, undefined, args ?? []);
    post({ type: "result", id, ok: true, value }, method === "roomOpen" && isObject(value) && value.port instanceof MessagePort ? [value.port] : method === "downloadNext" && isObject(value) && value.bytes instanceof Uint8Array ? [value.bytes.buffer] : []);
  } catch (err: unknown) {
    // Validation issues say why a write was refused ("missing required field
    // title"). They go to the plugin's Sync tab, never to the log.
    const issues = errorInfo(err).issues?.slice(0, 5).map((i: unknown) => ({ code: String(errorInfo(i).code ?? ""), severity: String(errorInfo(i).severity ?? ""), message: String(errorInfo(i).message ?? ""), ...(typeof errorInfo(i).location === "string" && errorInfo(i).location ? { location: errorInfo(i).location } : {}) })) ?? null;
    post({ type: "result", id, ok: false, error: { code: errorInfo(err).code ?? null, reason: errorInfo(err).reason ?? null, mutationId: errorInfo(err).mutationId ?? null, issues, message: String(errorInfo(err).message ?? err) } });
  }
}
window.addEventListener("message", (e: MessageEvent<{ type?: string }>) => {
  if (e.source !== parent || e.data?.type !== "connect" || bridge || !e.ports[0]) return;
  bridge = e.ports[0]; bridge.onmessage = receive;
  for (const msg of queued.splice(0)) bridge.postMessage(msg);
});
// Error messages can include submitted documents or URLs; log only identifiers.
window.addEventListener("error", () => log("page error (details intentionally omitted)"));
window.addEventListener("unhandledrejection", (e) => log("page rejection:", errorInfo(e.reason).code ?? "unknown", errorInfo(e.reason).reason ?? ""));
parent.postMessage({ type: "hello", origin, ...(embedded?.capability ? { capability: embedded.capability } : {}), opfs: !!navigator.storage?.getDirectory, isSecureContext }, "*");
