/**
 * Moves the mdbase desktop app makes on disk, followed by the panes showing them.
 *
 * When another device renames or moves a note, the desktop app moves its file
 * on this computer. Obsidian's file watcher sees that as one file removed and
 * another added, and a removed file closes every pane showing it. Obsidian then
 * focuses another note, and whatever the person types next goes there.
 *
 * So a removal of a file open in a pane is held briefly while the app says where
 * that note is now. If it moved, Obsidian is told about a rename instead, the
 * same event its own rename produces, and the panes follow the file. Otherwise
 * the removal goes through unchanged.
 *
 * This hooks the watcher callback on Obsidian's desktop file adapter
 * (`adapter.handler`, called with Vault.onChange's arguments). Neither is
 * public API; when either is missing, nothing is hooked.
 */

export type WatchHandler = (type: string, path: string, oldPath?: string, stat?: unknown) => void;

export interface WatchedAdapter {
  handler?: WatchHandler | null;
}

export interface MoveHost {
  adapter: WatchedAdapter;
  /** Whether a file is in the vault's file map, and whether a pane shows it. */
  has(path: string): boolean;
  isOpen(path: string): boolean;
  /** The record ID of the note at this vault path, if the desktop app holds it. */
  idAt(path: string): string | undefined;
  /** The note's vault path now; null once it is deleted or outside the vault; undefined when unknown for now. */
  where(id: string): Promise<string | null | undefined>;
}

interface Pending {
  id: string;
  /** The note's new path, once the app has reported it. */
  to?: string;
  /** The file at the new path, if the watcher already added it. Its stat goes with the rename. */
  created?: unknown;
  timer?: number;
  settled: boolean;
}

/** How long a removal may wait, and how often to ask again while the app still has the old path. */
export const HOLD_MS = 1500;
const RETRY_MS = 50;

export class ExternalMoves {
  private readonly pending = new Map<string, Pending>();
  /** Files the watcher added recently, by path, with their stat. */
  private readonly created = new Map<string, { stat: unknown; at: number }>();
  private original: WatchHandler | null = null;
  private readonly wrapped: WatchHandler = (type, path, oldPath, stat) => this.onChange(type, path, oldPath, stat);

  constructor(private readonly host: MoveHost, private readonly now = () => Date.now()) {}

  /** Returns false when Obsidian's adapter has no watcher callback to hook. */
  install(): boolean {
    const current = this.host.adapter.handler;
    if (typeof current !== "function" || current === this.wrapped) return false;
    this.original = current;
    this.host.adapter.handler = this.wrapped;
    return true;
  }

  /** Lets held removals through and restores Obsidian's callback. */
  uninstall(): void {
    for (const path of [...this.pending.keys()]) this.release(path);
    if (this.original && this.host.adapter.handler === this.wrapped) this.host.adapter.handler = this.original;
    this.original = null;
  }

  private forward(type: string, path: string, oldPath?: string, stat?: unknown): void {
    this.original?.(type, path, oldPath, stat);
  }

  private onChange(type: string, path: string, oldPath?: string, stat?: unknown): void {
    if (type === "file-created") {
      const held = this.pending.get(path);
      if (held) {
        // The file came back at its own path: the pane keeps it, with the new stat.
        this.settle(path, held);
        this.forward("modified", path, undefined, stat);
        return;
      }
      for (const [from, move] of this.pending) {
        if (move.to === path) { move.created = stat; this.rename(from, move, false); return; }
      }
      this.remember(path, stat);
    } else if (type === "file-removed" && path.endsWith(".md") && !this.pending.has(path) && this.host.isOpen(path)) {
      const id = this.host.idAt(path);
      if (id) {
        const move: Pending = { id, settled: false };
        this.pending.set(path, move);
        move.timer = window.setTimeout(() => this.release(path), HOLD_MS);
        void this.locate(path, move);
        return;
      }
    }
    this.forward(type, path, oldPath, stat);
  }

  private remember(path: string, stat: unknown): void {
    const now = this.now();
    for (const [key, entry] of this.created) if (now - entry.at > HOLD_MS) this.created.delete(key);
    this.created.set(path, { stat, at: now });
  }

  private async locate(from: string, move: Pending): Promise<void> {
    while (!move.settled) {
      let to: string | null | undefined;
      try { to = await this.host.where(move.id); } catch { to = undefined; }
      if (move.settled) return;
      if (to === null) { this.release(from); return; }
      if (to !== undefined && to !== from) {
        move.to = to;
        const added = this.created.get(to);
        if (added && this.host.has(to)) { move.created = added.stat; this.rename(from, move, true); }
        // Otherwise the watcher has yet to add the new file; its creation completes the move.
        return;
      }
      await new Promise(resolve => window.setTimeout(resolve, RETRY_MS));
    }
  }

  private settle(path: string, move: Pending): void {
    move.settled = true;
    window.clearTimeout(move.timer);
    this.pending.delete(path);
  }

  /** The note is gone, or its new place is unknown: Obsidian removes it as usual. */
  private release(path: string): void {
    const move = this.pending.get(path);
    if (!move) return;
    this.settle(path, move);
    this.forward("file-removed", path);
  }

  /** `added`: the watcher already gave the new file its own entry. */
  private rename(from: string, move: Pending, added: boolean): void {
    const to = move.to!;
    this.settle(from, move);
    this.created.delete(to);
    // A pane opened on the new file in the meantime keeps it; the old panes close as usual.
    if (!this.host.has(from) || (added && this.host.isOpen(to))) {
      if (!added) this.forward("file-created", to, undefined, move.created);
      this.forward("file-removed", from);
      return;
    }
    // Drop the watcher's separate entry for the new file, then move the open
    // file's entry there. The new file's stat follows as a modification.
    if (added) this.forward("file-removed", to);
    this.forward("renamed", to, from);
    this.forward("modified", to, undefined, move.created);
  }
}
