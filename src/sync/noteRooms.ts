/** Live rooms on a daemon-owned vault. A TFile follows an Obsidian rename and
 * is shared by all the leaves showing that file. Only one leaf sends edits. */
import { Compartment, StateEffect, Text } from "@codemirror/state";
import { EditorView, ViewPlugin, type PluginValue } from "@codemirror/view";
import { isMdbaseError, type MdbaseClient, type Peer, type PlainValue, type RecordView } from "@mdbase-dev/sdk/thin-client";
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
interface Note {
  file: File;
  view: MarkdownViewLike;
  cm: EditorView;
  before: Text;
  id?: string;
  handle?: RoomHandle;
  bound?: { text: RoomText; active: () => boolean; detach: () => void };
  admission?: symbol | "admitted";
  off?: () => void;
  peers: RoomPeer[];
}

function hasLiveText(room: RoomHandle, text: RoomText | undefined): boolean {
  return room.status === "live" && room.text === text;
}

export class NoteRooms {
  private notes = new Map<File, Note>();
  private held = new Set<string>();

  constructor(private client: MdbaseClient, private fence: EditorFence, private changed: () => void,
    private afterLeave: () => void) {
    fence.boundView = file => {
      const note = this.notes.get(file);
      return note?.bound?.active() ? note.view : undefined;
    };
  }

  isLive(view: unknown): boolean {
    return [...this.notes.values()].some(n => n.view === view && n.bound?.active());
  }

  reported(entries: readonly FenceEntry[], admit = true): void {
    this.held = new Set(entries.map(e => e.path));
    this.viewsChanged();
    if (!admit || !entries.length || !supportsFileRooms(this.client)) return;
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
      if (!this.mayEdit() || entry.dirty || !cm || view.getMode() !== "source" || this.fence.dirty(view)) {
        if (existing) this.leave(existing);
        continue;
      }
      const note = existing ?? { file, view, cm, before: cm.state.doc, peers: [] };
      this.notes.set(file, note);
      void this.read(note, existing?.id ?? { path: entry.path });
    }
  }

  private mayEdit(): boolean {
    const { grant } = this.client.hello;
    return grant.role !== "viewer" && grant.capabilities.includes("records.edit") &&
      !this.client.status.incidents.some(i => i.kind === "read_only");
  }

  private heldPath(file: File): string | null {
    const path = this.fence.toCollection(file.path);
    return path !== null && supportsFileRooms(this.client) && this.held.has(path) ? path : null;
  }

  private showsNote(n: Note): boolean {
    return n.view.file === n.file && n.view.editor.cm === n.cm && n.view.getMode() === "source";
  }

  private async join(n: Note, id: string): Promise<void> {
    try {
      const room = await joinRoom(this.client, id);
      // Drain queued resets and ends before mounting anything in the editor.
      room.listen({
        changed: () => {
          if (!room.writer || !hasLiveText(room, n.bound?.text))
            queueMicrotask(() => this.live(n));
        },
        ended: () => this.leave(n),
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

  private eligible(n: Note, record: RecordView): boolean {
    const ledger = this.client.ledger.getSnapshot();
    const views = this.fence.viewsByPath(record.path).get(record.path);
    if (!this.mayEdit() || record.state.state !== "confirmed" || record.state.hold || record.state.unresolved ||
        !ledger.restored || ledger.pending.some(write => write.records.includes(record.id)) ||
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
      if (n.off) this.client.presence.update(n.id!, { selection: null });
      this.changed();
    }
    if (!this.showsNote(n) || n.cm.state.doc !== n.before) { this.leave(n); return; }
    if (room.status !== "live" || !room.text) return;
    if (n.admission === "admitted") this.bind(n);
    else if (!n.admission) void this.read(n, n.id!);
  }

  // Read by path before joining, then by ID when live. Typing abandons the
  // attempt; the daemon captures the saved file or holds concurrent changes.
  private async read(n: Note, target: string | { path: string }): Promise<void> {
    const attempt = n.admission = Symbol();
    try {
      const record = await this.client.get(target, { include: { body: true } });
      if (n.admission !== attempt || this.notes.get(n.file) !== n) return;
      if (!this.eligible(n, record) || (n.handle && n.handle.status !== "live")) return this.leave(n);
      if (!n.handle) {
        n.id = record.id;
        n.admission = undefined;
        void this.join(n, record.id);
        return;
      }
    } catch {
      if (n.admission === attempt) this.leave(n);
      return;
    }
    if (this.client.hello.features.includes("presence-v1")) {
      const presence = this.client.presence;
      void presence.join(n.id!, { selection: null }).catch(() => {});
      n.off = presence.subscribe(n.id!, peers => {
        if (!this.showsNote(n)) return this.leave(n);
        n.peers = roomCursors(peers);
        if (n.bound?.active()) n.cm.dispatch({ effects: showRoomPeers.of(n.peers) });
      });
    }
    n.admission = "admitted";
    this.bind(n);
  }

  private bind(n: Note): void {
    const text = n.handle!.text!;
    const cm = n.cm;
    let doc = cm.state.doc;
    let from = bodyFrom(doc);
    const range = { editorFrom: (next: Text) => {
      if (doc !== next) { doc = next; from = bodyFrom(doc); }
      return from;
    } };
    if (!roomTextFits(doc, from, text)) { this.leave(n); return; }
    const publish = (selection: RoomSelection | null) => {
      if (n.off && shows()) this.client.presence.update(n.id!, { selection: selection as PlainValue });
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
      if (affected || path === null || !groups.get(path)?.includes(n.view) || !this.showsNote(n) ||
          (!n.bound && n.cm.state.doc !== n.before))
        this.leave(n);
    }
  }

  private leave(n: Note): void {
    if (this.notes.get(n.file) !== n) return;
    this.notes.delete(n.file);
    const bound = n.bound;
    bound?.detach();
    if (n.off) { n.off(); void this.client.presence.leave(n.id!); }
    if (n.handle) { n.handle.close(); this.afterLeave(); }
    if (bound) this.changed();
  }

  stop(): void {
    for (const n of this.notes.values()) this.leave(n);
  }
}
