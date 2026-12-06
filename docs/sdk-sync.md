# Vault sync ownership

Obsidian uses one Sync destination. On desktop, the folder's `.mdbase/host.json`
selects its owner:

- `host: "daemon"`: use the existing authenticated desktop connection, including
  editor fences and held-file decisions. An unreachable desktop or an old
  heartbeat never grants permission to start another replica.
- No marker: start the plugin's native SDK host and publish an Obsidian marker
  before mirroring. An existing Obsidian marker must match this vault's journal.
- Unreadable or unknown markers: stop and wait; never remove somebody else's
  marker automatically.

The plugin's private `sync-state.json` sits alongside its existing `data.json`
settings, not in the mirrored namespace. It stores a vault UUID, fixed loopback
port, collection binding, per-path identity/revision/hash, preservation journals
and upload identities. Copying that file to another vault or computer is refused.
SDK installation, locks, grants, Worker and OPFS use the stable vault namespace.
On desktop the SDK manifest declares a native application with a numeric IPv4 loopback
homepage and callback. The iframe gets a memory-only capability URL; unauthorised
HTML requests are refused. Only its owning window receives the private RPC port.

A manual **Sync now** reconciles the vault against the SDK replica. Before
reporting an empty pass as up to date, the sync iframe makes an uncached,
time-limited request to the active Connect service's health endpoint. This
catches a disconnect before the replica's status changes.

## Recovery and conflicts

Startup watches before scanning, then reconciles disk, saved baselines and the
current replica. An offline change is never replaced just because remote changed.
In a collection with type definitions, the remote version keeps the original
path. The local record's exact bytes sync as an attachment under
`mdbase recovery/<original folder>/name (conflict YYYY-MM-DD HHMM device).md.mdbase-conflict`.
Obsidian opens the attachment in its Markdown view. The notice names the original
and opens the copy, and Sync links to both versions while they await review.
If the device or collection excludes recovery attachments, the original local
edit waits for resolution. Collections without types keep ordinary sibling notes. Preservation intent precedes local IO and remote publication, and recovery
reuses a confirmed copy rather than generating another one. The whole `.mdbase/`,
Obsidian configuration directory, `.trash/` and `.git/` are excluded.

A remote rename onto an unsynced local file first preserves and confirms that
file as a conflict copy, then renames the incoming note without overwriting it.
The Sync tab lists the two paths under **Conflicts**, with actions to open each
and **Keep both** to acknowledge the copy without deleting either file. Native
preservation journals were not previously exposed by the desktop-app conflict
list; this list shows them directly, without inventing a server conflict.
If the destination is tracked, the incoming move waits while the rest of the
batch vacates it. A follow-up pass retries automatically; a persistent collision
is a per-path failure, not a stopped mirror. Waiting for Obsidian's file index,
or an IO failure during a remote rename, is also isolated to those paths.
Non-conflict refusals while pairing a local rename are per-path failures too;
unchanged refused moves wait for changed input or an explicit retry.
Ownership, stopped-mirror and ambiguous-snapshot barriers remain pass-wide.

Attachment uploads save exact recovery bytes and transfer/mutation identities
before sending. A 180-second RPC timeout retries with those same identities;
the iframe joins the existing operation rather than starting another write.
After restart, the journal resumes the same transfer before reconciling newer
local bytes. Unknown record-write outcomes without preservation proof stay
blocked rather than being blindly resubmitted.

Attachment downloads use one outstanding pull RPC, with at most 4 MiB of owned,
transferred bytes per reply. Provisional bytes go to a private staging file.
Successful SDK-verified EOF and the expected SHA-256 are both required before
atomic publication; failure removes staging and leaves the vault file untouched.

## Moving ownership

To continue in desktop, choose **Move to mdbase app** in Sync (under Advanced). Obsidian stops
admitting sends, finishes admitted work, scans once more, waits for confirmed
receipts with pending/holds/unresolved all zero, stops the SDK and only then
removes its own marker. If any step fails it retains ownership and recovery
state. Avoid editing during this transfer. Then add the existing folder to
mdbase using the **same collection**; ordinary enrollment/approval still applies.
Until then Sync and the status bar say **Moved to mdbase app**, in a neutral tone,
with that next step. When desktop publishes its marker, Obsidian connects to
desktop automatically.

