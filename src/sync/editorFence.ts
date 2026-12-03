/**
 * The editor fence (replica-client-api §14): changes from other devices reach an
 * open note through its editor, not its file.
 *
 * Obsidian saves the whole buffer about 2 s after the first unsaved keystroke,
 * so a file write landing in that window would be reverted. While a note is
 * open for editing, mdbase sends the change here and it goes in as one minimal CodeMirror
 * transaction; Obsidian's own save then writes it. An edit is applied only to a
 * buffer whose content hashes to the change's base; if the person typed in the
 * meantime the answer is `buffer_changed` and mdbase holds or replans.
 *
 * Adapted from the mdbase obsidian-runtime package's `ObsidianEditorFence`.
 */

import type { MdbaseClient } from "@mdbase-dev/sdk/thin-client";
import type { EditorView } from "@codemirror/view";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

export function supportsFileRooms(client: MdbaseClient): boolean {
  return client.link === "open" && ["fence", "room-v1", "room-file-v1"].every(marker => client.hello?.features.includes(marker));
}

/** The parts of Obsidian's `Editor` used. Offsets are UTF-16 code units. */
export interface EditorLike {
  cm?: EditorView;
  offsetToPos(offset: number): { line: number; ch: number };
  transaction(tx: { changes: { from: { line: number; ch: number }; to?: { line: number; ch: number }; text: string }[] }, origin?: string): void;
}

/** The parts of a `MarkdownView` used, including its private save state. */
export interface MarkdownViewLike {
  file: { path: string } | null;
  editor: EditorLike;
  getViewData(): string;
  getMode(): string;
  dirty?: unknown;
  saving?: unknown;
  lastSavedData?: unknown;
}

interface MarkdownLeafLike {
  view: unknown;
  // Obsidian timestamps activation on the leaf, outside its public declarations.
  activeTime?: number;
}

export interface WorkspaceLike {
  getLeavesOfType(type: "markdown"): MarkdownLeafLike[];
  getMostRecentLeaf?(): MarkdownLeafLike | null;
}

/** One `fence_report` entry. `buffer` is `sha256:<hex>`. */
export interface FenceEntry {
  path: string;
  dirty: boolean;
  buffer: string;
}

/** One `fence_apply` request: `[start, end, insert]` edits in Unicode scalar offsets. */
export interface FenceRequest {
  path: string;
  base: string;
  edits: [number, number, string][];
  expected: string;
}

export type FenceOutcome = { outcome: "applied" } | { outcome: "not_open" } | { outcome: "buffer_changed"; buffer: string };

export const hashText = (text: string): string => `sha256:${bytesToHex(sha256(utf8ToBytes(text)))}`;

function asView(value: unknown): MarkdownViewLike | null {
  const view = value as MarkdownViewLike;
  return view && typeof view === "object" && view.file ? view : null;
}

/** Convert Unicode-scalar offsets in `text` to UTF-16 offsets. */
export function scalarToUtf16(text: string, offsets: readonly number[]): number[] {
  const order = offsets.map((offset, index) => [offset, index] as const).sort((a, b) => a[0] - b[0]);
  const out = new Array<number>(offsets.length);
  let scalar = 0;
  let unit = 0;
  let k = 0;
  while (k < order.length) {
    const [want, index] = order[k];
    if (want === scalar) {
      out[index] = unit;
      k++;
      continue;
    }
    if (unit >= text.length) throw new RangeError(`offset ${want} is beyond the document`);
    const code = text.charCodeAt(unit);
    unit += code >= 0xd800 && code <= 0xdbff && unit + 1 < text.length ? 2 : 1;
    scalar++;
  }
  return out;
}

/** Apply scalar-offset edits to a string. */
export function applyScalarEdits(text: string, edits: readonly (readonly [number, number, string])[]): string {
  const sorted = [...edits].sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < sorted.length; i++) if (sorted[i][0] < sorted[i - 1][1]) throw new RangeError("overlapping edits");
  const units = scalarToUtf16(text, sorted.flatMap((edit) => [edit[0], edit[1]]));
  let out = "";
  let at = 0;
  sorted.forEach((edit, i) => {
    out += text.slice(at, units[2 * i]) + edit[2];
    at = units[2 * i + 1];
  });
  return out + text.slice(at);
}

