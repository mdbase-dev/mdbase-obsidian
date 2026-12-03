/** Live rooms on a daemon-owned vault. A TFile follows an Obsidian rename and
 * is shared by all the leaves showing that file. Only one leaf sends edits. */
import { Compartment, StateEffect, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { isMdbaseError, type MdbaseClient, type Peer, type PlainValue } from "@mdbase-dev/sdk/thin-client";
import { joinRoom, type RoomHandle } from "@mdbase-dev/sdk/room";
import { roomBinding, showRoomPeers, showRoomText, type RoomPeer, type RoomSelection } from "@mdbase-dev/ui/room";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { EditorFence, FenceEntry, MarkdownViewLike } from "./editorFence";

const mode = new Compartment();
const FLUSH_MS = 4_000;
// Give up the old membership before the daemon's five-second file reclaim wait expires.
const RECONNECT_GRACE_MS = 3_000;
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
  bound?: NonNullable<RoomHandle["text"]>;
  admitted?: boolean;
  off?: () => void;
  peers: RoomPeer[];
}

export class NoteRooms {
  private notes = new Map<File, Note>();
  private grace?: number;
  private closing = new Set<Promise<void>>();

  constructor(private client: MdbaseClient, private fence: EditorFence, private changed: () => void,
    private afterLeave: () => void) {
    fence.boundView = file => {
      const note = this.notes.get(file);
      return note?.bound ? note.view : undefined;
    };
  }

  isLive(view: unknown): boolean {
    return [...this.notes.values()].some(n => n.bound && n.view === view);
  }

  linkChanged(state: MdbaseClient["link"]): void {
    const drop = () => {
      for (const n of this.notes.values()) this.leave(n, "close");
    };
    if (state === "reconnecting") {
      // Only an existing binding has local room changes to carry across.
      for (const n of this.notes.values()) if (!n.bound) this.leave(n, "close");
      this.grace ??= window.setTimeout(drop, RECONNECT_GRACE_MS);
    } else {
      window.clearTimeout(this.grace);
      this.grace = undefined;
      if (state === "closed") drop();
    }
  }

  reported(entries: readonly FenceEntry[]): void {
    const held = new Set(entries.map(e => e.path));
    this.viewsChanged();
    for (const n of this.notes.values()) {
      if (!held.has(this.fence.toCollection(n.file.path) ?? "")) this.leave(n);
    }
    const groups = this.fence.viewsByPath();
    for (const entry of entries) {
      const views = groups.get(entry.path);
      if (!views || entry.dirty) continue;
      const view = this.fence.answeringView(views);
      const cm = view.editor.cm;
      const file = view.file;
      if (!file || !cm || view.getMode() !== "source" || this.notes.has(file) || this.fence.dirty(view)) continue;
      const note: Note = { file, view, cm, before: cm.state.doc, peers: [] };
      this.notes.set(file, note);
      void this.join(note, entry.path);
    }
  }

  private unchanged(n: Note): boolean {
    return n.view.file === n.file && n.view.getMode() === "source" && n.view.editor.cm === n.cm && n.cm.state.doc === n.before;
  }

  private async join(n: Note, path: string): Promise<void> {
    try {
      const source = Text.of(n.view.getViewData().split("\n"));
      const record = await this.client.get({ path }, { include: { body: true } });
      if (this.notes.get(n.file) !== n) return;
      n.id = record.id;
      if (record.state.state !== "confirmed" || record.state.hold || record.state.unresolved ||
          source.sliceString(bodyFrom(source)) !== record.body || !this.unchanged(n) || this.fence.dirty(n.view) ||
          this.fence.toCollection(n.file.path) !== path || this.pending(record.id)) {
        this.leave(n);
        return;
      }
      const room = await joinRoom(this.client, record.id);
      n.handle = room;
      // Drain queued resets and ends before mounting anything in the editor.
      let listening = false;
      room.listen({ changed: () => { if (listening) this.live(n); }, ended: () => this.leave(n, "ended") });
      listening = true;
      if (this.notes.get(n.file) !== n) { room.close(); return; }
      this.live(n);
    } catch (error) {
      if (!isMdbaseError(error)) console.warn("mdbase: could not bind note to room", error);
      // A refusal leaves Obsidian's editor and save path in charge.
      this.leave(n);
    }
  }

  private pending(id: string): boolean {
    const ledger = this.client.ledger.getSnapshot();
    return !ledger.restored || ledger.pending.some(write => write.records.includes(id));
  }