After desktop gracefully stops/pause/removal and releases its marker and OS lock,
Obsidian resumes its SDK host and reconciles before sending. A leftover desktop
marker after a crash is deliberately not overridden. A plugin marker
(`host: "obsidian"`) that isn't this host's is offered for takeover only when it
looks like an earlier install of this plugin: its heartbeat is older than
`MARKER_STALE_MS` (10 minutes; a running host beats every 5 s, a hidden window
about once a minute, and a file-sync service usually carries the file within a
few minutes), or, on desktop, its pid is this Obsidian process (an uninstalled
or reloaded instance). A pid from another device means nothing, so a marker
carried in by a file-sync service is judged by its heartbeat alone. Even then
nothing happens until the person chooses **Set up sync here**: a phone
suspended in the background looks just as stale. The click re-reads the marker
and refuses if it changed since it was offered, saves a new `markerSince`,
writes this host's marker and restarts the host, which claims as usual. The
desktop app's marker, a live plugin marker and an unknown host's marker are
never replaced. A host that loses its marker this way pauses, as before; it
never writes back. When the vault isn't set up to sync here (no collection,
nothing synced), a blocked startup says so only in the Sync tab, without a
notice. The inherited OS-lock probe currently
uses Linux `flock`; other systems fail closed if a desktop lock file exists.

## Mobile host

`EngineHost` separates vault IO, hashes, lock probes, device identity, download
staging, and engine-page transport from the shared reconciliation and RPC code.
`DesktopHost` retains Node IO, loopback hosting, the saved port, hostname, and
flock checks. `MobileHost` uses `app.vault.adapter`, Web Crypto SHA-256 for file
bytes, and no hostname or flock. A leftover desktop lock or foreign/unreadable
ownership marker is refused; mobile never takes over a desktop-owned folder.

The engine runs in a blob iframe with a resource-directory base URL. Android's
resource HTML has a sandbox CSP, so it cannot itself be the iframe document.
The SDK's `worker` factory constructs a module Worker from the exact packaged
Worker bytes in a blob, without rewriting imports or replacing `Worker`. The
SDK still receives the original Worker URL and verifies native assets against
its own pins. `urlSelection: false` leaves Obsidian's URL alone; the journal's
collection is restored through `select`.

Android declares the manifest with `homepage: "http://localhost/"` and a
same-origin callback, omitting `platform: "native"`. This registers separately
from the desktop application's numeric-loopback manifest. Every mobile vault
uses its persisted UUID as `applicationNamespace`; a resource-path location
binding refuses a journal copied to another vault. The origin's storage is
shared with other vaults and plugins, not an encryption or security boundary.

Journal writes are awaited before covered IO or remote sends and serialized
through adapter temporary-file/rename operations. Restart waits for queued
journal IO to finish before starting another host. Download chunks append to a
private staging file; EOF and Web Crypto digest verification precede publication.
The adapter API provides no atomic compare-and-swap with other plugins or
external filesystem writers; device tests must exercise concurrent edits and
rename-over-existing semantics. Digest verification reads the completed staged
file into memory; large-attachment memory behavior needs device qualification.

iOS is untested. A `capacitor://localhost` origin currently fails closed before
extracting assets, writing a marker or starting the SDK; the Sync tab says sync
isn't available on iPhone and iPad yet, without a notice. Enabling it needs qualification of blob
origin/message routing, secure module Workers, OPFS synchronous access handles,
resource fetches and SDK/Connect origin admission, plus lifecycle and storage
tests on WKWebView. No Android-specific filesystem API is used.

## Signing in

**Sign in** opens the approval page in the system browser; the SDK runs with a
sign-in opener, so no browser user gesture is needed inside the iframe. When an
approval isn't finished (cancelled, closed, refused, say at a collection limit),
the SDK reports a problem with `action: "sign_in"` and Sync offers **Sign in
again**, which calls the same SDK `signIn()`. The SDK itself renews the expired
or refused approval window, keeping the original installation and account.

