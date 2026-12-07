import { build } from "esbuild";
import { linguiMacros } from "../../scripts/lingui-macros.mjs";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

globalThis.window = { require: createRequire(import.meta.url), setTimeout, setInterval, clearTimeout, clearInterval };
const result = await build({
  stdin: { contents: `export {default as NativeSync} from './src/sync/native/plugin.ts';
    export * from './src/sync/native/download.ts'; export * from './src/sync/native/downloadPull.ts';
    export * from './src/sync/native/upload.ts'; export * from './src/sync/ownership.ts';
    export { classifyMarker, MARKER_STALE_MS } from './src/sync/native/marker.ts';
    export { EditorView } from '@codemirror/view'; export { PageRooms } from './src/sync/native/pageRooms.ts';
    export { SyncController } from './src/sync/controller.ts';
    export {Notice, TFile, FileSystemAdapter} from 'obsidian';`, resolveDir: process.cwd() },
  bundle: true, platform: "node", format: "esm", write: false,
  plugins: [linguiMacros({ production: false }), { name: "mocks", setup(b) {
    b.onResolve({ filter: /^yjs$/ }, () => ({ path: import.meta.resolve("yjs"), external: true }));
    b.onResolve({ filter: /^obsidian$|^embedded:assets$/ }, args => ({ path: args.path, namespace: "mock" }));
    b.onLoad({ filter: /.*/, namespace: "mock" }, args => ({ contents: args.path === "obsidian" ? `
      export const Platform = {isMobile: false}; export const requireApiVersion = () => true; export class Component {}
      export class Notice {
        messageEl = {
          createDiv: ({ text }) => { this.original = text; },
          createEl: (_tag, { text }) => (this.action = { text }),
        };
        static messages = [];
        constructor(message) { Notice.messages.push(message); Notice.latest = this; }
      } export class SuggestModal {} export class App {}
      export function parseYaml(text) { return JSON.parse(text); } // fixtures write JSON, which is YAML
      export class TAbstractFile {} export class TFile extends TAbstractFile { constructor(path) { super(); this.path = path; } }
      export class FileSystemAdapter { constructor(root) { this.root=root; } getBasePath() { return this.root; } }
    ` : 'export default {};', loader: "js" }));
  } }],
});
const { PageRooms, EditorView, NativeSync, Notice, TFile, FileSystemAdapter, stageDownload, DownloadPull, BRIDGE_CHUNK_BYTES, RetryUploads, retryUpload, folderHost, SyncController, classifyMarker, MARKER_STALE_MS } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].contents).toString("base64")}`);
export const digest = bytes => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
export function fixture(t) {
  const root = fs.mkdtempSync(path.resolve("test/native/.fixture-"));
  fs.mkdirSync(path.join(root, ".plugin"));
  const files = () => {
    const out = [];
    const walk = dir => { for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const p = path.posix.join(dir, entry.name); if (p.startsWith(".")) continue;
      if (entry.isDirectory()) walk(p); else out.push(new TFile(p));
    } }; walk(""); return out;
  };
  const app = { workspace: { getLeavesOfType: () => [] }, vault: {
    configDir: ".plugin", adapter: new FileSystemAdapter(root), getFiles: files,
    getAbstractFileByPath: p => fs.existsSync(path.join(root, p)) ? new TFile(p) : null,
    createFolder: async p => fs.mkdirSync(path.join(root, p), { recursive: true }),
    rename: async (f, to) => fs.renameSync(path.join(root, f.path), path.join(root, to)),
  } };
  const native = new NativeSync(app, { dir: ".plugin" }, () => {});
  native.root = root; native.pluginDir = path.join(root, ".plugin");
  native.data = { version: 1, vaultId: "test-vault", paths: {} }; native.mirroring = true;
  native.checkOwnership = () => {}; native.log = () => {};
  const remote = new Map(), resources = new Map(); let count = 0, resourceRevision = 0;
  const putResource = (p, doc) => resources.set(p, { id: p, path: p, document: doc, revision: `res-${++resourceRevision}`, confirmed: true });
  const putRemote = (p, doc, revision = "r1", id = "original") => remote.set(p, { id, path: p, document: doc, revision, confirmed: true });
  const put = (p, doc) => { fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), doc); };
  native.call = async (method, ...args) => {
    if (method === "all") return [...remote.values()];
    if (method === "filesAll" || method === "rejectedWrites") return [];
    if (method === "create") { putRemote(args[0], args[1], "created", `new-${++count}`); return remote.get(args[0]); }
    if (method === "replace") {
      const [id, _base, next] = args; for (const [p, r] of remote) if (r.id === id) remote.delete(p);
      putRemote(next.path, next.doc, "replaced", id); return remote.get(next.path);
    }
    if (method === "remove") { for (const [p, r] of remote) if (r.id === args[0]) remote.delete(p); return true; }
    if (method === "resourcesAll") return [...resources.values()];
    if (method === "resourcePut") {
      const [p, doc, base] = args, current = resources.get(p);
      if (base ? current?.revision !== base : current) throw Object.assign(new Error("CAS"), { code: "conflict", reason: "revision" });
      putResource(p, doc); return resources.get(p);
    }
    if (method === "resourceDelete") {
      if (resources.get(args[0])?.revision !== args[1]) throw Object.assign(new Error("CAS"), { code: "conflict", reason: "revision" });
      resources.delete(args[0]); return true;
    }
    throw new Error(`Unexpected RPC ${method}`);
  };
  const baseline = (p = "note.md") => {
    put(p, "base"); putRemote(p, "base");
    native.data.paths[p] = { id: "original", kind: "record", revision: "r1", hash: digest("base"), disk: native.diskIdentity(p) }; void native.persist();
  };
  // A pass that defers a remote move queues its own follow-up pass. In the
  // plugin every pass runs on the job queue, so they never overlap; a test that
  // calls reconcileAll() directly can race that follow-up. Use pass() then.
  const pass = (...args) => new Promise((resolve, reject) => { void native.enqueue(() => native.reconcileAll(...args).then(resolve, reject)); });
  t.after(async () => {
    for (const timer of ["settleTimer", "persistTimer", "commitTimer", "reconcileRetryTimer", "editorRetryTimer"]) if (native[timer]) clearTimeout(native[timer]);
    await new Promise(resolve => setTimeout(resolve, 0)); await native.jobs; // let a queued follow-up finish first
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, native, remote, resources, put, putRemote, putResource, baseline, pass, read: p => fs.readFileSync(path.join(root, p), "utf8") };
}
export { PageRooms, EditorView, NativeSync, Notice, TFile, FileSystemAdapter, stageDownload, DownloadPull, BRIDGE_CHUNK_BYTES, RetryUploads, retryUpload, folderHost, SyncController, classifyMarker, MARKER_STALE_MS };
