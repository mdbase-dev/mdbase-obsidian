/** Live rooms in the vault. A TFile follows an Obsidian rename and
 * is shared by all the leaves showing that file. Only one leaf sends edits. */
import { Compartment, StateEffect, Text } from "@codemirror/state";
import { EditorView, ViewPlugin, type PluginValue } from "@codemirror/view";
import { isMdbaseError, type MdbaseClient, type Peer, type PlainValue } from "@mdbase-dev/sdk/thin-client";
import { joinRoom, type RoomHandle } from "@mdbase-dev/sdk/room";
import { roomBinding, showRoomPeers, showRoomText, type RoomPeer, type RoomSelection } from "@mdbase-dev/ui/room";
import { bytesToHex } from "@noble/hashes/utils.js";
import { ContentString, createRelativePositionFromTypeIndex, getItem, type Text as RoomText, type Transaction } from "yjs";
import { supportsFileRooms, type EditorFence, type FenceEntry, type MarkdownViewLike } from "./editorFence";

const mode = new Compartment();
const palette = ["#2167a5", "#a34629", "#7451a6", "#347249", "#a03972", "#537121", "#087882", "#956015"];

/** Core's Markdown Document::parse / find_frontmatter, in editor offsets.
 * The BOM precedes even a document without a block. A closing delimiter may
 * end at EOF. YAML syntax has no bearing on the span. */
export function bodyFrom(doc: Text): number {
  const lines = doc.iterLines();
  const first = lines.next().value;
  const bom = first.startsWith("\uFEFF") ? 1 : 0;
  const opening = first.slice(bom);
  if (opening !== "---" && opening !== "---\r") return bom;
  let start = first.length + 1;
  for (const line of lines) {
    const end = start + line.length;
    if (line === "---" || (line === "---\r" && end < doc.length)) return Math.min(doc.length, end + 1);
    start = end + 1;
  }
  return bom;
}

/** A newline-terminated header already fixes the boundary for every possible body.
 * A bare note needs only the opening line unless the room could contain a block.
 * Y.Text has no substring API. Read up to four code units from its visible runs
 * (three dashes and a line break) without materializing a large ordinary body. */
export function roomTextFits(doc: Text, from: number, text: RoomText): boolean {
  const bom = doc.sliceString(0, 1) === "\uFEFF" ? 1 : 0;
  if (from > bom) return !text.length || doc.sliceString(from - 1, from) === "\n";
  const first = createRelativePositionFromTypeIndex(text, 0).item;
  let prefix = "";
  if (first) {
    for (let run: ReturnType<typeof getItem> | null = getItem(text.doc!.store, first); run && prefix.length < 4; run = run.next) {
      if (run.content instanceof ContentString) prefix += run.content.str.slice(0, 4 - prefix.length);
    }
  }
  if (!bom && prefix.startsWith("\uFEFF")) return false;
  if (!/^---[\r\n]/.test(prefix)) return true;
  const candidate = doc.slice(0, from).append(Text.of(text.toJSON().replace(/\r\n?/g, "\n").split("\n")));
  return bodyFrom(candidate) === from;
}

export function roomCursors(peers: readonly Peer[]): RoomPeer[] {
  return peers.flatMap(({ session, app, state }) =>
    state && typeof state === "object" && "selection" in state && state.selection
      ? [{ key: bytesToHex(session), name: app ?? "", color: palette[session[0] % palette.length], selection: state.selection }]
      : []);
}

type File = NonNullable<MarkdownViewLike["file"]>;
export interface RoomRecord {
  id: string; path: string; body: string; ready: boolean;
  document?: string; revision?: string;
}
export interface NotePresence {
  join(): Promise<void>;
  subscribe(fn: (peers: Peer[]) => void): () => void;
  update(state: { selection: PlainValue }): void;
  leave(): Promise<void>;
}
export interface NoteRoomSource {
  enabled(): boolean;
  mayEdit(): boolean;
  read(target: string | { path: string }): Promise<RoomRecord>;
  join(id: string, setPresence: (presence: NotePresence) => void): Promise<RoomHandle>;
  ownsFile?(file: File): boolean;
  saved?(file: File): void;
  serialize?(work: () => Promise<void>): void;
  enter?(record: RoomRecord, view: MarkdownViewLike, room: RoomHandle): boolean;
  /** Return true when the source will close the handle after saving the outgoing pane. */
  exit?(room: RoomHandle, view: MarkdownViewLike, doc: Text, orderly: boolean): boolean;
}

