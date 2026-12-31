import { expect, test } from "@playwright/test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { JsonCatalogStore } from "@pi-gui/catalogs/node";
import { writePersistedUiState } from "../../electron/persistence/app-store-persistence";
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

const PROVIDER_AUTH_ENV_VARS = new Set([
  "ANTHROPIC_OAUTH_TOKEN",
  "AWS_PROFILE",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_GATEWAY_ID",
]);

function startWorker(args: readonly string[], agentDir: string): Worker {
  const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir };
  for (const key of Object.keys(env)) {
    if (key.endsWith("_API_KEY") || PROVIDER_AUTH_ENV_VARS.has(key)) delete env[key];
  }
  delete env.PI_APP_REAL_AUTH;
  delete env.PI_APP_REAL_AUTH_SOURCE_DIR;
  const child = spawn(process.execPath, [fixture, workerPath, ...args], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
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

async function callResult(
  worker: Worker,
  id: number,
  method: string,
  params: unknown,
): Promise<Record<string, unknown>> {
  sendCall(worker, id, method, params);
  return nextMatching(worker, (message) => message.type === "result" && message.id === id);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function transcriptContains(
  message: Record<string, unknown>,
  sessionRef: { workspaceId: string; sessionId: string },
  text: string,
): boolean {
  const data = record(message.data);
  const transcript = Array.isArray(data?.transcript) ? JSON.stringify(data.transcript) : undefined;
  return (
    message.type === "event" &&
    message.event === "selectedTranscript" &&
    data?.workspaceId === sessionRef.workspaceId &&
    data.sessionId === sessionRef.sessionId &&
    transcript?.includes(text) === true
  );
}

function transcriptShowsSendFailure(
  message: Record<string, unknown>,
  sessionRef: { workspaceId: string; sessionId: string },
  failureText: string,
): boolean {
  const data = record(message.data);
  const transcript = Array.isArray(data?.transcript) ? data.transcript.map(record) : [];
  return (
    message.type === "event" &&
    message.event === "selectedTranscript" &&
    data?.workspaceId === sessionRef.workspaceId &&
    data.sessionId === sessionRef.sessionId &&
    transcript.some(
      (item) =>
        item?.kind === "activity" &&
        item.tone === "error" &&
        typeof item.label === "string" &&
        item.label.includes(failureText),
    )
  );
}

function stateRevision(stateValue: unknown): number {
  const state = record(stateValue);
  if (typeof state?.revision !== "number") throw new Error("worker state has no revision");
  return state.revision;
}

function sessionConfigInState(
  stateValue: unknown,
  sessionRef: { workspaceId: string; sessionId: string },
): Record<string, unknown> | undefined {
  const state = record(stateValue);
  if (!Array.isArray(state?.workspaces)) return undefined;
  const workspace = state.workspaces
    .map(record)
    .find((entry) => entry?.id === sessionRef.workspaceId);
  const session = Array.isArray(workspace?.sessions)
    ? workspace.sessions.map(record).find((entry) => entry?.id === sessionRef.sessionId)
    : undefined;
  return record(session?.config);
}

function stateHasSessionStatus(
  message: Record<string, unknown>,
  sessionRef: { workspaceId: string; sessionId: string },
  status: string,
  afterRevision = -1,
): boolean {
  const state = record(message.data);
  if (message.type !== "event" || message.event !== "state" || !Array.isArray(state?.workspaces)) {
    return false;
  }
  const workspace = state.workspaces
    .map(record)
    .find((entry) => entry?.id === sessionRef.workspaceId);
  const session = Array.isArray(workspace?.sessions)
    ? workspace.sessions.map(record).find((entry) => entry?.id === sessionRef.sessionId)
    : undefined;
  return (
    typeof state?.revision === "number" &&
    state.revision > afterRevision &&
    session?.status === status
  );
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

test("the worker streams a faux reply, stops a second reply and restores the partial chat", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-worker-store-e2e-"));
  const profileDir = join(root, "profile");
  const agentDir = join(root, "agent");
  const workspacePath = join(root, "workspace");
  const workspaceId = workspacePath;
  const firstReply = "FIRST_WORKER_REPLY_COMPLETE";
  const secondReply = `SECOND_WORKER_REPLY_BEGIN_${"SECOND_PARTIAL_SEGMENT_".repeat(10_000)}SECOND_WORKER_REPLY_END`;
  const partialSignal = "SECOND_PARTIAL_SEGMENT_SECOND_PARTIAL_SEGMENT_SECOND_PARTIAL_SEGMENT";
  const failureText = "CONTROLLED_FAUX_PROVIDER_FAILURE";
  const workers: Worker[] = [];
  try {
    await Promise.all([
      mkdir(profileDir, { recursive: true }),
      mkdir(agentDir, { recursive: true }),
      mkdir(workspacePath, { recursive: true }),
    ]);
    const catalog = new JsonCatalogStore({ catalogFilePath: join(profileDir, "catalogs.json") });
    await catalog.workspaces.upsertWorkspace({
      workspaceId,
      path: workspacePath,
      displayName: "Worker integration",
      lastOpenedAt: "2026-12-31T00:00:00Z",
      sortOrder: 0,
    });
    await writePersistedUiState(join(profileDir, "ui-state.json"), {
      selectedWorkspaceId: workspaceId,
    });
    await mkdir(join(agentDir, "extensions"), { recursive: true });
    await symlink(
      resolve(__dirname, "..", "..", "..", "..", "node_modules"),
      join(agentDir, "node_modules"),
      "junction",
    );
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({
        packages: [],
        defaultProvider: "faux",
        defaultModel: "faux-1",
      }),
    );
    await writeFile(
      join(agentDir, "extensions", "faux-provider.ts"),
      `import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
const provider = fauxProvider({ tokensPerSecond: 30 });
provider.setResponses([
  fauxAssistantMessage([fauxText(${JSON.stringify(firstReply)})]),
  fauxAssistantMessage([fauxText(${JSON.stringify(secondReply)})]),
  fauxAssistantMessage([], { stopReason: "error", errorMessage: ${JSON.stringify(failureText)} }),
]);
export default function fakeWorkerProvider(pi) {
  pi.registerProvider(provider.provider);
}
`,
    );

    const worker = startWorker(["--profile", profileDir, "--agent-dir", agentDir], agentDir);
    workers.push(worker);
    send(worker, { type: "hello" });
    expect(await worker.nextMessage()).toMatchObject({
      v: 1,
      type: "ready",
      pid: worker.child.pid,
    });

    const created = await callResult(worker, 1, "createSession", {
      workspaceId,
      title: "Worker persistence test",
    });
    expect(created).toMatchObject({ ok: true });
    const createdRef = record(created.result);
    expect(createdRef?.workspaceId).toBe(workspaceId);
    if (typeof createdRef?.sessionId !== "string")
      throw new Error("createSession returned no session id");
    const sessionRef = { workspaceId, sessionId: createdRef.sessionId };
    const createdState = await callResult(worker, 90, "getState", {});
    expect(sessionConfigInState(createdState.result, sessionRef)).toMatchObject({
      provider: "faux",
      modelId: "faux-1",
    });
    await callResult(worker, 2, "subscribeState", {});
    await callResult(worker, 3, "subscribeSelectedTranscript", {});

    const firstBaseline = await callResult(worker, 4, "getState", {});
    const firstBaselineRevision = stateRevision(firstBaseline.result);
    expect(
      await callResult(worker, 5, "send", { sessionRef, text: "Ask for the first reply" }),
    ).toMatchObject({
      ok: true,
      result: { accepted: true },
    });
    const firstRunning = await nextMatching(worker, (message) =>
      stateHasSessionStatus(message, sessionRef, "running", firstBaselineRevision),
    );
    const firstRunningRevision = stateRevision(firstRunning.data);
    await nextMatching(worker, (message) => transcriptContains(message, sessionRef, firstReply));
    await nextMatching(worker, (message) =>
      stateHasSessionStatus(message, sessionRef, "idle", firstRunningRevision),
    );

    const secondBaseline = await callResult(worker, 6, "getState", {});
    const secondBaselineRevision = stateRevision(secondBaseline.result);
    expect(
      await callResult(worker, 7, "send", { sessionRef, text: "Ask for a slow reply" }),
    ).toMatchObject({
      ok: true,
      result: { accepted: true },
    });
    await nextMatching(worker, (message) =>
      stateHasSessionStatus(message, sessionRef, "running", secondBaselineRevision),
    );
    send(worker, { type: "ping" });
    expect(await nextMatching(worker, (message) => message.type === "pong")).toMatchObject({
      v: 1,
    });
    await nextMatching(worker, (message) => transcriptContains(message, sessionRef, partialSignal));

    expect(await callResult(worker, 8, "stop", { sessionRef })).toMatchObject({
      ok: true,
      result: { stopped: true },
    });

    const failureBaseline = await callResult(worker, 91, "getState", {});
    expect(
      await callResult(worker, 9, "send", { sessionRef, text: "Ask for a controlled failure" }),
    ).toMatchObject({
      ok: true,
      result: { accepted: true },
    });
    const failedState = await nextMatching(worker, (message) =>
      stateHasSessionStatus(message, sessionRef, "failed", stateRevision(failureBaseline.result)),
    );
    expect(record(failedState.data)?.lastError).toContain(failureText);
    expect(
      await nextMatching(worker, (message) =>
        transcriptShowsSendFailure(message, sessionRef, failureText),
      ),
    ).toMatchObject({
      v: 1,
      type: "event",
      event: "selectedTranscript",
    });

    await stop(worker);

    const restarted = startWorker(["--profile", profileDir, "--agent-dir", agentDir], agentDir);
    workers.push(restarted);
    send(restarted, { type: "hello" });
    expect(await restarted.nextMessage()).toMatchObject({
      v: 1,
      type: "ready",
      pid: restarted.child.pid,
    });
    const restoredState = await callResult(restarted, 1, "getState", {});
    expect(
      stateHasSessionStatus(
        { type: "event", event: "state", data: restoredState.result },
        sessionRef,
        "idle",
      ),
    ).toBe(true);
    expect(record(restoredState.result)?.selectedSessionId).toBe(sessionRef.sessionId);
    await callResult(restarted, 2, "subscribeSelectedTranscript", {});
    const restoredTranscript = await nextMatching(
      restarted,
      (message) =>
        transcriptContains(message, sessionRef, firstReply) &&
        transcriptContains(message, sessionRef, partialSignal),
    );
    const serializedTranscript = JSON.stringify(record(restoredTranscript.data)?.transcript);
    expect(serializedTranscript).toContain(firstReply);
    expect(serializedTranscript).toContain(partialSignal);
    expect(serializedTranscript).not.toContain("SECOND_WORKER_REPLY_END");
    await stop(restarted);
  } finally {
    for (const worker of workers) {
      if (worker.child.exitCode === null) worker.child.kill();
    }
    await Promise.allSettled(workers.map((worker) => worker.exited));
    await rm(root, { recursive: true, force: true });
  }
});
