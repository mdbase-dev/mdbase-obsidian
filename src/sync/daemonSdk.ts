// Keep the daemon link lazy while allowing the bundler to drop unused SDK exports.
import { wire, type MdbaseClient } from "@mdbase-dev/sdk/thin-client";
import type { FenceEntry } from "./editorFence";

export { connect, loadOrCreateClientKey, localLinkConnector } from "@mdbase-dev/sdk/thin-client";

// reportFence() retries an old snapshot on the next session, even after our
// open listener sends the replacement. Only report on the current session.
export async function reportFence(client: MdbaseClient, open: FenceEntry[]): Promise<void> {
  await client.call("fence_report", wire.fenceReport.enc({ open }), { retry: false });
}