function daemonRooms(client: MdbaseClient): NoteRoomSource {
  return {
    enabled: () => supportsFileRooms(client),
    mayEdit: () => client.hello.grant.role !== "viewer" && client.hello.grant.capabilities.includes("records.edit") &&
      !client.status.incidents.some(i => i.kind === "read_only"),
    async read(target) {
      const record = await client.get(target, { include: { body: true } });
      const ledger = client.ledger.getSnapshot();
      return { id: record.id, path: record.path, body: record.body ?? "",
        ready: record.body !== undefined && record.state.state === "confirmed" && !record.state.hold && !record.state.unresolved &&
          ledger.restored && !ledger.pending.some(w => w.records.includes(record.id)) };
    },
    join(id, setPresence) {
      if (client.hello.features.includes("presence-v1")) {
        const api = client.presence;
        setPresence({
          join: () => api.join(id, { selection: null }), subscribe: fn => api.subscribe(id, fn),
          update: state => api.update(id, state), leave: () => api.leave(id),
        });
      }
      return joinRoom(client, id);
    },
  };
}

interface Note {
  file: File;
  view: MarkdownViewLike;
  cm: EditorView;
  before: Text;
  id?: string;
  handle?: RoomHandle;
  bound?: { text: RoomText; active: () => boolean; detach: () => void };
  admission?: symbol | "admitted";
  presence?: NotePresence;
  off?: () => void;
  peers: RoomPeer[];
}

function hasLiveText(room: RoomHandle, text: RoomText | undefined): boolean {
  return room.status === "live" && room.text === text;
}

export class NoteRooms {
  private notes = new Map<File, Note>();
  private held = new Set<string>();
  /** The record each open file was admitted as. Kept after its room ends, so
   * its pane can follow the desktop app's move of the file (externalMoves.ts). */
  private ids = new Map<File, string>();

  private source: NoteRoomSource;

  constructor(client: MdbaseClient | NoteRoomSource, private fence: EditorFence, private changed: () => void,
    private afterLeave: () => void) {
    this.source = "enabled" in client ? client : daemonRooms(client);
    fence.boundView = file => {
      const note = this.notes.get(file);
      return note?.bound?.active() ? note.view : undefined;
    };
  }

  isLive(view: unknown): boolean {
    return [...this.notes.values()].some(n => n.view === view && n.bound?.active());
  }

  /** The record ID of the open file at this vault path, if it was admitted. */
  noteId(path: string): string | undefined {
    for (const [file, id] of this.ids) if (file.path === path) return id;
    return undefined;
  }

  reported(entries: readonly FenceEntry[], admit = true): void {
    this.held = new Set(entries.map(e => e.path));
    const open = new Set([...this.fence.viewsByPath().values()].flat().map(view => view.file));
    for (const file of this.ids.keys()) if (!open.has(file)) this.ids.delete(file);
    this.viewsChanged();
    if (!admit || !entries.length || !this.source.enabled()) return;
    const groups = this.fence.viewsByPath();
    for (const entry of entries) {
      const views = groups.get(entry.path);
      if (!views) continue;
      const view = this.fence.answeringView(views);
      const { file, editor: { cm } } = view;
      if (!file) continue;
      const existing = this.notes.get(file);
      // Only a read needs restarting. A pending join still has a fresh ID
      // read ahead of it, and an admitted room already owns its pane.
      if (existing && typeof existing.admission !== "symbol") continue;
      if (!this.source.mayEdit() || entry.dirty || !cm || view.getMode() !== "source" || this.fence.dirty(view)) {
        if (existing) this.leave(existing);
        continue;
      }
      const note = existing ?? { file, view, cm, before: cm.state.doc, peers: [] };
      this.notes.set(file, note);
      void this.read(note, existing?.id ?? { path: entry.path });
    }
  }

  private heldPath(file: File): string | null {
    const path = this.fence.toCollection(file.path);
    return path !== null && this.source.enabled() && (this.held.has(path) || this.source.ownsFile?.(file)) ? path : null;
  }