  private live(n: Note): void {
    const room = n.handle!;
    if (this.notes.get(n.file) !== n) return;
    if (!room.writer) { this.leave(n); return; }
    if (n.bound && room.status === "live" && n.bound === room.text) return;
    if (n.bound) this.detach(n);
    if (!this.unchanged(n)) { this.leave(n, "close"); return; }
    if (room.status !== "live" || !room.text) return;
    if (!n.admitted && (this.fence.dirty(n.view) || this.pending(n.id!))) { this.leave(n); return; }
    if (!n.off && this.client.hello.features.includes("presence-v1")) {
      const presence = this.client.presence;
      void presence.join(n.id!, { selection: null }).catch(() => {});
      n.off = presence.subscribe(n.id!, peers => {
        n.peers = roomCursors(peers);
        if (n.bound) n.cm.dispatch({ effects: showRoomPeers.of(n.peers) });
      });
    }
    n.admitted = true;
    this.bind(n);
  }

  private bind(n: Note): void {
    const text = n.handle!.text!;
    const cm = n.cm;
    const range = { editorFrom: bodyFrom };
    const publish = (selection: RoomSelection | null) => {
      if (n.off) this.client.presence.update(n.id!, { selection: selection as PlainValue });
    };
    let current: RoomSelection | null = null;
    const extension = [roomBinding(text, { ...range, onSelection: selection => {
      current = selection;
      if (cm.hasFocus) publish(selection);
    } }), EditorView.domEventHandlers({
      blur: () => publish(null),
      focus: () => publish(current),
    })];
    const shown = showRoomText(cm.state, text, range);
    n.bound = text;
    cm.dispatch({ ...shown, selection: cm.state.selection.map(cm.state.changes(shown.changes)),
      effects: [mode.get(cm.state) === undefined ? StateEffect.appendConfig.of(mode.of(extension)) : mode.reconfigure(extension),
        showRoomPeers.of(n.peers)] });
    this.changed();
  }

  private detach(n: Note): void {
    if (!n.bound) return;
    n.bound = undefined;
    n.before = n.cm.state.doc;
    if (mode.get(n.cm.state) !== undefined) n.cm.dispatch({ effects: mode.reconfigure([]) });
    if (n.off) this.client.presence.update(n.id!, { selection: null });
    this.changed();
  }

  /** Layout, focus, and editor changes are observed before the debounced
   * report. Wait for a split's outstanding 'set' replay before handing it
   * the binding, otherwise that replay can insert the peer's text twice. */
  viewsChanged(focused?: EditorView): void {
    if (!this.notes.size) return;
    const groups = this.fence.viewsByPath();
    for (const n of this.notes.values()) {
      const path = this.fence.toCollection(n.file.path);
      const views = path === null ? [] : groups.get(path) ?? [];
      const candidates = views.filter(v => v.file === n.file && v.getMode() === "source" && v.editor.cm);
      const next = candidates.find(v => v.editor.cm === focused) ?? candidates.find(v => v.editor.cm!.hasFocus)
        ?? (candidates.includes(n.view) ? n.view : candidates[0]);
      if (!next) { this.leave(n); continue; }
      if (!n.bound) {
        if (!this.unchanged(n) || !next.editor.cm!.state.doc.eq(n.before)) this.leave(n, "close");
        else if (next !== n.view) {
          n.view = next;
          n.cm = next.editor.cm!;
          n.before = n.cm.state.doc;
        }
        continue;
      }
      const cm = next.editor.cm!;
      if (cm === n.cm) continue;
      if (!cm.state.doc.eq(n.cm.state.doc)) {
        if (!candidates.some(v => v.editor.cm === n.cm)) this.leave(n);
        continue;
      }
      this.detach(n);
      n.view = next;
      n.cm = cm;
      this.bind(n);
    }
  }

  private leave(n: Note, how: "flush" | "close" | "ended" = "flush"): void {
    if (this.notes.get(n.file) !== n) return;
    this.notes.delete(n.file);
    this.detach(n);
    if (n.off) { n.off(); void this.client.presence.leave(n.id!); }
    const room = n.handle;
    if (!room) return;
    if (how === "ended") { if (n.admitted) this.afterLeave(); return; }
    if (how === "close") { room.close(); if (n.admitted) this.afterLeave(); return; }
    let timer: number;
    const deadline = new Promise<void>(resolve => { timer = window.setTimeout(resolve, FLUSH_MS); });
    const done = Promise.race([room.flush(), deadline]).catch(() => {}).finally(() => {
      window.clearTimeout(timer);
      room.close();
      this.closing.delete(done);
      if (n.admitted) this.afterLeave();
    });
    this.closing.add(done);
  }

  async stop(): Promise<void> {
    window.clearTimeout(this.grace);
    this.reported([]);
    await Promise.all(this.closing);
  }
}
