import { t } from "@lingui/core/macro";
import type { ConflictEntry, ConflictValue, Hold, MdbaseClient, MdbaseSync, SyncStatus } from "@mdbase-dev/sdk/thin-client";
import { hexToBytes } from "@noble/hashes/utils.js";
import {
  collectionIdFrom,
  desktopModules,
  findBinary,
  MdbaseCli,
  MdbaseError,
  readLinkFiles,
  vaultCollection,
  type CollectionStatus,
  type DaemonStatus,
  type HoldSummary,
} from "./daemon";
import { folderHost } from "./ownership";
import type NativeSync from "./native/plugin";
import type { DirectFailure, MergePrompt, NativeView, SyncTotals } from "./native/plugin";
import type { ActivityEntry, CollectionInclusion, DeviceFilter } from "./native/device";
import type { NoteRooms } from "./noteRooms";
import { EditorFence, supportsFileRooms, type WorkspaceLike } from "./editorFence";

export type SyncKind = "cloud" | "private";
export type HoldChoice = "keep_mine" | "take_theirs" | "keep_both" | "delete";

/** A file mdbase kept instead of overwriting, waiting for a decision. */
export interface HeldFile {
  id: string;
  path: string;
  reason: string;
  hasTheirs: boolean;
  mine: string | null;
  theirs: string | null;
}

/**
 * An edit made on two devices at once that mdbase settled on its own (it kept
 * one side). Shown so a person can check it, and for a property, switch.
 */
export interface MergedChange {
  entry: ConflictEntry;
  /** The note's path in the collection, or "" while unknown. */
  path: string;
  kind: ConflictEntry["conflict"]["kind"];
  field: string | null;
  kept: string;
  lost: string;
  /** The other side's property value, when it can be chosen instead. */
  lostValue: unknown;
}

export type DaemonState = "checking" | "daemon_status_unknown" | "not_installed" | "not_running" | "running" | "error";
export type LinkState = "off" | "connecting" | "open" | "declined" | "failed";

export interface PendingApproval {
  device: string;
  name: string;
}

export interface SyncSnapshot {
  direct?: {
    text: string;
    statusKind?: "busy" | "problem";
    phase: {
      kind: string; sync?: Pick<MdbaseSync, "state" | "connection" | "pending" | "health" | "live" | "holds" | "conflicts"> & { installing?: boolean }; problem?: unknown;
      collections?: NativeSync["phase"]["collections"];
      /** A Private collection waiting for its key: how the account unlocks it. */
      unlock?: { mode: "password" | "strict" | "none"; unlocking: boolean; name: string | null } | null;
      /** Still starting after the plugin stopped waiting: offer Restart sync. */
      stalled?: boolean;
      /** `blocked`: who holds this folder, and whether Set up sync here is offered. */
      owner?: "desktop" | "obsidian" | "unknown" | "unreadable" | "copied";
      takeover?: boolean;
      /** The Connect page listing the apps that can use this collection. */
      manageAccess?: string | null;
    };
    /** This vault is bound to a collection (it has synced, or is about to). */
    bound?: boolean;
    /** Paths that didn't sync, and why. Everything else is in sync. */
    failures?: DirectFailure[];
    conflicts?: NativeView["conflicts"];
    /** Waiting for the user before combining a vault and collection that both have notes. */
    merge?: MergePrompt | null;
    /** What sync did here, most recent first. */
    activity?: ActivityEntry[];
    lastSynced?: number | null;
    totals?: SyncTotals | null;
    device?: DeviceFilter;
    inclusion?: CollectionInclusion | null;
  };
  daemon: DaemonState;
  /** The last failure reaching mdbase, for `daemon: "error"`. */
  error: MdbaseError | null;
  status: DaemonStatus | null;
  /** This vault's collection, if it has one. */
  collection: CollectionStatus | null;
  /** The collection's folder inside the vault ("" for the whole vault). */
  prefix: string;
  /** Live sync state over the link, newer than `collection.sync` while open. */
  live: SyncStatus | null;
  link: LinkState;
  holds: HeldFile[];
  approvals: PendingApproval[];
  /** Edits settled automatically that a person may want to check (needs the link). */
  merged: MergedChange[];
  /** The sign-in page while a sign-in waits for approval in the browser. */
  signingIn: string | null;
  /** What is being done right now, e.g. "Turning on sync". */
  busy: string | null;
}

