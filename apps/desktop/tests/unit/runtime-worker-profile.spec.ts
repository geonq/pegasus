import { expect, test } from "@playwright/test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { FrameReader } from "../../electron/runtime-worker-frames";

const fixture = resolve(__dirname, "..", "fixtures", "run-runtime-worker.mjs");
const workerPath = resolve(__dirname, "..", "..", "electron", "runtime-worker.ts");
const leaseName = ".pi-gui-profile.lease";

function frame(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, body]);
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

async function stop(worker: Worker): Promise<void> {
  if (worker.child.exitCode !== null) return;
  send(worker, { type: "shutdown" });
  const result = await worker.exited;
  expect(result.code).toBe(0);
}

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

    sendCall(first, 2, "createSession", { workspaceId: "missing-workspace" });
    send(first, { type: "ping" });
    const concurrentReplies = await Promise.all([first.nextMessage(), first.nextMessage()]);
    expect(concurrentReplies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ v: 1, type: "pong" }),
        expect.objectContaining({
          type: "result",
          id: 2,
          ok: false,
          error: { message: "Unknown workspace: missing-workspace" },
        }),
      ]),
    );

    sendCall(first, 3, "send", { sessionRef: {}, text: "hello" });
    expect(await first.nextMessage()).toMatchObject({
      type: "result",
      id: 3,
      ok: false,
      error: { message: "params.sessionRef.workspaceId must be a non-empty string" },
    });
    sendCall(first, 4, "stop", {
      sessionRef: { workspaceId: "missing-workspace", sessionId: "missing-session" },
    });
    expect(await first.nextMessage()).toMatchObject({
      type: "result",
      id: 4,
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
    expect(await first.nextMessage()).toMatchObject({ v: 1, type: "pong" });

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
