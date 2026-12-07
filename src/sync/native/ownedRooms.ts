/** The native mirror owns both ways a body can reach the record. Its existing
 * job queue orders admission against file transfers. Only proven whole-file
 * agreements go in its durable journal. */
import { Text } from "@codemirror/state";
import { joinRoom, type RoomHandle } from "@mdbase-dev/sdk/room";
import type { Peer } from "@mdbase-dev/sdk/thin-client";
import { EditorFence, hashText, type MarkdownViewLike } from "../editorFence";
import { bodyFrom, NoteRooms, type NoteRoomSource, type RoomRecord } from "../noteRooms";
import { decode, encode } from "./encoding";
import type NativeSync from "./plugin";
import type { LocalFile, Remote } from "./plugin";
import { reconcileDecision } from "./reconcile";
import { isConflict } from "./transfers";

function parts(source: string) {
  const from = bodyFrom(Text.of(source.split("\n")));
  return { header: source.slice(0, from), body: source.slice(from) };
}
interface BoundFile {
  id: string; room: RoomHandle; file: NonNullable<MarkdownViewLike["file"]>;
  lineBreak: string; base: string; header: string; revision: string;
  exit?: { shown: string; saved: boolean; pending: boolean };
}
export class OwnedRooms {
  readonly fence: EditorFence;
  readonly notes: NoteRooms;
  readonly peers = new Map<string, (peers: Peer[]) => void>();
  private files = new Map<string, BoundFile>();
  private refreshTimer?: number;
  private stopped = false;

  constructor(private sync: NativeSync, readonly generation: string) {
    this.fence = new EditorFence(sync.app.workspace, "");
    const enabled = () => !this.stopped && sync.admitting && sync.mirroring && sync.phase.roomGeneration === generation;
    const source: NoteRoomSource = {
      enabled, mayEdit: enabled,
      ownsFile: file => [...this.files.values()].some(f => f.file === file && !f.exit),
      saved: file => { sync.requestReconcile([file.path]); },
      serialize: work => { void sync.enqueue(work); },
      read: async target => {
        const r = await sync.call("roomRead", generation, target);
        const known = sync.data.paths[r.path];
        const disk = known?.kind === "record" ? await sync.local(r.path, true) : undefined;
        return { ...r, ready: r.ready && !!disk && !!known && disk.hash === known.hash && known.id === r.id &&
          known.revision === r.revision && typeof r.document === "string" && known.hash === hashText(r.document) &&
          !this.files.has(r.path) && sync.kindOf(r.path) === "record" && !sync.skipped(r.path) &&
          !sync.data.sending?.[r.path] && !sync.data.pathFailures?.[r.path] };
      },
      join: async (id, setPresence) => {
        const { port, token, presence } = await sync.call("roomOpen", generation, id);
        if (!enabled()) { port.close(); throw new Error("Room connection retired"); }
        if (presence) setPresence({
          join: () => sync.call("roomPresence", token, { selection: null }),
          update: state => { void sync.call("roomPresence", token, state).catch(() => {}); },
          subscribe: fn => { this.peers.set(token, fn); return () => { this.peers.delete(token); }; },
          leave: () => sync.call("roomPresence", token, null),
        });
        return joinRoom(port);
      },
      enter: (r, view, room) => this.enter(r, view, room),
      exit: (room, view, doc, orderly) => this.exit(room, view, doc, orderly),
    };
    this.notes = new NoteRooms(source, this.fence, () => sync.setStatus(sync.statusText, sync.statusKind), () => {});
  }

  viewsChanged(file?: { path: string }, oldPath?: string): void {
    if (file) for (const [path, f] of this.files) {
      if (f.file !== file && ![file.path, oldPath].some(root => root !== undefined && (path === root || path.startsWith(root + "/")))) continue;
      const to = f.file.path;
      if (oldPath !== undefined && path !== to && !f.exit && this.sync.collectionPath(to) && this.sync.kindOf(to) === "record" && !this.files.has(to)) {
        this.files.delete(path);
        this.files.set(to, f);
      } else if (oldPath === undefined || path !== to || f.exit) this.end(path);
    }
    this.notes.viewsChanged(file, oldPath);
    this.refresh();
  }

  refresh(): void {
    if (this.stopped || this.refreshTimer !== undefined) return;
    this.refreshTimer = window.setTimeout(() => {
      this.refreshTimer = undefined;
      this.notes.reported(this.fence.report().filter(e => this.sync.data.paths[e.path]?.kind === "record"));
    }, 300);
  }

  private enter(r: RoomRecord, view: MarkdownViewLike, room: RoomHandle): boolean {
    if (!view.file || r.document === undefined || !r.revision || this.files.has(r.path) || view.getViewData() !== r.document) return false;
    this.files.set(r.path, { id: r.id, room, file: view.file, lineBreak: view.editor.cm!.state.lineBreak, base: r.body, header: parts(r.document).header, revision: r.revision });
    return true;
  }

  private exit(room: RoomHandle, view: MarkdownViewLike, doc: Text, orderly: boolean): boolean {
    for (const [path, f] of this.files) {
      if (f.room !== room) continue;
      if (!orderly || this.stopped || room.status !== "live" || !room.writer) {
        this.files.delete(path);
        this.sync.requestReconcile([path]);
        return false;
      }
      const text = room.text;
      const shown = doc.sliceString(bodyFrom(doc), doc.length, f.lineBreak);
      const exit: NonNullable<BoundFile["exit"]> = { shown, saved: false, pending: true };
      f.exit = exit;
      // Detach has already stopped publishing. Save only the pane that still
      // owns these bytes; a reused leaf can now be editing a different note.
      void Promise.resolve().then(async () => {
        if (this.files.get(path) !== f) return;
        if (view.file === f.file && view.editor.cm?.state.doc === doc && this.fence.dirty(view)) await view.save?.();
        await room.flush();
        exit.saved = room.saved && room.writer && room.status === "live" && room.text === text;
      }).catch(() => {}).finally(() => {
        if (this.files.get(path) !== f) return;
        exit.pending = false;
        room.close();
        this.sync.requestReconcile([path]);
      });
      return true;
    }
    return false;
  }

