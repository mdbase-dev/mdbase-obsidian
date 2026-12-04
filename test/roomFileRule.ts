// The daemon side of ADR 0015 §8.3 that MemoryReplica does not implement.
// A single note, with real record checkpoints and serialized file saves supplied by the caller.
import { Text } from "@codemirror/state";
import { bodyFrom } from "../src/sync/noteRooms";
import { hashText, type FenceEntry } from "../src/sync/editorFence";

function subsequence(short: string, long: string): boolean {
  const chars = short[Symbol.iterator]();
  let next = chars.next();
  for (const char of long) if (char === next.value) next = chars.next();
  return !!next.done;
}

// Scalar range of `text` left after trimming what it shares with `other`,
// prefix first.
function changedRegion(text: string[], other: string[]): [number, number] {
  let prefix = 0;
  while (prefix < text.length && prefix < other.length && text[prefix] === other[prefix]) prefix++;
  let suffix = 0;
  while (suffix < text.length - prefix && suffix < other.length - prefix
    && text[text.length - suffix - 1] === other[other.length - suffix - 1]) suffix++;
  return [prefix, text.length - suffix];
}

// A chunk both sides changed differently. The longer side wins only when the
// shorter one kept everything agreed and the longer one is the shorter plus a
// single insertion outside what the shorter one changed.
function sameChunk(known: string, mine: string, theirs: string, removed: boolean): string | undefined {
  const bytes = [mine, theirs].map(text => Buffer.byteLength(text));
  let short: string, long: string;
  if (bytes[0] < bytes[1]) [short, long] = [mine, theirs];
  else if (!removed && bytes[1] < bytes[0]) [short, long] = [theirs, mine];
  else return;
  if (!subsequence(known, short)) return;
  const scalars = Array.from(short);
  const [at, end] = changedRegion(scalars, Array.from(long));
  const [from, to] = changedRegion(scalars, Array.from(known));
  if (at === end && (at <= from || at >= to)) return long;
}

// Port of core/merge/{body,diff}.rs with the same-chunk rule of ADR 0015
// §8.3 step 3. Keep line terminators
// and the forward/reverse Myers tie-breaks: repeated equal lines can select
// different ancestors under other longest-common-subsequence algorithms.
const maxBytes = 1_048_576;
type Range = [number, number, number, number];
type Budget = { remaining: number };

function middle(a: string[], b: string[], [a0, a1, b0, b1]: Range, budget: Budget): [number, number] | undefined {
  const n = a1 - a0, m = b1 - b0;
  const offset = Math.ceil((n + m) / 2), delta = n - m;
  const frontier = [new Int32Array(2 * offset + 2).fill(-1), new Int32Array(2 * offset + 2).fill(-1)];
  const start = [0, 0], end = [0, 0];
  for (const side of frontier) side[offset + 1] = 0;
  for (let distance = 0; distance < offset; distance++) {
    budget.remaining -= 2 * (distance + 1);
    if (budget.remaining <= 0) return;
    for (const direction of [0, 1]) {
      const side = frontier[direction], other = frontier[1 - direction];
      for (let k = -distance + start[direction]; k <= distance - end[direction]; k += 2) {
        const index = offset + k;
        let x = k === -distance || (k !== distance && side[index - 1] < side[index + 1])
          ? side[index + 1] : side[index - 1] + 1;
        let y = x - k;
        const initial = x;
        while (x < n && y < m && (direction ? a[a1 - x - 1] === b[b1 - y - 1] : a[a0 + x] === b[b0 + y])) {
          x++; y++;
        }
        budget.remaining -= x - initial;
        if (budget.remaining <= 0) return;
        side[index] = x;
        if (x > n) end[direction] += 2;
        else if (y > m) start[direction] += 2;
        else if ((direction === 0) === (delta % 2 !== 0)) {
          const across = other[offset + delta - k];
          if (across >= 0 && x + across >= n) {
            return direction ? [a0 + across, b0 + across - (delta - k)] : [a0 + x, b0 + y];
          }
        }
      }
    }
  }
}

// Alignment indexed by base line, so suffixes can be recorded as soon as found.
function align(base: string[], side: string[], budget: Budget): Int32Array | undefined {
  const matches = new Int32Array(base.length).fill(-1);
  const ranges: Range[] = [[0, base.length, 0, side.length]];
  while (ranges.length) {
    let [a0, a1, b0, b1] = ranges.pop()!;
    while (a0 < a1 && b0 < b1 && base[a0] === side[b0]) matches[a0++] = b0++;
    while (a0 < a1 && b0 < b1 && base[a1 - 1] === side[b1 - 1]) matches[--a1] = --b1;
    if (a0 === a1 || b0 === b1) continue;
    const split = middle(base, side, [a0, a1, b0, b1], budget);
    if (budget.remaining <= 0) return;
    if (split) {
      const [x, y] = split;
      ranges.push([x, a1, y, b1], [a0, x, b0, y]);
    }
  }
  return matches;
}

export function mergeBody(base: string, file: string, record: string, removed: boolean): string | undefined {
  if ([base, file, record].some(text => Buffer.byteLength(text) > maxBytes)) return;
  if (record === base) return file;
  const [b, f, r] = [base, file, record].map(text => text.match(/[^\n]*\n|[^\n]+$/g) ?? []);
  const budget = { remaining: 1_000_000 - b.length - f.length - r.length };
  if (budget.remaining < 0) return;
  const inFile = align(b, f, budget), inRecord = align(b, r, budget);
  if (!inFile || !inRecord) return;
  const output: string[] = [];
  let bi = 0, fi = 0, ri = 0;
  for (let anchor = 0; anchor <= b.length; anchor++) {
    if (anchor < b.length && (inFile[anchor] < 0 || inRecord[anchor] < 0)) continue;
    const fe = anchor === b.length ? f.length : inFile[anchor];
    const re = anchor === b.length ? r.length : inRecord[anchor];
    const known = b.slice(bi, anchor).join(""), mine = f.slice(fi, fe).join(""), theirs = r.slice(ri, re).join("");
    if (mine === theirs || theirs === known) output.push(mine);
    else if (mine === known) output.push(theirs);
    else {
      const taken = sameChunk(known, mine, theirs, removed);
      if (taken === undefined) return;
      output.push(taken);
    }
    if (anchor < b.length) output.push(b[anchor]);
    bi = anchor + 1; fi = fe + 1; ri = re + 1;
  }
  return output.join("");
}

