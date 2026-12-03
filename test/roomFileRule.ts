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

export class RoomFileRule {
  private member = true;
  private held = true;
  private compared = false;
  private history = new Set<string>();
  private advanced = false;
  result?: "equal" | "write" | "capture" | "hold";

  constructor(readonly path: string, private bytes: string, initialBody: string,
    private record: () => string, private capture: (body: string) => void, private hold: () => void) {
    this.history.add(initialBody);
  }

  get file(): string { return this.bytes; }

  set file(saved: string) {
    this.bytes = saved;
    if (this.fileBody() === this.record()) this.advanced = false;
  }

  private fileBody(): string {
    const doc = Text.of(this.bytes.split("\n"));
    return this.bytes.slice(bodyFrom(doc));
  }

  confirmed(body: string): void {
    if (this.member && this.held) this.history.add(body);
    this.advanced = body !== this.fileBody();
  }

  left(): void {
    this.member = false;
  }

  reported(entries: FenceEntry[]): void {
    const entry = entries.find(e => e.path === this.path);
    this.held = !!entry;
    if (this.compared || (entry && (this.member || entry.dirty || entry.buffer !== hashText(this.file)))) return;
    this.compared = true;
    const file = this.fileBody(), record = this.record();
    if (file === record) this.result = "equal";
    else if (this.history.has(file) || subsequence(file, record)) {
      this.result = "write";
      this.file = this.file.slice(0, this.file.length - file.length) + record;
    } else if (!this.advanced || subsequence(record, file)) {
      this.result = "capture";
      this.capture(file);
    } else {
      this.result = "hold";
      this.hold();
    }
  }
}