  private showsNote(n: Note): boolean {
    return n.view.file === n.file && n.view.editor.cm === n.cm && n.view.getMode() === "source";
  }

  private async join(n: Note, id: string): Promise<void> {
    try {
      const room = await this.source.join(id, presence => { n.presence = presence; });
      // Drain queued resets and ends before mounting anything in the editor.
      room.listen({
        changed: () => {
          if (!room.writer || !hasLiveText(room, n.bound?.text))
            queueMicrotask(() => this.live(n));
          else if (n.bound && room.saved) this.source.saved?.(n.file);
        },
        ended: () => this.leave(n, false),
      });
      if (this.notes.get(n.file) !== n) { room.close(); this.afterLeave(); return; }
      n.handle = room;
      this.live(n);
    } catch (error) {
      if (!isMdbaseError(error)) console.warn("mdbase: could not bind note to room", error);
      // A refusal leaves Obsidian's editor and save path in charge.
      this.leave(n);
    }
  }

  private eligible(n: Note, record: RoomRecord): boolean {
    const views = this.fence.viewsByPath(record.path).get(record.path);
    if (!this.source.mayEdit() || !record.ready ||
        this.heldPath(n.file) !== record.path ||
        !this.showsNote(n) || n.cm.state.doc !== n.before ||
        !views?.includes(n.view) || views.some(view => this.fence.dirty(view))) return false;
    const source = Text.of(n.view.getViewData().split("\n"));
    return source.sliceString(bodyFrom(source)) === record.body &&
      n.before.sliceString(bodyFrom(n.before)) === record.body.replace(/\r\n?/g, "\n");
  }

  private live(n: Note): void {
    const room = n.handle!;
    if (this.notes.get(n.file) !== n) return;
    if (!room.writer || this.heldPath(n.file) === null) { this.leave(n); return; }
    if (n.bound?.active()) return;
    if (n.bound) {
      n.bound.detach();
      if (n.off) n.presence!.update({ selection: null });
      this.changed();
    }
    if (!this.showsNote(n) || n.cm.state.doc !== n.before) { this.leave(n); return; }
    if (room.status !== "live" || !room.text) return;
    if (n.admission === "admitted") this.bind(n);
    else if (!n.admission) void this.read(n, n.id!);
  }

  // Read by path before joining, then by ID when live. Typing abandons the
  // attempt so the vault owner can reconcile the saved file.
  private read(n: Note, target: string | { path: string }): void {
    const attempt = n.admission = Symbol();
    const work = () => this.admit(n, target, attempt);
    if (this.source.serialize) this.source.serialize(work); else void work();
  }

  private async admit(n: Note, target: string | { path: string }, attempt: symbol): Promise<void> {
    if (n.admission !== attempt || this.notes.get(n.file) !== n) return;
    let record: RoomRecord;
    try {
      record = await this.source.read(target);
      if (n.admission !== attempt || this.notes.get(n.file) !== n) return;
      if (!this.eligible(n, record) || (n.handle && n.handle.status !== "live")) return this.leave(n);
      if (!n.handle) {
        n.id = record.id;
        this.ids.set(n.file, record.id);
        n.admission = undefined;
        void this.join(n, record.id);
        return;
      }
    } catch {
      if (n.admission === attempt) this.leave(n);
      return;
    }
    if (n.presence) {
      void n.presence.join().catch(() => {});
      n.off = n.presence.subscribe(peers => {
        if (!this.showsNote(n)) return this.leave(n);
        n.peers = roomCursors(peers);
        if (n.bound?.active()) n.cm.dispatch({ effects: showRoomPeers.of(n.peers) });
      });
    }
    n.admission = "admitted";
    this.bind(n, record);
  }