  pathOf(id: string): string | undefined {
    for (const [p, f] of this.files) if (f.id === id) return p;
  }

  owns(path: string, id: string): boolean { return this.files.get(path)?.id === id; }

  /** A partial listing can miss a moved record. Ask the existing full pass
   * to locate it before treating its absence as a deletion. */
  checkPaths(remotes: Map<string, Remote>, byId: Map<string, Remote>, affected?: Set<string>): boolean {
    for (const [p, f] of this.files) {
      if (affected && !affected.has(p)) continue;
      const r = remotes.get(p) ?? byId.get("record:" + f.id);
      if (!r && affected) return false;
      if (!r || r.kind !== "record" || r.id !== f.id || r.choice || this.sync.kindOf(r.path) !== "record") this.end(p);
    }
    return true;
  }

  end(p: string): void {
    const f = this.files.get(p);
    if (!f) return;
    this.files.delete(p);
    if (f.exit) f.room.close();
    else this.notes.end(f.file);
  }

  private staleWrite(path: string, error: unknown): true {
    if (!isConflict(error)) throw error;
    this.end(path);
    this.sync.requestReconcile([path]);
    return true;
  }

  async reconcile(p: string, l: LocalFile | undefined, r: Remote | undefined): Promise<boolean> {
    const f = this.files.get(p);
    // A vault rename can arrive during an await in a pass on the old path.
    if (!f) return !!r && this.pathOf(r.id) !== undefined;
    if (!r && !this.sync.data.paths[p]) return true;
    if (!l || l.unsupportedEncoding || !r || r.id !== f.id || r.choice || r.document === undefined) { this.end(p); return false; }
    if (!r.confirmed || f.exit?.pending) return true;
    const local = decode(l.bytes), file = parts(local), record = parts(r.document);
    const exit = f.exit;
    if (file.header !== record.header) {
      if (file.header !== f.header && record.header !== f.header) { this.end(p); return false; }
      const header = file.header === f.header ? record.header : file.header;
      const next = header + (header === record.header ? file.body : record.body);
      if (parts(next).header !== header) { this.end(p); return false; }
      if (header === record.header) {
        const edits: [number, number, string][] = [[0, [...file.header].length, header]];
        const applied = this.fence.apply({ path: p, base: l.hash, expected: hashText(next), edits });
        if (applied.outcome === "buffer_changed") { this.sync.requestReconcile([p]); return true; }
        if (applied.outcome === "not_open") await this.sync.put(p, encode(next), l.hash);
      } else {
        // Send only the new header against the current confirmed body. Never
        // journal these synthetic bytes as a saved local document.
        try { await this.sync.call("replace", r.id, { path: p, doc: r.document }, { path: p, doc: next }, r.revision); }
        catch (error) { return this.staleWrite(p, error); }
      }
      f.header = header;
      this.sync.requestReconcile([p]);
      return true;
    }
    f.header = file.header;
    if (!exit) {
      // local() prefers the open editor. Only autosaved bytes can become
      // the mirror's recovery base after an abrupt disconnect or restart.
      if (local === r.document && f.revision !== r.revision) {
        const disk = await this.sync.local(p, true);
        if (disk?.hash === l.hash && this.files.get(p) === f && !f.exit) {
          this.sync.remember(p, r, l.hash);
          f.base = file.body;
          f.revision = r.revision;
        }
      }
      return true;
    }
    const disk = await this.sync.local(p, true);
    if (this.files.get(p) !== f) return true;
    // A newer editable buffer must not be overwritten on the strength of an earlier save.
    if (disk && disk.hash !== l.hash) {
      // Disk may also have been edited outside Obsidian. Preserve an
      // independent version before a write to the still-open editor saves over it.
      const raw = decode(disk.bytes), previous = parts(raw);
      if (raw !== r.document && disk.hash !== this.sync.data.paths[p]?.hash &&
          !(exit.saved && previous.body === exit.shown && previous.header === file.header))
        await this.sync.preserveConflict(p, disk);
      if (this.files.get(p) !== f) return true;
    }
    const saved = disk?.hash === l.hash && exit.saved && file.body === exit.shown;
    const decision = saved || file.body === f.base || file.body === record.body ? "pull"
      : reconcileDecision({ kind: r.kind, id: r.id, revision: f.revision, hash: hashText(f.base) },
        hashText(file.body), { ...r, hash: hashText(record.body) });
    if (decision === "conflict") await this.sync.conflict(p, l, r);
    else if (decision === "push") {
      try { await this.sync.push(p, l, r); }
      catch (error) { return this.staleWrite(p, error); }
    }
    else if (l.hash !== r.hash) await this.sync.pull(p, r, l.hash);
    else this.sync.remember(p, r, l.hash);
    if (this.files.get(p) === f) this.files.delete(p);
    this.refresh();
    return true;
  }

  stop(): void {
    this.stopped = true;
    if (this.refreshTimer !== undefined) window.clearTimeout(this.refreshTimer);
    this.notes.stop();
    for (const f of this.files.values()) f.room.close();
    this.files.clear();
    this.peers.clear();
  }
}
