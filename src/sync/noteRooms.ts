/** Live rooms on a daemon-owned vault. A TFile follows an Obsidian rename and
 * is shared by all the leaves showing that file. Only one leaf sends edits. */
import { Compartment, EditorState, StateEffect, Text } from "@codemirror/state";
import { EditorView, ViewPlugin, type PluginValue } from "@codemirror/view";
import { isMdbaseError, type MdbaseClient, type Peer, type PlainValue, type RecordView } from "@mdbase-dev/sdk/thin-client";
import { joinRoom, type RoomHandle } from "@mdbase-dev/sdk/room";
import { roomBinding, showRoomPeers, showRoomText, type RoomPeer, type RoomSelection } from "@mdbase-dev/ui/room";
import { bytesToHex } from "@noble/hashes/utils.js";
import { ContentString, createRelativePositionFromTypeIndex, getItem, type Text as RoomText, type Transaction } from "yjs";
import { hashText, supportsFileRooms, type EditorFence, type FenceEntry, type MarkdownViewLike } from "./editorFence";

const mode = new Compartment();
// Stay well above Obsidian’s measured split replay latency (about 10 ms).
const HANDOFF_QUIET_MS = 100;
const FLUSH_MS = 4_000;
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
  snapshot?: string;
  view: MarkdownViewLike;
  cm: EditorView;
  before: Text;
  id?: string;
  handle?: RoomHandle;
  bound?: { text: RoomText; plugin: ViewPlugin<PluginValue>; unwatch: () => void };
  admission?: "checking" | "admitted";
  changedAt?: number;
  handoff?: number;
  off?: () => void;
  peers: RoomPeer[];
}

interface FlushingLeave {
  file: File;
  path: string;
  buffer: string;
  done: Promise<void>;
  end: () => void;
}

export class NoteRooms {
  private notes = new Map<File, Note>();
  private held = new Set<string>();
  private closing = new Set<FlushingLeave>();
  private retained = new Map<string, string>();

  constructor(private client: MdbaseClient, private fence: EditorFence, private changed: () => void,
    private afterLeave: () => void) {
    fence.finishing = this.retained;
    fence.boundView = file => {
      const note = this.notes.get(file);
      return note?.bound && note.cm.plugin(note.bound.plugin) ? note.view : undefined;
    };
  }

  isFlushing(path: string): boolean {
    return [...this.closing].some(leave => leave.path === path);
  }

  isLive(view: unknown): boolean {
    return [...this.notes.values()].some(n => n.view === view && n.bound && n.cm.plugin(n.bound.plugin));
  }