  private bind(n: Note, record?: RoomRecord): void {
    const text = n.handle!.text!;
    const cm = n.cm;
    let doc = cm.state.doc;
    let from = bodyFrom(doc);
    const range = { editorFrom: (next: Text) => {
      if (doc !== next) { doc = next; from = bodyFrom(doc); }
      return from;
    } };
    if (!roomTextFits(doc, from, text)) { this.leave(n); return; }
    if (record && this.source.enter && !this.source.enter(record, n.view, n.handle!)) return this.leave(n, false);
    const publish = (selection: RoomSelection | null) => {
      if (n.off && shows()) n.presence!.update({ selection: selection as PlainValue });
    };
    let current: RoomSelection | null = null;
    let stopped = false;
    const shows = () => {
      if (stopped) return false;
      if (!this.showsNote(n)) { this.leave(n); return false; }
      if (hasLiveText(n.handle!, text)) return true;
      stopped = true;
      queueMicrotask(() => this.live(n));
      return false;
    };
    const binding = roomBinding(text, { ...range, shows, onSelection: selection => {
      current = selection;
      if (cm.hasFocus) publish(selection);
    } });
    // UI's room extension installs one public CM ViewPlugin. CM returns null
    // from view.plugin if its constructor or update failed.
    const plugin: ViewPlugin<PluginValue> | undefined = Array.isArray(binding) ? binding.find(e => e instanceof ViewPlugin) : undefined;
    if (!plugin) { this.leave(n); return; }
    const guard = (tr: Transaction) => {
      if (!stopped && tr.origin !== cm.plugin(plugin) && tr.changed.has(text) && !roomTextFits(cm.state.doc, range.editorFrom(cm.state.doc), text))
        this.leave(n);
    };
    const lifetime = ViewPlugin.define(() => ({
      destroy: () => { if (!stopped) this.leave(n); },
    }));
    const extension = [binding, lifetime, EditorView.updateListener.of(update => {
      if (!stopped && !cm.plugin(plugin)) this.leave(n);
      else if (update.docChanged && shows()) n.before = cm.state.doc;
    }), EditorView.domEventHandlers({
      blur: () => publish(null),
      focus: () => publish(current),
    })];
    const shown = showRoomText(cm.state, text, range);
    const ydoc = text.doc!;
    ydoc.on("beforeObserverCalls", guard);
    n.bound = {
      text, active: () => !stopped && hasLiveText(n.handle!, text) && this.showsNote(n) && !!cm.plugin(plugin),
      detach: () => {
        stopped = true;
        n.bound = undefined;
        ydoc.off("beforeObserverCalls", guard);
        // A path or room event can arrive within an editor update. A new
        // binding can also occupy this compartment before cleanup runs.
        queueMicrotask(() => {
          if (mode.get(cm.state) === extension) cm.dispatch({ effects: mode.reconfigure([]) });
        });
      },
    };
    cm.dispatch({ ...shown, selection: cm.state.selection.map(cm.state.changes(shown.changes)),
      effects: [mode.get(cm.state) === undefined ? StateEffect.appendConfig.of(mode.of(extension)) : mode.reconfigure(extension),
        showRoomPeers.of(n.peers)] });
    if (!cm.plugin(plugin)) { this.leave(n); return; }
    this.changed();
  }

  viewsChanged(changedFile?: File, oldPath?: string): void {
    if (!this.notes.size) return;
    const groups = this.fence.viewsByPath();
    for (const n of this.notes.values()) {
      const path = this.heldPath(n.file);
      const affected = changedFile && (n.file === changedFile || n.file.path.startsWith(changedFile.path + "/") ||
        (oldPath !== undefined && n.file.path.startsWith(oldPath + "/")));
      if ((affected && !(oldPath !== undefined && this.source.ownsFile?.(n.file))) || path === null || !groups.get(path)?.includes(n.view) || !this.showsNote(n) ||
          (!n.bound && n.cm.state.doc !== n.before))
        this.leave(n, !affected && path !== null);
    }
  }

  end(file: File): void {
    const n = this.notes.get(file);
    if (n) this.leave(n, false);
  }

  private leave(n: Note, orderly = true): void {
    if (this.notes.get(n.file) !== n) return;
    this.notes.delete(n.file);
    const bound = n.bound;
    bound?.detach();
    if (n.off) { n.off(); void n.presence!.leave().catch(() => {}); }
    if (n.handle) {
      if (!this.source.exit?.(n.handle, n.view, n.before, orderly && !!bound && hasLiveText(n.handle, bound.text))) n.handle.close();
      this.afterLeave();
    }
    if (bound) this.changed();
  }

  stop(): void {
    this.ids.clear();
    for (const n of this.notes.values()) this.leave(n, false);
  }
}