export interface SyncHost {
  /** Absolute vault folder, or null on mobile. */
  vaultPath(): string | null;
  /** Names of visible entries at the vault's top level. */
  vaultTopLevel(): string[];
  workspace(): WorkspaceLike;
  binaryOverride(): string;
  createNative?(changed: (text: string, phase: unknown, view?: NativeView) => void, collection?: string): Promise<NativeSync>;
  appVersion: string;
  openUrl(url: string): void;
}

const isMdbaseError = (error: unknown): error is { code: string; reason?: string; message: string; authored?: boolean } =>
  typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string";

function holdText(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/**
 * Sync through the mdbase desktop app. Setup runs through its `mdbase` tool;
 * status, held files and the editor fence run over the SDK's localhost link.
 * One instance per vault; views subscribe to its snapshot.
 */
export class SyncController {
  native: NativeSync | null = null;
  private lastDesktopCollection?: string;
  readonly cli: MdbaseCli;
  private snapshotValue: SyncSnapshot = {
    daemon: "checking", error: null, status: null, collection: null, prefix: "", live: null,
    link: "off", holds: [], approvals: [], merged: [], signingIn: null, busy: null,
  };
  private readonly listeners = new Set<() => void>();
  private timer: number | null = null;
  private stopped = true;
  private refreshing: Promise<void> | null = null;
  private client: MdbaseClient | null = null;
  private clientFor: string | null = null;
  private linkAttempt = 0;
  private clientStops: (() => void)[] = [];
  private rooms?: NoteRooms;
  private reporting?: { admit: boolean };
  private saveReport: number | undefined;
  private reportOpenNotes: ((admit: boolean) => Promise<void>) | null = null;
  private fenceTimer: number | null = null;
  private signInDeadline = 0;
  /** An SDK host being torn down; no new one starts until it has let go. */
  private releasing: Promise<void> | null = null;

  constructor(private readonly host: SyncHost, readonly mobile: boolean, private readonly loadDaemonSdk = () => import("./daemonSdk")) {
    this.cli = new MdbaseCli(() => (this.mobile ? null : findBinary(host.binaryOverride())));
  }

  get snapshot(): SyncSnapshot {
    return this.snapshotValue;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private set(patch: Partial<SyncSnapshot>): void {
    this.snapshotValue = { ...this.snapshotValue, ...patch };
    for (const listener of this.listeners) listener();
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    void this.refresh();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
    // The SDK host first: nothing else may keep it (and its port and Worker) alive.
    try { void this.dropNative(); } finally { this.closeLink(); }
  }

  /** Stop the SDK host, if any; a new one waits until it has let go. */
  private dropNative(): Promise<void> {
    const native = this.native;
    if (!native) return Promise.resolve();
    this.native = null;
    const releasing = releaseNative(native, this.mobile).finally(() => { if (this.releasing === releasing) this.releasing = null; });
    this.releasing = releasing;
    return releasing;
  }

  /**
   * What a page reload does for a web app: take the SDK host down completely
   * (its iframe, and with it the SDK's Worker, locks and storage handles, and
   * its loopback server) and build a fresh one. The journal is saved and the
   * ownership marker kept, exactly as across a plugin reload; the new host
   * starts only once the old one has let go, so one vault never has two.
   */
  async restartNative(): Promise<void> {
    const old = this.native;
    if (!old || this.releasing) return;
    this.set({ direct: { text: t`Restarting sync`, phase: { kind: "starting" } }, error: null });
    await this.dropNative();
    if (this.stopped) return;
    await this.refresh();
    // A check already running when the old host went may not have started the new one.
    if (!this.native) await this.refresh();
  }

  /**
   * Set up sync here, after the person chose to: the folder's previous owner
   * looks like an earlier install of this plugin. Then a fresh host claims it.
   */
  async takeOver(): Promise<void> {
    const native = this.native;
    if (!native || native.phase.kind !== "blocked" || !native.phase.takeover) return;
    // The new host does it: the blocked one has already let go of its storage.
    // Settings copied from another vault: start afresh, then claim the folder as usual.
    this.takeOverFrom = { marker: native.blockedMarker, fresh: native.phase.owner === "copied" };
    try { await this.restartNative(); } finally { this.takeOverFrom = null; }
  }
  private takeOverFrom: { marker: string | null; fresh?: boolean } | null = null;

  /**
   * Start over from a stop. When the SDK's Worker is gone (it can't sign out),
   * restart the host first and sign out on the fresh one, as a page reload
   * then Start over would. Throws, so the person sees it, if it can't finish.
   */
  startOverSettleMs = 15_000;
  async startOver(): Promise<void> {
    const native = this.native;
    if (!native?.canStartOver) return;
    if (!native.workerGone) return native.startOver();
    await this.restartNative();
    const fresh = await this.whenStartOverReady(60_000);
    if (!fresh) throw new MdbaseError("internal", t`Sync didn't restart in time, so Start over didn't run. Choose Restart sync, then Start over.`, undefined, true);
    if (fresh.phase.kind === "signed_out") return;
    if (!fresh.canStartOver) throw new MdbaseError("internal", t`Sync restarted, but Start over couldn't run yet. Try Start over again.`, undefined, true);
    await fresh.startOver();
  }

  /**
   * The fresh host once Start over can run on it (signed out, or stopped with
   * nothing bound), or null if it never started. A fresh host first resumes the
   * sign-in left waiting in the browser and only then stops again (seen on
   * production, 1.3 to 1.7 s later), so a started host that isn't ready yet
   * gets `settleMs` to get there before it is returned as it is.
   */
  private async whenStartOverReady(timeoutMs: number, settleMs = this.startOverSettleMs): Promise<NativeSync | null> {
    const until = Date.now() + timeoutMs;
    let started: number | null = null;
    while (!this.stopped && Date.now() < until) {
      const native = this.native;
      if (native && native.phase.kind !== "starting") {
        if (native.phase.kind === "signed_out" || native.canStartOver) return native;
        started ??= Date.now();
        if (Date.now() - started >= settleMs) return native;
      }
      await new Promise((resolve) => window.setTimeout(resolve, 250));
    }
    return null;
  }

  /** Check mdbase now; coalesces with a check already running. */
  refresh(): Promise<void> {
    this.refreshing ??= this.check().finally(() => {
      this.refreshing = null;
      this.schedule();
    });
    return this.refreshing;
  }

  private schedule(): void {
    if (this.stopped) return;
    if (this.timer !== null) window.clearTimeout(this.timer);
    const s = this.snapshotValue;
    const fast = s.signingIn || s.busy || (s.collection && s.collection.state !== "ready" && s.collection.state !== "paused");
    const delay = s.direct ? 2_000 : fast ? 2_000 : s.link === "open" ? 30_000 : 10_000;
    this.timer = window.setTimeout(() => void this.refresh(), delay);
  }

  private async check(): Promise<void> {
    const vaultPath = this.host.vaultPath();
    let daemonHosted = false;
    if ((vaultPath || this.mobile) && this.host.createNative) {
      try {
        let marker: unknown = null;
        if (!this.mobile && vaultPath) {
          const { fs, path } = desktopModules();
          try { marker = JSON.parse(fs.readFileSync(path.join(vaultPath, ".mdbase/host.json"), "utf8")); }
          catch (e) {
            if ((e as { code?: string }).code !== "ENOENT") {
              console.warn("mdbase: could not read vault ownership marker", e);
              throw new MdbaseError("internal", t`Sync can't tell whether another app is already syncing this vault, so it's waiting. Your notes here are untouched.`, undefined, true);
            }
          }
        }
        const owner = folderHost(marker);
        if (owner === "wait") throw new MdbaseError("internal", t`Another app is already syncing this vault. Turn sync off there first. Your notes here are untouched.`, undefined, true);
        if (owner === "plugin") {
          this.closeLink();
          // A host being torn down still holds the port and the SDK's storage.
          if (!this.native && this.releasing) await this.releasing;
          if (!this.native && !this.stopped) {
            this.set({ direct: { text: t`Starting sync`, phase: { kind: "starting" } }, daemon: "running", error: null });
            const native: NativeSync = await this.host.createNative((text, phase, view) => {
              // A host already replaced or stopped says nothing more.
              if (this.native !== native) return;
              this.set({ direct: { text, statusKind: view?.statusKind, phase: phase as NonNullable<SyncSnapshot["direct"]>["phase"], failures: view?.failures ?? [], conflicts: view?.conflicts ?? [], merge: view?.merge ?? null, activity: view?.activity, lastSynced: view?.lastSynced, totals: view?.totals, device: view?.device, inclusion: view?.inclusion, bound: view?.bound } });
            }, this.lastDesktopCollection);
            if (this.stopped || this.native) { native.unload(); return; }
            if (this.takeOverFrom) { native.takeOverFrom = this.takeOverFrom; this.takeOverFrom = null; }
            this.native = native;
            native.load();
          }
          return;
        }
        daemonHosted = true;
        const id = (marker as { collection_id?: string }).collection_id;
        if (id) this.lastDesktopCollection = id;
        void this.dropNative();
        this.set({ direct: undefined });
      } catch (error) {
        void this.dropNative();
        this.closeLink();
        const e = error instanceof MdbaseError ? error : localStartupError(error);
        if (!e.authored) console.warn("mdbase: could not start sync", error);
        this.set({ direct: undefined, daemon: "error", error: e });
        return;
      }
    }
    let status: DaemonStatus;
    try {
      status = await this.cli.status();
    } catch (error) {
      const e = error instanceof MdbaseError ? error : new MdbaseError("internal", error instanceof Error ? error.message : String(error));
      // A busy daemon (say, taking in thousands of changes) can answer slowly; the open link still reports live.
      if (e.code === "timeout" && this.snapshotValue.link === "open") return;
      const daemon: DaemonState = e.reason === "not_installed" ? "not_installed"
        : e.reason === "daemon_not_running" || e.code === "unavailable" && !e.authored && /not running/i.test(e.message) ? "not_running" : "error";
      this.closeLink();
      // Keep the last known collection: the vault still syncs once mdbase is back.
      this.set({ daemon: daemonHosted ? "daemon_status_unknown" : daemon, error: e, status: null, live: null, holds: [], approvals: [] });
      return;
    }
    const found = vaultPath ? vaultCollection(status, vaultPath) : null;
    const signingIn = this.snapshotValue.signingIn;
    let signInPatch: Partial<SyncSnapshot> = {};
    if (signingIn) {
      if (status.account.signed_in && !status.account.pairing) signInPatch = { signingIn: null };
      else if (status.account.last_error && !status.account.pairing) signInPatch = { signingIn: null, error: new MdbaseError("unauthenticated", status.account.last_error, "sign_in_failed") };
      else if (Date.now() > this.signInDeadline) signInPatch = { signingIn: null };
    }
    const collection = found?.collection ?? null;
    let holds = this.snapshotValue.holds;
    if (!collection) holds = [];
    else if (this.snapshotValue.link !== "open") holds = await this.cliHolds(collection);
    const approvals = collection?.notices.some((n) => n.code === "devices_waiting_for_approval")
      ? await this.pendingApprovals(collection.id) : [];
    this.set({ daemon: daemonHosted && !found ? "daemon_status_unknown" : "running", error: signInPatch.error ?? null, status, collection, prefix: found?.prefix ?? "", holds, approvals, ...signInPatch });
    // Keep the link through transitional states; only a stopped collection drops it.
    if (collection && collection.mode !== "local" && collection.state !== "failed" && collection.state !== "unavailable") void this.ensureLink(collection, found?.prefix ?? "");
    else this.closeLink();
  }

  private async cliHolds(collection: CollectionStatus): Promise<HeldFile[]> {
    if (!(collection.sync?.holds)) return [];
    try {
      const result = await this.cli.run<HoldSummary[] | { holds: HoldSummary[] }>(["holds", collection.id]);
      const list = Array.isArray(result) ? result : result.holds ?? [];
      return list.map((h) => ({ id: h.id, path: h.path, reason: h.reason, hasTheirs: h.has_theirs, mine: null, theirs: null }));
    } catch {
      return this.snapshotValue.holds;
    }
  }

  private async pendingApprovals(collection: string): Promise<PendingApproval[]> {
    try {
      const result = await this.cli.run<unknown>(["device", "pending", collection]);
      const list = Array.isArray(result) ? result : (result as { devices?: unknown[] }).devices ?? [];
      return list.flatMap((entry) => {
        const d = entry as { device?: string; device_id?: string; id?: string; name?: string };
        const device = d.device ?? d.device_id ?? d.id;
        return device ? [{ device, name: d.name ?? t`A new device` }] : [];
      });
    } catch {
      return [];
    }
  }

  // ----- The localhost link -----

  private async ensureLink(collection: CollectionStatus, prefix: string): Promise<void> {
    if (this.clientFor === collection.id) return;
    if (this.snapshotValue.link === "declined" && this.clientFor === null) return;
    this.closeLink();
    const attempt = this.linkAttempt;
    this.clientFor = collection.id;
    this.set({ link: "connecting" });
    try {
      const sdk = await this.loadDaemonSdk();
      const staticKey = await sdk.loadOrCreateClientKey("mdbase-obsidian");
      const connector = sdk.localLinkConnector({
        collection: collection.id,
        localOnly: collection.mode === "local",
        staticKey,
        webSocket: (url: string) => new WebSocket(url),
        link: async () => {
          const files = await readLinkFiles();
          return { port: files.port, token: hexToBytes(files.token), device: files.device, noisePublicKey: hexToBytes(files.noisePk) };
        },
      });
      const client = await sdk.connect({
        connector,
        app: { name: "mdbase for Obsidian", version: this.host.appVersion },
        features: ["fence", "room-file-v1"],
        reconnect: { minDelayMs: 1_000, maxDelayMs: 30_000 },
      });
      if (attempt !== this.linkAttempt || this.stopped) {
        client.close();
        return;
      }
      const fence = new EditorFence(this.host.workspace(), prefix);
      this.client = client;
      let connection = 0;
      this.reportOpenNotes = async admit => {
        const issuedOn = connection;
        // The latest answer supplies the evidence. It also carries any
        // admission requested by a previous report that it overtook.
        const report = { admit: admit || this.reporting?.admit === true };
        this.reporting = report;
        const current = () => this.client === client && this.reporting === report && client.link === "open";
        this.rooms?.viewsChanged();
        const entries = fence.report();
        try { await client.reportFence(entries); }
        catch (error) {
          if (this.client === client && issuedOn === connection) {
            this.reporting = undefined;
            this.rooms?.reported([]);
          }
          throw error;
        }
        if (!current()) return;
        if (!supportsFileRooms(client)) { this.reporting = undefined; return; }
        if (!this.rooms) {
          const { NoteRooms } = await import("./noteRooms");
          if (!current()) return;
          const ledger = client.ledger;
          let restored = ledger.getSnapshot().restored;
          this.clientStops.push(ledger.subscribe(() => {
            const ready = ledger.getSnapshot().restored;
            if (supportsFileRooms(this.client)) this.reportFenceSoon(ready && !restored);
            restored = ready;
          }));
          this.rooms = new NoteRooms(client, fence, () => {
            for (const listener of this.listeners) listener();
          }, () => { if (this.client === client && supportsFileRooms(client)) this.reportFenceSoon(false); });
        }
        this.reporting = undefined;
        this.rooms.reported(entries, report.admit);
      };
      client.offerFence(async (request) => {
        if (client.link !== "open" || this.client !== client)
          throw new Error("The editor fence is unavailable");
        return fence.apply(request);
      });
      const onLink = (state: MdbaseClient["link"]) => {
        if (this.client !== client) return;
        this.clearSaveReport();
        connection++;
        this.reporting = undefined;
        if (!supportsFileRooms(client)) this.rooms?.reported([]);
        this.set({ link: state === "open" ? "open" : state === "reconnecting" ? "connecting" : "failed" });
        if (state === "open") void this.reportFence();
      };
      this.clientStops.push(
        client.onLink(onLink),
        client.onStatus((live) => {
          const previous = this.snapshotValue.live;
          if (previous && live.confirmedThrough > previous.confirmedThrough && supportsFileRooms(this.client)) this.reportFenceSoon();
          this.set({ live });
        }),
        client.onHolds((holds) => this.set({ holds: holds.map(heldFile) })),
        client.onConflicts((entries) => void this.showMerged(client, entries)),
      );
      onLink(client.link); // onLink only subscribes to later transitions.
      void client.listConflicts().then((entries) => this.showMerged(client, entries), () => undefined);
    } catch (error) {
      if (attempt !== this.linkAttempt) return;
      this.clientFor = null;
      // The daemon asks one app at a time; another request's prompt is still open.
      const waiting = isMdbaseError(error) && !error.authored && /waiting for confirmation/i.test(error.message);
      const declined = !waiting && isMdbaseError(error) && error.reason === "link_not_approved";
      if (!waiting) console.warn("mdbase: could not link to the mdbase app", error);
      // Anything but a refusal retries at the next check.
      this.set({ link: declined ? "declined" : waiting ? "connecting" : "failed" });
    }
  }

  /** Ask again after the person declined or closed the confirmation. */
  async linkAgain(): Promise<void> {
    this.set({ link: "off" });
    const { collection, prefix } = this.snapshotValue;
    if (collection) await this.ensureLink(collection, prefix);
  }

  private closeLink(): void {
    this.linkAttempt++;
    this.reporting = undefined;
    this.clearFenceTimer();
    this.clearSaveReport();
    const client = this.client;
    this.client = null;
    this.rooms?.stop();
    this.rooms = undefined;
    for (const stop of this.clientStops.splice(0)) stop();
    client?.close();
    this.clientFor = null;
    this.reportOpenNotes = null;
    if (this.snapshotValue.link !== "off" && this.snapshotValue.link !== "declined") this.set({ link: "off", live: null, merged: [] });
  }

  private clearSaveReport(): void {
    window.clearTimeout(this.saveReport);
    this.saveReport = undefined;
  }

  private clearFenceTimer(): void {
    if (this.fenceTimer !== null) window.clearTimeout(this.fenceTimer);
    this.fenceTimer = null;
  }

  /** The record ID of a note open at this vault path, when the desktop app holds it. */
  openNoteId(path: string): string | undefined {
    return this.client?.link === "open" ? this.rooms?.noteId(path) : undefined;
  }

  /** Where the desktop app has this note in the vault now. null: deleted, or
   * outside this vault's collection. undefined: unknown for now. */
  async notePath(id: string): Promise<string | null | undefined> {
    const client = this.client;
    if (!client || client.link !== "open") return undefined;
    const record = await client.find(id);
    if (this.client !== client) return undefined;
    if (!record) return null;
    const { prefix } = this.snapshotValue;
    return prefix ? `${prefix}/${record.path}` : record.path;
  }

  isLiveNote(view: unknown): boolean {
    return this.rooms?.isLive(view) || this.native?.ownedRooms?.notes.isLive(view) || false;
  }

  roomViewsChanged(): void {
    this.rooms?.viewsChanged();
    this.native?.ownedRooms?.viewsChanged();
  }

  reportDelete(file: { path: string }): void {
    this.reporting = undefined;
    this.rooms?.viewsChanged(file);
    this.native?.ownedRooms?.viewsChanged(file);
    if (supportsFileRooms(this.client)) this.reportFenceSoon();
  }

  reportRename(file?: { path: string }, oldPath?: string): void {
    this.reporting = undefined;
    if (file) this.rooms?.viewsChanged(file, oldPath);
    this.native?.ownedRooms?.viewsChanged(file, oldPath);
    if (supportsFileRooms(this.client)) void this.reportFence();
  }

  afterSave(): void {
    this.native?.ownedRooms?.refresh();
    if (!supportsFileRooms(this.client)) { this.reportFenceSoon(); return; }
    // modify can fire inside Obsidian's save. Sample after its dirty/saving
    // flags settle, even if continuous typing keeps postponing the debounce.
    if (this.saveReport === undefined) this.saveReport = window.setTimeout(() => {
      this.saveReport = undefined;
      void this.reportFence();
    }, 300);
  }

  private async reportFence(admit = true): Promise<void> {
    this.clearFenceTimer();
    if (this.client?.link !== "open" || !this.reportOpenNotes) return;
    try {
      await this.reportOpenNotes(admit);
    } catch (error) {
      console.warn("mdbase: could not report open notes", error);
    }
  }

  /** Call when open notes, or their unsaved state, may have changed. */
  reportFenceSoon(admit = true): void {
    // A leave needs a fresh claim report. Only an independent change can
    // start another join, so preserve any report already scheduled for one.
    if (this.client?.link !== "open" || (!admit && this.fenceTimer !== null)) return;
    this.clearFenceTimer();
    this.fenceTimer = window.setTimeout(() => void this.reportFence(admit), 300);
  }

  private readonly paths = new Map<string, string>();
  /** Notes whose held versions the person just chose between. */
  private readonly decided = new Set<string>();

  private async showMerged(client: MdbaseClient, entries: ConflictEntry[]): Promise<void> {
    // Choosing a held version also records the conflict it settled; the person
    // already decided, so don't ask again.
    const already = entries.filter((entry) => this.decided.has(entry.conflict.id));
    for (const entry of already) void client.dismissConflict(entry).catch((error: unknown) => console.warn("mdbase: could not dismiss a decided conflict", error));
    entries = entries.filter((entry) => !this.decided.has(entry.conflict.id));
    const merged = await Promise.all(entries.map(async (entry): Promise<MergedChange> => {
      const id = entry.conflict.id;
      if (!this.paths.has(id)) {
        try { this.paths.set(id, (await client.get(id)).path); } catch { /* deleted or unknown: no path */ }
      }
      const text = (value: ConflictValue | undefined): string => {
        if (!value) return "";
        if (value.form === "text") return value.text;
        if (value.form === "value") return JSON.stringify(value.value);
        return value.form === "deleted" ? "(deleted)" : "(a file)";
      };
      const lost = entry.conflict.lost;
      return {
        entry, path: this.paths.get(id) ?? "", kind: entry.conflict.kind, field: entry.conflict.field ?? null,
        kept: text(entry.conflict.kept), lost: text(lost),
        lostValue: lost.form === "value" ? lost.value : undefined,
      };
    }));
    if (this.client === client) this.set({ merged });
  }

  /** Accept what mdbase kept. */
  dismissMerged(change: MergedChange): Promise<void> {
    return this.act(t`Saving your choice`, async () => {
      if (!this.client) throw new MdbaseError("unavailable", t`Obsidian isn't linked to mdbase right now.`, undefined, true);
      await this.client.dismissConflict(change.entry);
      this.set({ merged: this.snapshotValue.merged.filter((m) => m !== change) });
    });
  }

  /** Use the other device's value for a property instead. */
  useOtherValue(change: MergedChange): Promise<void> {
    return this.act(t`Saving your choice`, async () => {
      if (!this.client || change.field === null) throw new MdbaseError("unavailable", t`Obsidian isn't linked to mdbase right now.`, undefined, true);
      await this.client.resolveConflict(change.entry, change.field, change.lostValue as never);
      this.set({ merged: this.snapshotValue.merged.filter((m) => m !== change) });
    });
  }

  // ----- Actions -----

  private async act<T>(label: string, action: () => Promise<T>): Promise<T> {
    this.set({ busy: label, error: null });
    try {
      return await action();
    } finally {
      this.set({ busy: null });
      await this.refresh();
    }
  }

  startApp(): Promise<void> {
    return this.act(t`Starting mdbase`, async () => {
      await this.cli.run(["daemon", "start"], { timeoutMs: 60_000 });
    });
  }

  async signIn(): Promise<void> {
    const result = await this.act(t`Opening sign-in`, () => this.cli.run<{ verification_uri?: string }>(["account", "sign-in"]));
    if (!result.verification_uri) throw new MdbaseError("internal", t`mdbase didn't return a sign-in page.`, undefined, true);
    this.signInDeadline = Date.now() + 10 * 60_000;
    this.set({ signingIn: result.verification_uri });
    this.host.openUrl(result.verification_uri);
    this.schedule();
  }

  cancelSignIn(): void {
    this.set({ signingIn: null });
  }

  signOut(): Promise<void> {
    return this.act(t`Signing out`, async () => {
      await this.cli.run(["account", "sign-out"], { yes: true });
    });
  }

  /** Make this vault a collection and sync it. */
  setUp(kind: SyncKind, name: string): Promise<void> {
    const vault = this.host.vaultPath();
    if (!vault) return Promise.reject(new MdbaseError("unavailable", t`Sync needs Obsidian for desktop.`, undefined, true));
    return this.act(t`Turning on sync`, async () => {
      let collection = this.snapshotValue.collection;
      if (!collection) {
        collection = await this.cli.run<CollectionStatus>(["collection", "add", vault, "--name", name.trim() || "Notes"], { yes: true });
      }
      if (collection.mode === "local") await this.enable(await this.serving(collection.id), kind);
    });
  }

  /** A newly added collection opens first; sync can be turned on once it serves. */
  private async serving(id: string): Promise<string> {
    for (let i = 0; i < 60; i++) {
      const status = await this.cli.status();
      const state = status.collections.find((c) => c.id === id)?.state;
      if (state === "ready") return id;
      if (state === "failed" || state === "unavailable") break;
      await new Promise((resolve) => window.setTimeout(resolve, 500));
    }
    return id; // let `sync enable` report why
  }

  private async enable(id: string, kind: SyncKind): Promise<void> {
    await this.cli.run(["sync", "enable", id, "--mode", kind === "private" ? "private" : "cloud-copy"], { yes: true, timeoutMs: 180_000 });
  }

  /**
   * Bring a collection from the account into this vault. An empty vault becomes
   * the collection; otherwise it goes into a new folder named `folder`.
   * Returns the folder used ("" for the vault itself).
   */
  join(pasted: string, folder: string): Promise<string> {
    const vault = this.host.vaultPath();
    const id = collectionIdFrom(pasted);
    if (!vault) return Promise.reject(new MdbaseError("unavailable", t`Sync needs Obsidian for desktop.`, undefined, true));
    if (!id) return Promise.reject(new MdbaseError("invalid_request", t`That doesn't look like a collection link or ID.`, "bad_id", true));
    return this.act(t`Adding the collection`, async () => {
      const { fs, path } = desktopModules();
      const intoVault = this.host.vaultTopLevel().length === 0;
      const tryJoin = async (target: string) => {
        try {
          await this.joinInto(id, target);
          return true;
        } catch (error) {
          if (isMdbaseError(error) && error.reason === "folder_not_empty") return false;
          throw error;
        }
      };
      if (intoVault && await tryJoin(vault)) return "";
      const name = safeFolderName(folder);
      const target = path.join(vault, name);
      if (fs.existsSync(target) && fs.readdirSync(target).length) {
        throw new MdbaseError("invalid_request", t`The folder "${name}" already has files. Choose another name.`, "folder_not_empty", true);
      }
      fs.mkdirSync(target, { recursive: true });
      try {
        await this.joinInto(id, target);
      } catch (error) {
        try { fs.rmdirSync(target); } catch { /* keep a folder that gained files */ }
        throw error;
      }
      return name;
    });
  }

  /** Join as a cloud copy; a private collection asks for the private join instead. */
  private async joinInto(id: string, target: string): Promise<void> {
    try {
      await this.cli.run(["collection", "join", id, target], { yes: true, timeoutMs: 180_000 });
    } catch (error) {
      // A private collection has no cloud copy to join from ("not_current_cloud_copy").
      if (!isMdbaseError(error) || error.authored || !/private|e2e|end.to.end|not_current_cloud_copy/i.test(`${error.reason ?? ""} ${error.message}`)) throw error;
      await this.cli.run(["collection", "join", id, target, "--private"], { yes: true, timeoutMs: 180_000 });
    }
  }

  /** Stop syncing this vault on this computer. Files stay; other devices are unaffected. */
  disconnect(): Promise<void> {
    const collection = this.snapshotValue.collection;
    if (!collection) return Promise.resolve();
    return this.act(t`Disconnecting`, async () => {
      this.closeLink();
      await this.cli.run(["collection", "remove", collection.id], { yes: true });
    });
  }

  resolve(hold: HeldFile, choice: HoldChoice): Promise<void> {
    const collection = this.snapshotValue.collection;
    if (!collection) return Promise.resolve();
    return this.act(t`Saving your choice`, async () => {
      this.decided.add(hold.id);
      if (this.client && this.snapshotValue.link === "open") await this.client.resolveHold(hold.id, choice);
      else await this.cli.run(["resolve", collection.id, hold.id, choice], { yes: true });
      this.set({ holds: this.snapshotValue.holds.filter((h) => h.id !== hold.id) });
    });
  }

  approve(device: string, code: string): Promise<void> {
    const collection = this.snapshotValue.collection;
    if (!collection) return Promise.resolve();
    return this.act(t`Approving the device`, async () => {
      await this.cli.run(["device", "approve", collection.id, device, "--code", code.replace(/\s+/g, "")], { yes: true, timeoutMs: 60_000 });
    });
  }

  reject(device: string): Promise<void> {
    const collection = this.snapshotValue.collection;
    if (!collection) return Promise.resolve();
    return this.act(t`Declining the device`, async () => {
      await this.cli.run(["device", "reject", collection.id, device], { yes: true });
    });
  }
}

/**
 * Unload a host and wait until it has let go of its port. Unloading never waits
 * for the SDK: a broken SDK can't stop gracefully, and removing its page is what
 * stops it (the SDK's own pagehide path). Bounded, so a restart never hangs.
 */
async function releaseNative(native: NativeSync, waitForIo: boolean): Promise<void> {
  try { native.unload(); } catch (error) { console.warn("mdbase: stopping the sync host failed", error); }
  if (waitForIo) { await native.released; return; }
  let timer: number | undefined;
  await Promise.race([
    native.released ?? Promise.resolve(),
    new Promise<void>((resolve) => { timer = window.setTimeout(resolve, 5_000); }),
  ]);
  window.clearTimeout(timer);
}

function localStartupError(error: unknown): MdbaseError {
  const authored = typeof error === "object" && error !== null && (error as { authored?: unknown }).authored === true;
  const message = error instanceof Error
    ? error.message
    : typeof error === "object" && error !== null && typeof (error as { message?: unknown }).message === "string"
      ? (error as { message: string }).message
      : String(error);
  return new MdbaseError("internal", message, undefined, authored);
}

function heldFile(hold: Hold): HeldFile {
  return { id: hold.id, path: hold.path, reason: hold.reason, hasTheirs: hold.theirs !== undefined, mine: holdText(hold.mine), theirs: holdText(hold.theirs) };
}

/** A folder name safe on every desktop OS. */
export function safeFolderName(value: string): string {
  const cleaned = value.replace(/[\\/:*?"<>|]/g, " ").replace(/\s+/g, " ").trim().replace(/^\.+/, "");
  return cleaned || "mdbase";
}
