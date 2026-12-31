import { expect, test } from "@playwright/test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  encodeFrame,
  encodeFrameWithFallback,
  FrameReader,
} from "../../electron/runtime-worker-frames";

const fixture = resolve(__dirname, "..", "fixtures", "run-runtime-worker.mjs");
const workerPath = resolve(__dirname, "..", "..", "electron", "runtime-worker.ts");
const leaseName = ".pi-gui-profile.lease";

function frame(message: unknown): Buffer {
  return encodeFrame(message, 32 * 1024 * 1024);
}

interface Worker {
  readonly child: ChildProcessWithoutNullStreams;
  readonly stderr: () => string;
  readonly messages: unknown[];
  nextMessage(timeoutMs?: number): Promise<Record<string, unknown>>;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function startWorker(args: readonly string[], agentDir: string): Worker {
  const child = spawn(process.execPath, [fixture, workerPath, ...args], {
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const reader = new FrameReader(32 * 1024 * 1024);
  const messages: Record<string, unknown>[] = [];
  const waiters: ((value: Record<string, unknown>) => void)[] = [];
  child.stdout.on("data", (chunk: Buffer) => {
    for (const body of reader.push(chunk)) {
      const parsed = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
      const waiter = waiters.shift();
      if (waiter) waiter(parsed);
      else messages.push(parsed);
    }
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  return {
    child,
    stderr: () => stderr,
    messages,
    nextMessage: (timeoutMs = 30_000) => {
      const queued = messages.shift();
      if (queued) return Promise.resolve(queued);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("timed out waiting for worker message")),
          timeoutMs,
        );
        waiters.push((value) => {
          clearTimeout(timer);
          resolve(value);
        });
      });
    },
    exited,
  };
}

function send(worker: Worker, message: unknown): void {
  worker.child.stdin.write(frame(message));
}

function sendCall(worker: Worker, id: number, method: string, params: unknown): void {
  send(worker, { v: 1, type: "call", id, method, params });
}

async function nextMatching(
  worker: Worker,
  matches: (message: Record<string, unknown>) => boolean,
  timeoutMs = 30_000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  const ignored: Record<string, unknown>[] = [];
  try {
    while (true) {
      let message: Record<string, unknown>;
      try {
        message = await worker.nextMessage(Math.max(1, deadline - Date.now()));
      } catch (error) {
        throw new Error(
          `timed out waiting for worker frame; ignored=${JSON.stringify(ignored)} stderr=${worker.stderr()}`,
          {
            cause: error,
          },
        );
      }
      if (matches(message)) return message;
      ignored.push(message);
    }
  } finally {
    for (let index = ignored.length - 1; index >= 0; index -= 1) {
      worker.messages.unshift(ignored[index]!);
    }
  }
}

async function stop(worker: Worker): Promise<void> {
  if (worker.child.exitCode !== null) return;
  send(worker, { type: "shutdown" });
  const result = await worker.exited;
  expect(result.code).toBe(0);
}

test("oversized worker messages are replaced by a small error frame", () => {
  const encoded = encodeFrameWithFallback(
    { type: "result", id: 7, ok: true, result: "x".repeat(500) },
    { type: "result", id: 7, ok: false, error: { message: "response too large" } },
    128,
  );
  const [body] = new FrameReader(128).push(encoded);
  expect(JSON.parse(body!.toString("utf8"))).toEqual({
    type: "result",
    id: 7,
    ok: false,
    error: { message: "response too large" },
  });
});

test("the worker refuses to start without an explicit profile folder", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-worker-no-profile-"));
  try {
    const agentDir = join(dir, "agent");
    const worker = startWorker(["--agent-dir", agentDir], agentDir);
    const result = await worker.exited;
    expect(result.code).toBe(1);
    expect(worker.stderr()).toMatch(/--profile <folder> is required/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the worker requires an explicit agent folder even when the environment has one", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-worker-no-agent-"));
  try {
    const profileDir = join(dir, "profile");
    const worker = startWorker(["--profile", profileDir], join(dir, "inherited-agent"));
    const result = await worker.exited;
    expect(result.code).toBe(1);
    expect(worker.stderr()).toMatch(/--agent-dir <folder> is required/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the worker takes over a dead profile owner, refuses a second worker and releases on shutdown", async () => {
  test.setTimeout(60_000);
  const dir = await mkdtemp(join(tmpdir(), "pi-worker-profile-"));
  const profileDir = join(dir, "profile");
  const agentDir = join(dir, "agent");
  const leasePath = join(profileDir, leaseName);
  const workers: Worker[] = [];
  try {
    await mkdir(profileDir, { recursive: true });
    await writeFile(
      leasePath,
      JSON.stringify({
        pid: 2_147_483_647,
        hostname: hostname(),
        startedAt: new Date(0).toISOString(),
        surface: "pi-gui",
        token: "dead-owner",
      }),
    );
    await utimes(leasePath, new Date(0), new Date(0));

    const first = startWorker(["--profile", profileDir, "--agent-dir", agentDir], agentDir);
    workers.push(first);
    send(first, { type: "hello" });
    const ready = await first.nextMessage();
    expect(ready).toMatchObject({ v: 1, type: "ready", pid: first.child.pid });
    sendCall(first, 1, "getState", {});
    expect(await first.nextMessage()).toMatchObject({
      type: "result",
      id: 1,
      ok: true,
      result: { workspaces: [] },
    });

    sendCall(first, 2, "subscribeState", {});
    expect(
      await nextMatching(first, (message) => message.type === "result" && message.id === 2),
    ).toMatchObject({
      ok: true,
      result: { subscribed: true },
    });
    expect(
      await nextMatching(first, (message) => message.type === "event" && message.event === "state"),
    ).toMatchObject({
      v: 1,
      data: expect.objectContaining({ workspaces: [] }),
    });

    sendCall(first, 3, "subscribeSelectedTranscript", {});
    expect(
      await nextMatching(first, (message) => message.type === "result" && message.id === 3),
    ).toMatchObject({
      ok: true,
      result: { subscribed: true },
    });
    expect(
      await nextMatching(
        first,
        (message) => message.type === "event" && message.event === "selectedTranscript",
      ),
    ).toMatchObject({ v: 1, data: null });

    sendCall(first, 4, "createSession", { workspaceId: "missing-workspace" });
    send(first, { type: "ping" });
    expect(await nextMatching(first, (message) => message.type === "pong")).toMatchObject({ v: 1 });
    expect(
      await nextMatching(first, (message) => message.type === "result" && message.id === 4),
    ).toMatchObject({
      ok: false,
      error: { message: "Unknown workspace: missing-workspace" },
    });
    expect(
      await nextMatching(
        first,
        (message) =>
          message.type === "event" &&
          message.event === "state" &&
          typeof message.data === "object" &&
          message.data !== null &&
          "lastError" in message.data &&
          message.data.lastError === "Unknown workspace: missing-workspace",
      ),
    ).toMatchObject({ v: 1 });

    sendCall(first, 5, "send", { sessionRef: {}, text: "hello" });
    expect(
      await nextMatching(first, (message) => message.type === "result" && message.id === 5),
    ).toMatchObject({
      ok: false,
      error: { message: "params.sessionRef.workspaceId must be a non-empty string" },
    });
    sendCall(first, 6, "stop", {
      sessionRef: { workspaceId: "missing-workspace", sessionId: "missing-session" },
    });
    expect(
      await nextMatching(first, (message) => message.type === "result" && message.id === 6),
    ).toMatchObject({
      ok: false,
      error: { message: "Session does not exist." },
    });

    const lease = JSON.parse(await readFile(leasePath, "utf8")) as { pid: number };
    expect(lease.pid).toBe(first.child.pid);

    const second = startWorker(["--profile", profileDir, "--agent-dir", agentDir], agentDir);
    workers.push(second);
    send(second, { type: "hello" });
    const secondExit = await second.exited;
    expect(secondExit.code, second.stderr()).toBe(1);
    expect(second.stderr()).toMatch(/is held by/);
    expect(second.messages).toEqual([]);

    send(first, { type: "ping" });
    expect(await nextMatching(first, (message) => message.type === "pong")).toMatchObject({
      v: 1,
    });

    await stop(first);
    await expect(readFile(leasePath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });

    const third = startWorker([`--profile=${profileDir}`, `--agent-dir=${agentDir}`], agentDir);
    workers.push(third);
    send(third, { type: "hello" });
    expect(await third.nextMessage()).toMatchObject({ v: 1, type: "ready", pid: third.child.pid });
    await stop(third);
  } finally {
    for (const worker of workers) {
      if (worker.child.exitCode === null) worker.child.kill();
    }
    await Promise.allSettled(workers.map((worker) => worker.exited));
    await rm(dir, { recursive: true, force: true });
  }
});
