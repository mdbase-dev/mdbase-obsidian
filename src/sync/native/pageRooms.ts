// The iframe keeps the application client. Only this record's room and its
// presence cross to the editor. Retiring a generation releases both.
import { serveRoomPort } from "@mdbase-dev/sdk/room-port";
import { uuidv7, type MdbaseApplicationConnection } from "@mdbase-dev/sdk";
import type { Peer, PlainValue } from "@mdbase-dev/sdk/thin-client";

type Connection = Pick<MdbaseApplicationConnection, "generation" | "records" | "isCurrent">;
type State = { selection: PlainValue } | null;

export class PageRooms {
  private members = new Map<string, { generation: string; presence(state: State): void; dispose(): void }>();
  private restoring?: { generation: string; off(): void };
  constructor(private current: () => Connection | undefined, private peers: (token: string, peers: Peer[]) => void,
    private restored: () => void) {}

  private connection(generation: string) {
    const c = this.current();
    if (!c || c.generation !== generation) throw new Error("Room connection retired");
    return c;
  }
  readonly read = async (generation: string, target: string | { path: string }) => {
    const c = this.connection(generation);
    const r = await c.records.get(target, { include: { body: true, document: true } });
    const ledger = c.records.ledger.getSnapshot();
    if (!ledger.restored && !this.restoring && this.current() === c) {
      const off = c.records.ledger.subscribe(() => {
        if (c.records.ledger.getSnapshot().restored) {
          off(); this.restoring = undefined; this.restored();
        }
      });
      this.restoring = { generation, off };
    }
    return { id: r.id, path: r.path, body: r.body ?? "", document: r.document, revision: r.revision,
      ready: this.current() === c && r.body !== undefined && r.state.state === "confirmed" && !r.state.hold && !r.state.unresolved &&
        ledger.restored && !ledger.pending.some(write => write.records.includes(r.id)) };
  };
  readonly open = (generation: string, id: string) => {
    const c = this.connection(generation);
    const client = c.records, token = uuidv7(), { port1, port2 } = new MessageChannel();
    const release = serveRoomPort(client, id, port1);
    const presence = client.hello.features.includes("presence-v1");
    let off: (() => void) | undefined;
    const update = (state: State) => {
      if (!presence) return;
      if (!state) {
        if (off) {
          off(); off = undefined;
          if (c.isCurrent()) void client.presence.leave(id).catch(() => {});
        }
      } else if (this.current() === c) {
        if (off) client.presence.update(id, state);
        else {
          void client.presence.join(id, state).catch(() => {});
          off = client.presence.subscribe(id, peers => this.peers(token, peers));
        }
      }
    };
    const dispose = () => {
      if (!this.members.delete(token)) return;
      port1.removeEventListener("close", dispose);
      update(null);
      release();
    };
    this.members.set(token, { generation, presence: update, dispose });
    port1.addEventListener("close", dispose);
    return { port: port2, token, presence };
  };
  readonly presence = (token: string, state: State) => { this.members.get(token)?.presence(state); };
  retire(generation?: string) {
    if (this.restoring && this.restoring.generation !== generation) { this.restoring.off(); this.restoring = undefined; }
    for (const member of this.members.values()) if (member.generation !== generation) member.dispose();
  }
}
