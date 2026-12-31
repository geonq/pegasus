import { expect, test } from "@playwright/test";
import { watch } from "node:fs";
import { readFile } from "node:fs/promises";
import { encodeFrame, FrameReader } from "../../electron/runtime-worker-frames";
import { WorkerOutput } from "../../electron/runtime-worker-output";
import {
  callResult,
  nextMatching,
  record,
  send,
  sendCall,
  stateRevision,
  stop,
} from "../fixtures/runtime-worker-client";
import { createWorkerProfile } from "../fixtures/runtime-worker-profile";

const MAX = 1024 * 1024;

function heldOutput() {
  const written: Record<string, unknown>[] = [];
  let release: (() => void) | undefined;
  const reader = new FrameReader(MAX);
  const output = new WorkerOutput(
    (frame, done) => {
      for (const body of reader.push(frame))
        written.push(JSON.parse(body.toString("utf8")) as Record<string, unknown>);
      release = () => done();
    },
    MAX,
    1,
    () => undefined,
  );
  const drain = () => {
    while (release) {
      const next = release;
      release = undefined;
      next();
    }
  };
  return { output, written, drain };
}

const result = (id: number) => encodeFrame({ type: "result", id }, MAX);

test("while a write waits only the newest snapshot is kept and results keep their order", () => {
  const { output, written, drain } = heldOutput();
  output.send(result(0));
  output.event("state", { revision: 1 });
  output.send(result(1));
  output.event("selectedTranscript", { text: "old" });
  output.event("state", { revision: 2 });
  output.send(result(2));
  output.event("selectedTranscript", { text: "new" });
  drain();
  expect(written.map((message) => message.data ?? message.id)).toEqual([
    0,
    { revision: 2 },
    1,
    { text: "new" },
    2,
  ]);
});

test("a state older than one already offered is never written", () => {
  const { output, written, drain } = heldOutput();
  output.event("state", { revision: 5 });
  drain();
  output.event("state", { revision: 4 });
  drain();
  expect(written).toHaveLength(1);
});

test("a slow reader of the real worker gets every result and the newest state", async () => {
  const profile = await createWorkerProfile();
  try {
    const worker = await profile.start();
    sendCall(worker, 1, "subscribeState", {});
    await nextMatching(worker, (message) => message.type === "event");
    worker.child.stdout.pause();
    const titles = Array.from({ length: 12 }, (_, index) => `chat-${index}-${"x".repeat(40_000)}`);
    titles.forEach((title, index) =>
      sendCall(worker, 10 + index, "createSession", {
        workspaceId: profile.workspacePath,
        title,
      }),
    );
    await allPersisted(profile.profileDir, titles.length);
    worker.child.stdout.resume();
    send(worker, { type: "ping" });
    const seen: Record<string, unknown>[] = [];
    const results = () => seen.filter((e) => e.type === "result" && Number(e.id) >= 10).length;
    while (results() < titles.length || !seen.some((entry) => entry.type === "pong")) {
      seen.push(await worker.nextMessage());
    }
    expect(seen.filter((entry) => entry.type === "result" && entry.ok === false)).toEqual([]);
    const states = seen.filter((entry) => entry.event === "state").map((e) => record(e.data)!);
    const revisions = states.map((state) => state.revision as number);
    expect(revisions).toEqual([...revisions].sort((a, b) => a - b));
    const current = await callResult(worker, 30, "getState", {});
    let newest = states.at(-1)!;
    while ((newest.revision as number) < stateRevision(current.result)) {
      const message = await worker.nextMessage();
      if (message.event === "state") newest = record(message.data)!;
    }
    const workspaces = newest.workspaces as { sessions: unknown[] }[];
    expect(workspaces[0]!.sessions).toHaveLength(titles.length);
    await stop(worker);
  } finally {
    await profile.dispose();
  }
});

async function allPersisted(profileDir: string, count: number): Promise<void> {
  const saved = async () => {
    const text = await readFile(`${profileDir}/catalogs.json`, "utf8").catch(() => "");
    return Array.from({ length: count }, (_, index) => `chat-${index}-`).every((title) =>
      text.includes(title),
    );
  };
  await new Promise<void>((resolve, reject) => {
    const watcher = watch(profileDir, () => {
      check().catch(reject);
    });
    const timer = setTimeout(() => {
      watcher.close();
      reject(new Error("the worker stopped working while nobody read its output"));
    }, 20_000);
    const check = async () => {
      if (!(await saved())) return;
      clearTimeout(timer);
      watcher.close();
      resolve();
    };
    check().catch(reject);
  });
}
