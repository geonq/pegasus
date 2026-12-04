import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { sessionKey, type SessionDriverEvent } from "@pi-gui/session-driver";

export interface AtlasAutoOpenDeps {
  readonly subscribe: (listener: (event: SessionDriverEvent) => void) => () => void;
  readonly workspacePath: (workspaceId: string) => string | undefined;
  /** Builds the map and returns the written `.atlas/index.html`. */
  readonly build: (root: string) => Promise<string>;
  readonly openExternal: (url: string) => Promise<void>;
  /** Tells open side panels to show the rebuilt map. */
  readonly rebuilt: (workspaceId: string) => void;
}

/** Newest modification time of the map's story (`story.json` and `story/*.json`), 0 when none. */
async function storyTime(root: string): Promise<number> {
  const atlas = join(root, ".atlas");
  const files = [join(atlas, "story.json")];
  const parts = await readdir(join(atlas, "story")).catch(() => []);
  for (const name of parts) if (name.endsWith(".json")) files.push(join(atlas, "story", name));
  const times = await Promise.all(
    files.map((f) =>
      stat(f).then(
        (s) => s.mtimeMs,
        () => 0,
      ),
    ),
  );
  return Math.max(0, ...times);
}

/**
 * The Atlas workflow in a chat (the Describe prompt, or an agent following the Atlas skill) ends
 * by writing `.atlas/story.json`. When a run in a workspace changed that story, Pegasus rebuilds
 * the map and opens it in the browser once, so it never depends on the model remembering to. The
 * story's time when the run started is the baseline: plain panel opens and rebuilds never write
 * the story, and a run that did not touch it opens nothing.
 */
export function watchAtlasRuns(deps: AtlasAutoOpenDeps): () => void {
  const baseline = new Map<string, Promise<number>>();
  const finish = async (workspaceId: string, root: string, before: Promise<number>) => {
    if ((await storyTime(root)) <= (await before)) return;
    const index = await deps.build(root);
    deps.rebuilt(workspaceId);
    await deps.openExternal(pathToFileURL(index).toString());
  };
  return deps.subscribe((event) => {
    const key = sessionKey(event.sessionRef);
    const root = deps.workspacePath(event.sessionRef.workspaceId);
    if (!root) return;
    const running = event.type === "sessionUpdated" && event.snapshot.status === "running";
    if (running) {
      if (!baseline.has(key)) baseline.set(key, storyTime(root));
      return;
    }
    // A stopped run ends with a non-running update alone; completion and failure come first.
    const ended =
      event.type === "runCompleted" ||
      event.type === "runFailed" ||
      event.type === "sessionUpdated";
    const before = baseline.get(key);
    if (!ended || !before) return;
    baseline.delete(key);
    finish(event.sessionRef.workspaceId, root, before).catch((error: unknown) => {
      console.error("[atlas] could not rebuild or open the map after a run", error);
    });
  });
}
