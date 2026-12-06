import { t } from "@lingui/core/macro";
// Conflicts and rejected writes: the local side is always kept as a separate
// copy before the remote side wins the original path, and a rejected write is
// acknowledged only once its exact bytes are proven preserved.
import { Notice, TFile } from "obsidian";
import { isRecoveryFile, RECOVERY_EXTENSION, RECOVERY_FOLDER } from "../recoveryFile";
import { conflictPath, reconcileDecision } from "./reconcile";
import { chooseRejectedWrite } from "./choosers";
import { isEditorBuffersDisagree, type default as NativeSync, type LocalFile, type Remote } from "./plugin";

export async function preserveConflict(sync: NativeSync, p: string, l: LocalFile, mutationId?: string) {
  const key = JSON.stringify([p, l.hash]);
  const remotes = await sync.remoteAll();
  const prior = sync.data.conflictCopies?.[key];
  const sourceKind = sync.kindOf(p) === "record" ? "record" : "file";
  let kind = prior?.kind ?? sourceKind;
  let copy = prior?.copy;
  let remote = copy ? remotes.get(copy) : undefined;
  const local = copy ? await sync.local(copy) : undefined;
  // Reuse only an exact copy. Never overwrite a subsequent user edit or an
  // unrelated occupied remote path. Optimistic bytes are not confirmation.
  if (!copy || (local && local.hash !== l.hash) || (remote && (remote.kind !== kind || remote.hash !== l.hash))) {
    // Local/remote existence checks cannot reserve a name on another device,
    // so tag new names with this vault's id: two devices never pick the same one.
    // A path-only rule or the preserved frontmatter can assign a type, even
    // when the winning remote record is gone. Use the collection's definitions
    // from this snapshot instead of inferring a type from the winning text.
    const recoverRecord = sourceKind === "record" && [...remotes.values()].some(
      item => item.kind === "resource" && item.path.startsWith(`${sync.layout.typesFolder}/`),
    );
    kind = recoverRecord ? "file" : sourceKind;
    const device = sync.data.vaultId.slice(0, 6), stamp = new Date();
    let n = 0; // "<device>", then "<device> 2", "<device> 3", ...
    do {
      copy = conflictPath(p, stamp, ` ${device}${n++ ? ` ${n}` : ""}`);
      if (recoverRecord) copy = `${RECOVERY_FOLDER}/${copy}.${RECOVERY_EXTENSION}`;
    } while (await sync.local(copy) || await sync.host.exists(sync.host.join(sync.root, copy)) || remotes.has(copy));
    remote = undefined;
  }
  if (isRecoveryFile(copy)) {
    const copyKind = sync.kindOf(copy);
    const excluded = copyKind === "excluded" || sync.leftOut(copy, "file", l.bytes.length);
    if (excluded || copyKind !== "file") throw Object.assign(new Error("Recovery attachment cannot sync at this path"), {
      code: "invalid_request", reason: excluded ? "excluded" : "not_a_file_path",
    });
  }
  (sync.data.conflictCopies ??= {})[key] = { path: p, hash: l.hash, copy, kind };
  if (mutationId)
    (sync.data.handledRejections ??= {})[mutationId] = { path: p, hash: l.hash, kind, copy };
  await sync.persist(); // before local IO and remote publication, not only CAS rejections
  await sync.put(copy, l.bytes, copy === prior?.copy ? local?.hash : undefined);
  if (remote && remote.confirmed !== true)
    throw Object.assign(new Error("Conflict copy awaiting confirmation; local state retained"), { code: "outcome_unknown" });
  // A crash after confirmation but before replacing the original must not
  // publish another conflict item. Otherwise retry the same saved copy path.
  if (!remote) await sync.push(copy, l);
  else sync.remember(copy, remote, l.hash);
  if (mutationId) {
    sync.data.handledRejections![mutationId].handled = true; await sync.persist();
  }
  if (isRecoveryFile(copy)) {
    const notice = new Notice(t`Both versions kept`, 15000);
    notice.messageEl.createDiv({ text: p });
    const target = copy;
    notice.messageEl.createEl("button", { text: t`Open conflict copy` }).onclick = () => {
      const file = sync.app.vault.getAbstractFileByPath(target);
      if (file instanceof TFile) void sync.app.workspace.getLeaf(true).openFile(file);
    };
  }
  return copy;
}
export async function keepConflictCopies(sync: NativeSync, copyPath: string) {
  let ran = false;
  await sync.enqueue(async () => {
    ran = true;
    await sync.assertMirror();
    const remotes = await sync.remoteAll();
    for (const [key, copy] of Object.entries(sync.data.conflictCopies ?? {})) if (copy.copy === copyPath) {
      const remote = remotes.get(copy.copy), local = await sync.local(copy.copy);
      const original = remotes.get(copy.path), current = await sync.local(copy.path);
      // After a person edits the preserved file, its synced journal entry
      // identifies the current revision. A rejection still awaiting proof
      // of the preserved bytes must keep its original evidence.
      const syncedEdit = reconcileDecision(sync.data.paths[copy.copy], local?.hash, remote) === "none"
        && !Object.values(sync.data.handledRejections ?? {}).some(h => h.copy === copy.copy && !h.handled);
      if (!local || remote?.confirmed !== true || local.hash !== remote.hash || (local.hash !== copy.hash && !syncedEdit)
        || !sync.data.paths[copy.path] || original?.confirmed !== true || !current || original.hash !== current.hash) {
        new Notice(t`mdbase: both files must finish syncing before keeping them.`); return;
      }
      delete sync.data.conflictCopies![key];
    }
    await sync.persist(); sync.setStatus(sync.statusText, sync.statusKind);
  });
  if (!ran) throw new Error("Mirror stopped");
}
// User-reviewed escape hatch for rejections the plugin cannot prove it preserved.
// The user picks one entry; nothing is discarded automatically.
export async function discardRejected(sync: NativeSync) {
  const entries: { mutationId: string; records: string[]; code: string }[] = await sync.call("rejectedWrites");
  if (!entries.length) { new Notice(t`mdbase: no rejected writes`); return; }
  const label = (e: typeof entries[number]) => {
    const p = Object.entries(sync.data.paths).find(([, k]) => e.records.includes(k.id))?.[0] ?? "unknown path";
    return `${p} — ${e.code} — ${e.mutationId}`;
  };
  const discard = (entry: typeof entries[number]) => {
    void sync.enqueue(async () => {
      const ok = await sync.call("acknowledge", entry.mutationId);
      delete sync.data.handledRejections?.[entry.mutationId]; await sync.persist();
      sync.log(`rejected write discarded by user: mutationId=${entry.mutationId} problem=${entry.code} ok=${ok}`);
      new Notice(ok ? t`mdbase: rejected write discarded` : t`mdbase: discard failed`);
    }).catch(error => sync.fail("discard rejected", error));
  };
  chooseRejectedWrite(sync.app, entries, label, discard);
}
export async function acknowledgeHandled(sync: NativeSync, explicit = false, remotes?: Map<string, Remote>) {
  if (!explicit && !Object.keys(sync.data.handledRejections ?? {}).length) return;
  const entries: { mutationId: string; records: string[]; code: string }[] = await sync.call("rejectedWrites");
  remotes ??= await sync.remoteAll();
  for (const e of entries) {
    const h = sync.data.handledRejections?.[e.mutationId];
    const source = [...remotes.values()].find(r => e.records.includes(r.id));
    const p = h?.path ?? source?.path ?? Object.entries(sync.data.paths).find(([, k]) => e.records.includes(k.id))?.[0] ?? "unknown";
    if (explicit) sync.log(`rejected write: mutationId=${e.mutationId} path=${JSON.stringify(p)} problem=${e.code}`);
    const copy = h?.copy ? remotes.get(h.copy) : undefined;
    let local: LocalFile | undefined;
    try { local = h?.copy ? await sync.local(h.copy) : undefined; }
    catch (err: unknown) { if (!isEditorBuffersDisagree(err)) throw err; continue; }
    // No path/name heuristic can prove which bytes a legacy CAS refused.
    // Only our journal binds this mutation to the exact preserved bytes.
    if (!h || (!h.handled && !(copy && copy.kind === h.kind && copy.confirmed === true && copy.hash === h.hash && local?.hash === h.hash))) {
      if (explicit) sync.log(`rejected write retained: mutationId=${e.mutationId}; preservation unproven`);
      continue;
    }
    h.handled = true; await sync.persist(); // survives an acknowledgement failure/crash
    if (await sync.call("acknowledge", e.mutationId)) {
      sync.log(`handled rejection acknowledged: mutationId=${e.mutationId} path=${JSON.stringify(h.path)} problem=${e.code}`);
      delete sync.data.handledRejections![e.mutationId]; await sync.persist();
    }
  }
  // If a crash happened after SDK acknowledgement but before sync-state.json commit,
  // repeating acknowledgement is harmless; never touch an unrelated entry.
  for (const [id, h] of Object.entries(sync.data.handledRejections ?? {})) {
    if (h.handled && !entries.some(e => e.mutationId === id) && await sync.call("acknowledge", id)) {
      delete sync.data.handledRejections![id]; await sync.persist();
    }
  }
}
export async function conflict(sync: NativeSync, p: string, l: LocalFile | undefined, r?: Remote, rejected?: { mutationId: string; local: LocalFile }) {
  // Preserve local first (including a unique suffix if the minute is reused).
  // If publication fails the local conflict copy survives and retries at startup.
  const copies: string[] = [];
  if (rejected) copies.push(await sync.preserveConflict(p, rejected.local, rejected.mutationId));
  if (l && l.hash !== rejected?.local.hash) copies.push(await sync.preserveConflict(p, l));
  if (r) await sync.pull(p, r, l?.hash); else await sync.removeLocal(p, l?.hash);
  for (const [key, copy] of Object.entries(sync.data.conflictCopies ?? {})) {
    if (copy.path !== p) continue;
    if (!r || !isRecoveryFile(copy.copy)) delete sync.data.conflictCopies![key];
    else if (copies.includes(copy.copy)) copy.awaitingReview = true;
  }
  await sync.persist();
  sync.log("conflict: local preserved as a new conflict item; remote wins original path");
  if (!copies.some(isRecoveryFile)) new Notice(t`mdbase: conflict preserved in a separate file; remote version kept at original path.`);
}