type Decision = "equal" | "write" | "capture" | "hold";

export class RoomFileRule {
  private member = true;
  private held = true;
  private clean?: string;
  private now = 0;
  private deadline?: number;
  private history: string[] = [];
  private removed = false;
  private sawSave = false;
  private previous: string;
  private pending?: { source?: string; hash: string; merged: string; revision: number };
  result?: Decision;

  constructor(readonly path: string, private bytes: string, private agreed: string,
    private record: () => string, private capture: (body: string, revision: number) => boolean | void,
    private hold: () => void, private revision: () => number | null = () => 0) {
    this.previous = record();
    // A claim can start after the last disk agreement, with no intervening log.
    if (this.previous !== agreed) this.remember(this.previous, true);
  }

  get file(): string { return this.bytes; }

  set file(saved: string) {
    const changed = saved !== this.bytes;
    this.bytes = saved;
    if (this.revision() !== null) this.observeBody(this.record(), changed);
    this.compare();
  }

  private fileBody(source = this.bytes): string {
    return source.slice(bodyFrom(Text.of(source.split("\n"))));
  }

  // observe_room_body: a save may arrive before its matching confirmation.
  // A bare reread at a reverted revision does not itself renew agreement.
  private observeBody(confirmed: string, changed: boolean, clean = false): void {
    if (!this.member || !this.held) return;
    this.sawSave ||= changed;
    const body = this.fileBody();
    if (body !== confirmed) return;
    this.agreed = body;
    if (this.sawSave || clean) {
      this.history = [];
      this.removed = false;
      this.sawSave = false;
    }
  }

  private remember(body: string, removed: boolean): void {
    this.removed ||= removed;
    this.history.push(hashText(body));
    if (this.history.length > 32) this.history.shift();
  }

  confirmed(body = this.previous, removed = !subsequence(this.previous, body)): void {
    if (body !== this.previous) {
      this.remember(body, removed);
      this.previous = body;
      this.observeBody(body, this.agreed !== this.fileBody());
    }
    this.compare();
  }

  left(): void {
    this.member = false;
    this.clean = undefined;
    this.compare();
  }

  reported(entries: FenceEntry[]): void {
    const entry = entries.find(e => e.path === this.path);
    this.held = !!entry;
    this.clean = entry && !entry.dirty ? entry.buffer : undefined;
    if (this.clean === hashText(this.file) && this.revision() !== null) this.observeBody(this.record(), false, true);
    this.compare();
  }

  advance(ms: number): void {
    this.now += ms;
    this.compare();
  }

  // The row, pending Document and disk hash survive a reopen. The physical
  // source held in memory and the old owner's reservation do not.
  restart(): void {
    this.member = this.held = false;
    this.clean = undefined;
    this.deadline = this.now + 15_000;
    if (this.pending) this.pending.source = undefined;
  }

  settleCapture(accepted: boolean): void {
    const pending = this.pending!;
    this.pending = undefined;
    this.result = undefined;
    if (!accepted) {
      if (this.revision() !== pending.revision) this.confirmed(this.record());
      return;
    }
    const source = pending.source ?? (pending.hash === hashText(this.bytes) ? this.bytes : undefined);
    if (source === undefined) {
      this.result = "hold";
      this.hold(); // The indexed file changed while the process was gone.
      return;
    }
    this.agreed = this.fileBody(source);
    this.previous = pending.merged;
    this.history = [hashText(pending.merged)];
    this.removed = !subsequence(this.agreed, pending.merged);
    this.sawSave = false;
    this.compare(true);
  }

  private compare(afterCapture = false): void {
    if (this.result || (this.member && this.held)) return;
    this.deadline ??= this.now + 15_000;
    if (this.held && this.clean !== hashText(this.file)) return;
    const revision = this.revision();
    if (revision === null) return;
    const file = this.fileBody(), record = this.record();
    let merged: string | undefined;
    if (file === record || file === this.agreed || this.history.includes(hashText(file))) merged = record;
    else if (!this.removed && !this.history.length) merged = file;
    else merged = mergeBody(this.agreed, file, record, this.removed);
    const header = this.bytes.slice(0, this.bytes.length - file.length);
    if (merged !== undefined && Buffer.byteLength(header) + Buffer.byteLength(merged) > maxBytes) merged = undefined;
    if (merged !== record && this.now < this.deadline) return;
    if (merged === undefined || this.fileBody(header + merged) !== merged) {
      this.result = "hold";
      this.hold();
    } else if (merged === record) {
      this.result = file !== record ? "write" : afterCapture ? "capture" : "equal";
      this.bytes = header + record;
    } else {
      this.result = "capture";
      this.pending = { source: this.bytes, hash: hashText(this.bytes), merged, revision };
      // A synchronous replica answers here. A queued Document gets its own
      // receipt through settleCapture, independent of peer confirmations.
      const accepted = this.capture(merged, revision);
      if (typeof accepted === "boolean") this.settleCapture(accepted);
    }
  }
}
