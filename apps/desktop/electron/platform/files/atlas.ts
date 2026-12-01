import type { HostClient } from "@pi-gui/host-protocol";
import { sharedHost } from "@pi-gui/host-protocol/shared";

/**
 * The project map is built by the Rust host (crates/pegasus-host/src/atlas): a deterministic scan of
 * the folder, no AI. Returns the written `.atlas/index.html`.
 */
export async function buildAtlas(root: string): Promise<string> {
  const client: HostClient | undefined = await sharedHost(true);
  if (!client) throw new Error("The Pegasus host is not running, so the map cannot be built.");
  return (await client.call("atlas.build", { root })).index;
}