/** The single replacement turning `a` into `b` (common prefix and suffix), in UTF-16 offsets. */
export function minimalChange(a: string, b: string): { from: number; to: number; text: string } | null {
  if (a === b) return null;
  const max = Math.min(a.length, b.length);
  let prefix = 0;
  while (prefix < max && a.charCodeAt(prefix) === b.charCodeAt(prefix)) prefix++;
  if (prefix > 0 && isHigh(a.charCodeAt(prefix - 1))) prefix--;
  let suffix = 0;
  while (suffix < max - prefix && a.charCodeAt(a.length - 1 - suffix) === b.charCodeAt(b.length - 1 - suffix)) suffix++;
  if (suffix > 0 && isLow(a.charCodeAt(a.length - suffix))) suffix--;
  return { from: prefix, to: a.length - suffix, text: b.slice(prefix, b.length - suffix) };
}
const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/**
 * The fence for one vault. `prefix` is the collection's folder inside the vault
 * ("" when the vault is the collection); fence paths are collection paths.
 */
export class EditorFence {
  constructor(private readonly workspace: WorkspaceLike, private readonly prefix: string) {}

  toCollection(path: string): string | null {
    if (!this.prefix) return path;
    return path.startsWith(`${this.prefix}/`) ? path.slice(this.prefix.length + 1) : null;
  }

  viewsByPath(onlyPath?: string): Map<string, MarkdownViewLike[]> {
    const out = new Map<string, MarkdownViewLike[]>();
    const recent = this.workspace.getMostRecentLeaf?.();
    const recency = (leaf: MarkdownLeafLike) => typeof leaf.activeTime === "number" && Number.isFinite(leaf.activeTime)
      ? leaf.activeTime : leaf === recent ? Infinity : 0;
    // Stable ordering keeps the first matching leaf when neither has been active.
    const leaves = this.workspace.getLeavesOfType("markdown").slice().sort((a, b) => recency(b) - recency(a));
    for (const leaf of leaves) {
      const view = asView(leaf.view);
      if (!view?.file) continue;
      const path = this.toCollection(view.file.path);
      if (path === null || (onlyPath !== undefined && path !== onlyPath)) continue;
      const views = out.get(path);
      if (views) views.push(view);
      else out.set(path, [view]);
    }
    return out;
  }

  /**
   * Unsaved changes, read from Obsidian's private save state. When that state
   * doesn't look as expected, report dirty, so mdbase waits rather than writes.
   */
  dirty(view: MarkdownViewLike): boolean {
    if (typeof view.lastSavedData !== "string") return true;
    return view.dirty !== false || view.saving !== false || view.getViewData() !== view.lastSavedData;
  }

  /** The views are in activation order. A source editor takes precedence over a reader. */
  answeringView(views: MarkdownViewLike[]): MarkdownViewLike {
    return views.find(view => view.getMode() === "source") ?? views[0];
  }

  /** A live room owns exactly one of a file's editors. */
  boundView?: (file: NonNullable<MarkdownViewLike["file"]>) => MarkdownViewLike | undefined;

  /** Keep a closing room claimed until its last checkpoint settles. */
  finishing?: ReadonlyMap<string, string>;

  private fencedViews(path?: string): Map<string, MarkdownViewLike[]> {
    const groups = this.viewsByPath(path);
    if (this.boundView) {
      for (const [key, views] of groups) {
        const bound = this.boundView(views[0].file!);
        if (bound && views.includes(bound)) groups.set(key, [bound]);
      }
    }
    return groups;
  }

  /** Every open note in the collection with its dirty flag and buffer hash. */
  report(): FenceEntry[] {
    const groups = this.fencedViews();
    const entries = Array.from(groups, ([path, views]) => ({
      path,
      dirty: views.some(view => this.dirty(view)),
      buffer: hashText(this.answeringView(views).getViewData()),
    }));
    for (const [path, buffer] of this.finishing ?? []) {
      if (!groups.has(path)) entries.push({ path, buffer, dirty: false });
    }
    return entries;
  }

  /** Obsidian replays an edit made through one source editor across the note's splits. */
  apply(request: FenceRequest): FenceOutcome {
    const views = this.fencedViews(request.path).get(request.path);
    if (!views) return { outcome: "not_open" };
    const view = this.answeringView(views);
    const before = view.getViewData();
    const hash = hashText(before);
    if (hash === request.expected) return { outcome: "applied" };
    if (view.getMode() !== "source") {
      // Clean Reading views reload from disk. A pending save could overwrite that write.
      if (views.every(v => v.getMode() === "preview" && !this.dirty(v))) return { outcome: "not_open" };
      throw new Error("The open note cannot accept a file write");
    }
    if (hash !== request.base) return { outcome: "buffer_changed", buffer: before };
    const next = applyScalarEdits(before, request.edits);
    if (hashText(next) !== request.expected) return { outcome: "buffer_changed", buffer: before };
    const change = minimalChange(before, next);
    if (change) {
      view.editor.transaction({ changes: [{ from: view.editor.offsetToPos(change.from), to: view.editor.offsetToPos(change.to), text: change.text }] }, "mdbase.sync");
    }
    return { outcome: "applied" };
  }
}
