import { expect } from "@playwright/test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { resolve } from "node:path";
import { encodeFrame, FrameReader } from "../../electron/runtime-worker-frames";
const fixture = resolve(__dirname, "run-runtime-worker.mjs");
const workerPath = resolve(__dirname, "..", "..", "electron", "runtime-worker.ts");
export const leaseName = ".pi-gui-profile.lease";

export function frame(message: unknown): Buffer {
  return encodeFrame(message, 32 * 1024 * 1024);
}

export interface Worker {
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

export function startWorker(args: readonly string[], agentDir: string): Worker {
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

export function send(worker: Worker, message: unknown): void {
  worker.child.stdin.write(frame(message));
}

export function sendCall(worker: Worker, id: number, method: string, params: unknown): void {
  send(worker, { v: 1, type: "call", id, method, params });
}

export async function nextMatching(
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

export async function stop(worker: Worker): Promise<void> {
  if (worker.child.exitCode !== null) return;
  send(worker, { type: "shutdown" });
  const result = await worker.exited;
  expect(result.code).toBe(0);
}

export async function callResult(
  worker: Worker,
  id: number,
  method: string,
  params: unknown,
): Promise<Record<string, unknown>> {
  sendCall(worker, id, method, params);
  return nextMatching(worker, (message) => message.type === "result" && message.id === id);
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function transcriptContains(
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

export function transcriptShowsSendFailure(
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

export function stateRevision(stateValue: unknown): number {
  const state = record(stateValue);
  if (typeof state?.revision !== "number") throw new Error("worker state has no revision");
  return state.revision;
}

export function sessionConfigInState(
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

export function stateHasSessionStatus(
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
