import type { WatchHandler } from "../src/sync/externalMoves";

/**
 * Obsidian's Vault.onChange as its desktop file adapter drives it (app.js,
 * Obsidian 1.15): the watcher reports a file moved outside Obsidian as
 * "file-created" at the new path and "file-removed" at the old one. A removal
 * closes the panes showing the file (FileView.onDelete); a "renamed" moves the
 * same file object, and its panes follow.
 */
export class WatchedVault {
  readonly files = new Map<string, { path: string; stat?: unknown }>();
  readonly events: string[] = [];
  /** The files shown in panes. A pane closes when its file is deleted. */
  readonly panes: { path: string; stat?: unknown }[] = [];
  readonly adapter: { handler: WatchHandler | null };

  constructor(paths: string[] = []) {
    for (const path of paths) this.files.set(path, { path });
    this.adapter = { handler: (type, path, oldPath, stat) => this.onChange(type, path, oldPath, stat) };
  }

  open(path: string): { path: string; stat?: unknown } {
    const file = this.files.get(path)!;
    this.panes.push(file);
    return file;
  }

  isOpen = (path: string): boolean => this.panes.some(file => file.path === path);
  has = (path: string): boolean => this.files.has(path);

  /** What Obsidian's watcher reports for a file moved on disk. */
  watcher(type: "file-created" | "file-removed", path: string, stat?: unknown): void {
    this.adapter.handler!(type, path, undefined, stat);
  }

  private onChange(type: string, path: string, oldPath?: string, stat?: unknown): void {
    if (type === "file-created") {
      this.files.set(path, { path, stat });
      this.events.push(`create ${path}`);
    } else if (type === "modified") {
      const file = this.files.get(path);
      if (!file) return;
      file.stat = stat;
      this.events.push(`modify ${path}`);
    } else if (type === "file-removed") {
      const file = this.files.get(path);
      if (!file) return;
      this.files.delete(path);
      this.events.push(`delete ${path}`);
      for (let i = this.panes.length - 1; i >= 0; i--) if (this.panes[i] === file) this.panes.splice(i, 1);
    } else if (type === "renamed" && oldPath !== undefined) {
      const file = this.files.get(oldPath);
      if (!file) return;
      this.files.delete(oldPath);
      file.path = path;
      this.files.set(path, file);
      this.events.push(`rename ${oldPath} -> ${path}`);
    }
  }
}