Because that renewal keeps the account first chosen, signing in again as a
different account can't continue. While no collection is bound and nothing is
waiting to be sent (no synced paths, cursor, uploads, pending paths or
preservation journals), Sync also offers **Start over**. It calls the SDK's
`signOut()` without `discard`, which erases only this vault's SDK sign-in data
(installation, keys) and refuses by itself if writes are unsent. The plugin's
journal and its own marker are kept; no other marker is ever removed. Once a
collection is bound, Start over is not offered. The same check offers
**Cancel sign-in** while a first sign-in waits in the browser (`authorizing`
with nothing bound), so a sign-in that can't finish (refused for another
account, say) can be dropped at once rather than when the request expires.
The status bar shows **Finish sign-in** meanwhile.

Start over and Sign out report the SDK's `signOutResult`. The SDK signs this
device out even when mdbase can't be reached; `server: "incomplete"` gets a
notice that the device is still listed under the account (remove it under
Apps on the mdbase website), and `local: "incomplete"` a notice that some
sign-in data stayed.

While a vault that already has a collection waits for approval in the browser
(the SDK's `authorizing` phase with a bound collection), Sync and the status bar
say **Waiting for approval** and offer **Open approval page**, which calls
`signIn()` again. The SDK carries no refusal reason, so none is shown.

Other SDK problem actions: `approve` offers **Request access again** (for a
named collection); `retry`, `check_connection`, `wait`, `resolve_outcome` and
unknown actions offer **Try again**, which calls the SDK's `start()`. If the SDK
then reports the same stop, Sync says "Tried again, but sync still can't
continue." `set_up`, `update_app`, `free_space`, `contact_support` and `none`
offer no button, and the message says what to do.

`choose_collection` (collection deleted, access removed, unavailable) offers
**Choose another collection**, plus **Try again** unless the collection was
deleted. A deleted collection also offers **Sign out** directly. Releasing a
collection clears its journal entries and the collection ID in the marker. The
vault keeps its ownership timestamp and device choices. The SDK's
`chooseAnother()` lists the collections. Files are not touched. The next
collection is not picked automatically, even when it is the only one, and its
first pass compares every file afresh: identical files are remembered, differing
ones get a conflict copy, and a collection that already has notes asks first.
If there are no other approved collections, **Add a collection** opens approval.

A vault already released by 0.6.1 can have an Obsidian marker without an
ownership timestamp. After updating, open Sync and choose **Set up sync here**
to reclaim it. When Obsidian has restarted in another process, this action
becomes available once the old heartbeat is more than ten minutes old.

## Sign out

Once synced, **Sign out** sits under **Advanced** in Sync, and in the collection
chooser. It waits for the job queue, then calls the SDK's `signOut()` without
`discard`; while the SDK holds unsent changes it refuses with
`sign_out_pending_writes` and nothing changes here. On success the vault is
released exactly as for Choose another collection, so signing in again, with
any account, starts from the collection chooser. Notes stay in the vault.

## Restart sync

`reload`, and any problem whose code starts with `application_worker_`, offer
**Restart sync** instead. The SDK's application Worker quarantines itself on
those codes: it neither stops nor answers, every later call fails, and `stop()`
throws. A web app recovers by reloading the page; Restart sync does the same.
It unloads the SDK host without waiting for the SDK. Removing the iframe ends its
document, which runs the SDK's own pagehide path and releases its Worker, Web
Locks, BroadcastChannels and OPFS handles. Then it builds a new host.

Teardown runs every step even if an earlier one throws: timers, a final journal
write, the RPC port, the iframe, then the loopback server with all of its open
connections. Pending RPCs are rejected. After unload the old host never writes
`sync-state.json` again, and its late messages and status callbacks are
ignored. The new host starts only once the old server has closed (at most 5 s),
and it retries its saved port for up to 2 s, so it keeps the same origin and
SDK storage. The journal and the ownership marker are kept throughout, as across
a plugin reload. An unload while the host is still starting leaves no iframe or
listener behind.

When the Worker is gone, **Start over** first restarts sync, waits up to 60 s
for the new host, and then signs out there. A new host first resumes the sign-in
left waiting in the browser and may stop again a second or two later, so Start
over gives it up to 15 s to reach a state it can sign out from. If that can't
finish, Sync shows why.

A fresh host resumes an unfinished sign-in, so Restart sync alone does not get
past a sign-in that is itself broken: on production (SDK beta.173) it stopped
again each time until the approval page was cancelled or expired. While nothing
is bound and nothing has synced, Sync therefore says "Sign-in stopped working"
and makes Start over the primary button, with Restart sync beside it. Connect
PR 1412 fixes the two SDK faults behind that stop; this stays as the way out of
any later one.

If the SDK stays in `starting` for 30 s, Sync and the status bar say "Sync
hasn't started" and offer Restart sync.

## Private collections

The app declaration asks for the optional `offline.replica` capability. When the
server has Private app devices switched on, the sign-in page in mdbase offers,
per collection, to let this device keep that collection's key. A Private
collection is listed in the plugin only if that was allowed. The SDK lists only
the collections this installation may open, so the plugin can't tell whether an
account has Private collections it can't open. It therefore shows no hint about
them, before or after sign-in: most accounts have none. Once the SDK reports a
count of such collections, the Sync tab can say "2 private collections aren't
shown because this device doesn't have their key" with a way to add it.

- With its key, a Private collection syncs like any other.
- Without it, Sync shows **Locked** and an unlock form for the encryption
  password or recovery key.
- When access is removed in mdbase, sync stops and the notes stay as they are.
  **Request access again** reopens the approval page.

Needs SDK 0.1.0-beta.173 or later. On a server with the switch off, Private
collections are not offered and nothing else changes.

## Build

`npm run build` builds against the vendored production SDK. The native asset
packer refuses an SDK that is not packaged for the environment being built, and
checks the native WASM files and SQLite initializer against the SDK's pins. The SDK pins the
official OPFS proxy but never loads it, and the published package leaves it out;
the packer embeds it only when the supplied package has it.

Both hosts read the same Z85-encoded gzip assets from `main.js`. Each entry
records its compressed byte length so the decoder can discard the final word's
zero padding. Desktop uses Node gunzip and caches the result in memory. Mobile
uses `DecompressionStream` and writes the extracted files into the plugin's
private `sync-engine/` directory on each open. Sync excludes this directory
from mirrored paths.
The normal 5 MiB raw/gzip mobile budget remains unchanged.

To build against an authenticated LAB or staging SDK package:

```sh
npm ci
node esbuild.config.mjs production --lab --native-sdk /absolute/path/to/sdk/package
node esbuild.config.mjs production --staging --native-sdk /absolute/path/to/sdk/package
```

Do not publish a LAB or staging build.

The packer typechecks the engine page against the supplied package, not just
the installed production SDK. An authenticated package can still have an
incompatible public API: older SDKs take `watchChanges(cursor, callback)` and
positional record includes, while this plugin uses `watchChanges(callback,
{ cursor })` and read-options objects. Such packages are refused before
bundling; build a matching SDK source revision with authenticated environment
inputs instead of adding runtime signature detection or changing readiness.

Unit tests exercise real vault IO for concurrent edits, renames, deletes,
conflict-publication recovery, upload recovery, ownership transitions and fixed
ports. The 50 MiB download test transfers actual MessagePort replies and checks
one outstanding pull and 4 MiB maximum reply size. Verification-error and digest
mismatch tests prove the existing vault bytes remain unchanged.

### Live notes when the plugin syncs the vault

Opening a saved Markdown note in Source mode or Live Preview can join its body to a live room. The status bar shows **Live note** in the bound pane. Peers see that pane’s selection. Edits in another pane of the same note reach the room when Obsidian replays them into the bound pane. Frontmatter continues to sync through the vault mirror.

When the pane closes, the plugin saves the editor and asks the room to checkpoint. If the file still contains the body last shown and the checkpoint covered it, the file can take the current confirmed text, including later peer typing. A rename, deletion or open choice ends the binding. A lost connection ends the live binding. If the saved file and confirmed record agreed at that point, the note simply catches up with later peer edits. If the file held unconfirmed live typing and others kept editing, the mirror keeps a copy when the two versions diverge. The note can join again once it is clean and confirmed. If the room could not finish its checkpoint and a peer still holds the same unsaved typing, a file capture followed by the peer’s checkpoint can repeat that typing (ADR 0015 §10).
