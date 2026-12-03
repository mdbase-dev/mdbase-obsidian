// Keep the daemon link lazy while allowing the bundler to drop unused SDK exports.
import { wire, type MdbaseClient } from "@mdbase-dev/sdk/thin-client";
import type { FenceEntry } from "./editorFence";

export { connect, loadOrCreateClientKey, localLinkConnector } from "@mdbase-dev/sdk/thin-client";

// SDK workaround: reportFence() can replay an old snapshot after the new session's
// opening report. Remove when the vendored SDK's reportFence no longer retries;
// then call client.reportFence directly.
export async function reportFence(client: MdbaseClient, open: FenceEntry[]): Promise<void> {
  await client.call("fence_report", wire.fenceReport.enc({ open }), { retry: false });
}