  reported(entries: readonly FenceEntry[]): void {
    this.held = new Set(entries.map(e => e.path));
    this.viewsChanged();
    if (!entries.length || !supportsFileRooms(this.client)) return;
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

  private heldPath(file: File): string | null {
    const path = this.fence.toCollection(file.path);
    return path !== null && supportsFileRooms(this.client) && this.held.has(path) ? path : null;
  }

  private ownsEditor(n: Note): boolean {
    return n.view.file === n.file && n.view.editor.cm === n.cm;
  }

  private unchanged(n: Note): boolean {
    return this.ownsEditor(n) && n.view.getMode() === "source" && n.cm.state.doc === n.before;
  }

  private async join(n: Note, path: string): Promise<void> {
    try {
      const record = await this.client.get({ path }, { include: { body: true } });
      if (this.notes.get(n.file) !== n) return;
      n.id = record.id;
      if (!this.eligible(n, record)) {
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

  private eligible(n: Note, record: RecordView): boolean {
    const ledger = this.client.ledger.getSnapshot();
    if (record.state.state !== "confirmed" || record.state.hold || record.state.unresolved ||
        !ledger.restored || ledger.pending.some(write => write.records.includes(record.id)) ||
        this.heldPath(n.file) !== record.path ||
        !this.unchanged(n) || this.fence.dirty(n.view)) return false;
    const source = Text.of(n.view.getViewData().split("\n"));
    return source.sliceString(bodyFrom(source)) === record.body;
  }

  private live(n: Note): void {
    const room = n.handle!;
    if (this.notes.get(n.file) !== n) return;
    if (!room.writer || this.heldPath(n.file) === null) { this.leave(n, "close"); return; }
    if (n.bound && room.status === "live" && n.bound.text === room.text) return;
    if (n.bound) this.detach(n);
    if (!this.unchanged(n)) { this.leave(n, "close"); return; }
    if (room.status !== "live" || !room.text) return;
    if (n.admission !== "admitted") {
      if (!n.admission) void this.admit(n);
      return;
    }
    this.bind(n);
  }

  // The live room already holds the file rule. This read covers changes between
  // the path read and joining. Subsequent holds concern the header; body entries
  // arrive through the room and Obsidian reports a file move.
  private async admit(n: Note): Promise<void> {
    n.admission = "checking";
    try {
      const record = await this.client.get(n.id!, { include: { body: true } });
      if (this.notes.get(n.file) !== n) return;
      if (!this.eligible(n, record) || n.handle!.status !== "live") {
        this.leave(n, "close");
        return;
      }
    } catch {
      this.leave(n, "close");
      return;
    }
    if (this.client.hello.features.includes("presence-v1")) {
      const presence = this.client.presence;
      void presence.join(n.id!, { selection: null }).catch(() => {});
      n.off = presence.subscribe(n.id!, peers => {
        n.peers = roomCursors(peers);
        if (n.bound) n.cm.dispatch({ effects: showRoomPeers.of(n.peers) });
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
    if (!roomTextFits(doc, from, text)) { this.leave(n, "close"); return; }
    const publish = (selection: RoomSelection | null) => {
      if (n.off) this.client.presence.update(n.id!, { selection: selection as PlainValue });
    };
    let current: RoomSelection | null = null;
    const binding = roomBinding(text, { ...range, onSelection: selection => {
      current = selection;
      if (cm.hasFocus) publish(selection);
    } });
    // UI's room extension installs one public CM ViewPlugin. CM returns null
    // from view.plugin if its constructor or update failed.
    const plugin: ViewPlugin<PluginValue> | undefined = Array.isArray(binding) ? binding.find(e => e instanceof ViewPlugin) : undefined;
    if (!plugin) { this.leave(n, "close"); return; }
    const guard = (tr: Transaction) => {
      if (!this.ownsEditor(n) || this.heldPath(n.file) === null) { this.viewsChanged(); return; }
      if (tr.origin !== cm.plugin(plugin) && tr.changed.has(text) && !roomTextFits(cm.state.doc, range.editorFrom(cm.state.doc), text))
        this.leave(n, "close");
    };
    const extension = [binding, EditorState.transactionExtender.of(tr => {
      // A reused leaf may dispatch the new file into this same CM. Remove the
      // old plugin in that transaction before its update() can send the bytes.
      if (tr.docChanged && (!this.ownsEditor(n) || this.heldPath(n.file) === null)) {
        queueMicrotask(() => this.viewsChanged());
        return { effects: mode.reconfigure([]) };
      }
      return null;
    }), EditorView.updateListener.of(update => {
      if ((update.docChanged || update.transactions.some(tr => tr.reconfigured)) && this.ownsEditor(n)) {
        n.before = update.state.doc;
        try { n.snapshot = n.view.getViewData(); }
        catch { n.snapshot = undefined; }
      }
      if (update.docChanged) {
        n.changedAt = performance.now();
        if (n.handoff !== undefined) {
          this.clearHandoff(n);
          queueMicrotask(() => this.viewsChanged());
        }
      }
      if (!cm.plugin(plugin)) queueMicrotask(() => this.viewsChanged());
    }), EditorView.domEventHandlers({
      blur: () => publish(null),
      focus: () => publish(current),
    })];
    const shown = showRoomText(cm.state, text, range);
    const ydoc = text.doc!;
    ydoc.on("beforeObserverCalls", guard);
    n.bound = { text, plugin, unwatch: () => ydoc.off("beforeObserverCalls", guard) };
    cm.dispatch({ ...shown, selection: cm.state.selection.map(cm.state.changes(shown.changes)),
      effects: [mode.get(cm.state) === undefined ? StateEffect.appendConfig.of(mode.of(extension)) : mode.reconfigure(extension),
        showRoomPeers.of(n.peers)] });
    if (!cm.plugin(plugin)) { this.leave(n, "close"); return; }
    this.changed();
  }

  private clearHandoff(n: Note): void {
    window.clearTimeout(n.handoff);
    n.handoff = undefined;
  }

  private detach(n: Note): void {
    if (!n.bound) return;
    this.clearHandoff(n);
    n.bound.unwatch();
    n.bound = undefined;
    if (mode.get(n.cm.state) !== undefined) n.cm.dispatch({ effects: mode.reconfigure([]) });
    if (n.off) this.client.presence.update(n.id!, { selection: null });
    this.changed();
  }

  /** Layout, focus, and editor changes are observed before the debounced
   * report. Wait for a split's outstanding 'set' replay before handing it
   * the binding, otherwise that replay can insert the peer's text twice. */
  viewsChanged(focused?: EditorView, changedFile?: File): void {
    if (!this.notes.size && !this.closing.size) return;
    const groups = this.fence.viewsByPath();
    const affected = (file: File) => changedFile && (file === changedFile || file.path.startsWith(changedFile.path + "/"));
    for (const leave of this.closing) {
      const views = groups.get(leave.path);
      if (affected(leave.file) || this.heldPath(leave.file) !== leave.path || views?.some(v => v.getMode() === "source")) leave.end();
      else if (views) this.retained.delete(leave.path);
      else this.retained.set(leave.path, leave.buffer);
    }
    for (const n of this.notes.values()) {
      const path = this.heldPath(n.file);
      if (affected(n.file) || path === null) { this.leave(n, "close"); continue; }
      const views = groups.get(path) ?? [];
      const candidates = views.filter(v => v.file === n.file && v.getMode() === "source" && v.editor.cm);
      const next = candidates.find(v => v.editor.cm === focused) ?? candidates.find(v => v.editor.cm!.hasFocus)
        ?? (candidates.includes(n.view) ? n.view : candidates[0]);
      if (!next) { this.leave(n); continue; }
      if (n.bound && !n.cm.plugin(n.bound.plugin)) { this.leave(n, "close"); continue; }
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
      if (cm === n.cm) { this.clearHandoff(n); continue; }
      const remaining = (n.changedAt ?? -Infinity) + HANDOFF_QUIET_MS - performance.now();
      if (remaining > 0 || !cm.state.doc.eq(n.cm.state.doc)) {
        if (!candidates.some(v => v.editor.cm === n.cm)) this.leave(n);
        else if (remaining > 0 && n.handoff === undefined) n.handoff = window.setTimeout(() => {
          n.handoff = undefined;
          this.viewsChanged();
        }, Math.ceil(remaining));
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
    const path = this.heldPath(n.file);
    for (const leave of this.closing) if (leave.path === path) leave.end();
    if (how === "ended") { if (n.admission === "admitted") this.afterLeave(); return; }
    const close = () => { room.close(); if (n.admission === "admitted") this.afterLeave(); };
    // Flush only while this session holds the rule and no source pane can take
    // further typing. Reading panes continue reporting their own save state.
    if (how === "close" || path === null || n.snapshot === undefined) { close(); return; }
    const views = this.fence.viewsByPath(path).get(path);
    if (views?.some(v => v.getMode() === "source")) {
      close();
      return;
    }
    const buffer = hashText(n.snapshot);
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    const leave: FlushingLeave = {
      file: n.file, path, buffer, done,
      end: () => {
        if (!this.closing.delete(leave)) return;
        window.clearTimeout(timer);
        this.retained.delete(path);
        close();
        finish();
      },
    };
    const timer = window.setTimeout(leave.end, FLUSH_MS);
    this.closing.add(leave);
    if (!views) this.retained.set(path, buffer);
    void room.flush().then(leave.end, leave.end);
  }

  async stop(): Promise<void> {
    for (const n of this.notes.values()) this.leave(n, "close");
    this.viewsChanged();
    await Promise.all(Array.from(this.closing, leave => leave.done));
  }
}
