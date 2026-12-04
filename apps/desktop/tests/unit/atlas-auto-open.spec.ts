import { mkdir, mkdtemp, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "@playwright/test";
import type { SessionDriverEvent, SessionRef } from "@pi-gui/session-driver";
import { watchAtlasRuns } from "../../electron/platform/files/atlas-auto-open";

const ref: SessionRef = { workspaceId: "ws", sessionId: "s1" };
const at = new Date().toISOString();
const running = {
  type: "sessionUpdated",
  sessionRef: ref,
  timestamp: at,
  snapshot: { status: "running" },
} as unknown as SessionDriverEvent;
const completed = {
  type: "runCompleted",
  sessionRef: ref,
  timestamp: at,
  snapshot: { status: "idle" },
} as unknown as SessionDriverEvent;
const idle = {
  type: "sessionUpdated",
  sessionRef: ref,
  timestamp: at,
  snapshot: { status: "idle" },
} as unknown as SessionDriverEvent;

async function harness() {
  const root = await mkdtemp(join(tmpdir(), "atlas-auto-open-"));
  let emit: (event: SessionDriverEvent) => void = () => {};
  const opened: string[] = [];
  const built: string[] = [];
  const rebuilt: string[] = [];
  const stop = watchAtlasRuns({
    subscribe: (listener) => {
      emit = listener;
      return () => {
        emit = () => {};
      };
    },
    workspacePath: (id) => (id === "ws" ? root : undefined),
    build: async (r) => {
      built.push(r);
      return join(r, ".atlas", "index.html");
    },
    openExternal: async (url) => {
      opened.push(url);
    },
    rebuilt: (id) => rebuilt.push(id),
  });
  // Lets the watcher's file reads and the build settle.
  const settle = () => new Promise((resolve) => setTimeout(resolve, 150));
  const run = async (during?: () => Promise<void>, end: SessionDriverEvent = completed) => {
    emit(running);
    await settle();
    emit(running);
    await during?.();
    emit(end);
    emit(idle);
    await settle();
  };
  return {
    root,
    opened,
    built,
    rebuilt,
    run,
    stop,
    settle,
    emit: (e: SessionDriverEvent) => emit(e),
  };
}

async function writeStory(root: string, ageSeconds = 0) {
  await mkdir(join(root, ".atlas"), { recursive: true });
  const file = join(root, ".atlas", "story.json");
  await writeFile(file, '{"project":{"name":"x"}}');
  const when = new Date(Date.now() - ageSeconds * 1000);
  await utimes(file, when, when);
}

test("a run that writes .atlas/story.json rebuilds the map and opens it once", async () => {
  const h = await harness();
  await h.run(() => writeStory(h.root));
  const index = join(h.root, ".atlas", "index.html");
  expect(h.built).toEqual([h.root]);
  expect(h.rebuilt).toEqual(["ws"]);
  expect(h.opened).toEqual([pathToFileURL(index).toString()]);

  // More status ticks after the run do not open it again.
  h.emit(idle);
  h.emit(completed);
  await h.settle();
  expect(h.opened).toHaveLength(1);
  h.stop();
});

test("a run that leaves the story alone opens nothing", async () => {
  const h = await harness();
  await writeStory(h.root, 600);
  await h.run();
  expect(h.built).toEqual([]);
  expect(h.opened).toEqual([]);
  h.stop();
});

test("story fragments in .atlas/story/ count, and a failed run still opens what it wrote", async () => {
  const h = await harness();
  await h.run(
    async () => {
      await mkdir(join(h.root, ".atlas", "story"), { recursive: true });
      await writeFile(join(h.root, ".atlas", "story", "core.json"), "{}");
    },
    { ...completed, type: "runFailed", error: { message: "x" } } as unknown as SessionDriverEvent,
  );
  expect(h.opened).toHaveLength(1);
  h.stop();
});

test("status updates without a run never open the map", async () => {
  const h = await harness();
  await writeStory(h.root);
  h.emit(idle);
  h.emit(completed);
  await h.settle();
  expect(h.opened).toEqual([]);
  h.stop();
});
