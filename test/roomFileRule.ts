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
  result?: Decision;

  constructor(readonly path: string, private bytes: string, private agreed: string,
    private record: () => string, private capture: (body: string, revision: number) => boolean | void,
    private hold: () => void, private revision: () => number | null = () => 0) {
    this.previous = agreed;
  }

  get file(): string { return this.bytes; }

  set file(saved: string) {
    const changed = saved !== this.bytes;
    this.bytes = saved;
    if (this.revision() !== null) this.observeBody(this.record(), changed);
    this.compare();
  }

  private fileBody(): string {
    return this.bytes.slice(bodyFrom(Text.of(this.bytes.split("\n"))));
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

  confirmed(body: string, removed = !subsequence(this.previous, body)): void {
    this.previous = body;
    this.removed ||= removed;
    this.history.push(hashText(body));
    if (this.history.length > 32) this.history.shift();
    this.observeBody(body, this.agreed !== this.fileBody());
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

  private decision(file: string, record: string): Decision {
    if (file === record) return "equal";
    if (file === this.agreed || this.history.includes(hashText(file))) return "write";
    if (!this.removed && !this.history.length) return "capture";
    const f = Buffer.byteLength(file), r = Buffer.byteLength(record);
    if (Math.max(f,r,Buffer.byteLength(this.agreed)) > 1_048_576 || f === r) return "hold";
    const [middle,last] = f < r ? [file,record] : [record,file];
    if (!subsequence(this.agreed,middle) || !subsequence(middle,last)) return "hold";
    if (f < r) return "write";
    return this.removed ? "hold" : "capture";
  }

  private compare(): void {
    if (this.result || (this.member && this.held)) return;
    this.deadline ??= this.now + 15_000;
    if (this.held && this.clean !== hashText(this.file)) return;
    const revision = this.revision();
    if (revision === null) return; // An unsettled body write still owns this decision.
    const file = this.fileBody(), record = this.record();
    const result = this.decision(file,record);
    if ((result === "capture" || result === "hold") && this.now < this.deadline) return;
    this.result = result;
    if (result === "write") this.bytes = this.file.slice(0, this.file.length - file.length) + record;
    if (result === "hold") this.hold();
    if (result === "capture" && this.capture(file, revision) === false) this.result = undefined;
  }
}
