//! Runtime worker entry point. It is deliberately a plain Node process: Electron main only
//! forwards typed frames and never imports the agent runtime on its UI lifecycle.
import { stdin, stdout } from "node:process";
import { resolve } from "node:path";
import type { ProfileOwnerLock } from "@pi-gui/pi-sdk-driver";
import { encodeFrame, encodeFrameWithFallback, FrameReader } from "./runtime-worker-frames";
import { pauseAndFlushWorkerStore } from "./runtime-worker-shutdown";
import type { CreateSessionInput, DesktopAppState } from "../contracts/desktop-state";
import type { SessionRef } from "@pi-gui/session-driver";
import type { DesktopAppStore } from "./application/app-store.js";

const VERSION = 1;
const MAX_FRAME_SIZE = 32 * 1024 * 1024;
const frames = new FrameReader(MAX_FRAME_SIZE);
let store: DesktopAppStore | undefined;
let lock: ProfileOwnerLock | undefined;
let profileOwnershipLost = false;
let startupComplete = false;
let shuttingDown = false;
let shutdownPromise: Promise<void> | undefined;
let startupRun: Promise<void>;
let unsubscribeState: (() => void) | undefined;
let unsubscribeSelectedTranscript: (() => void) | undefined;

function write(message: unknown): void {
  stdout.write(encodeFrame(message, MAX_FRAME_SIZE));
}

function writeResult(id: WorkerCallId, result: unknown): void {
  const frame = encodeFrameWithFallback(
    { type: "result", id, ok: true, result: result ?? null },
    {
      type: "result",
      id,
      ok: false,
      error: { message: "response exceeds 32 MB frame limit or cannot be serialized" },
    },
    MAX_FRAME_SIZE,
  );
  stdout.write(frame);
}

function writeErrorResult(id: WorkerCallId, message: string): void {
  write({ type: "result", id, ok: false, error: { message: message.slice(0, 2048) } });
}

function writeEvent(event: "state" | "selectedTranscript", data: unknown): void {
  const frame = encodeFrameWithFallback(
    { v: VERSION, type: "event", event, data },
    {
      v: VERSION,
      type: "event",
      event,
      error: { message: "event exceeds 32 MB frame limit or cannot be serialized" },
    },
    MAX_FRAME_SIZE,
  );
  stdout.write(frame);
}

function readArgs(argv: readonly string[]): { profileDir: string; agentDir: string } {
  let profileDir: string | undefined;
  let agentDir: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    const option = arg.startsWith("--profile=")
      ? "--profile"
      : arg.startsWith("--agent-dir=")
        ? "--agent-dir"
        : arg;
    if (option !== "--profile" && option !== "--agent-dir") {
      throw new Error(`unknown argument: ${arg}`);
    }
    const equalValue = arg.startsWith(`${option}=`) ? arg.slice(option.length + 1) : undefined;
    const value = equalValue ?? argv[index + 1];
    if (!value || value.startsWith("--")) {
      throw new Error(`${option} needs a folder path`);
    }
    const previous = option === "--profile" ? profileDir : agentDir;
    if (previous !== undefined) throw new Error(`${option} given more than once`);
    if (option === "--profile") profileDir = value;
    else agentDir = value;
    if (equalValue === undefined) index += 1;
  }
  if (!profileDir) throw new Error("--profile <folder> is required");
  if (!agentDir) throw new Error("--agent-dir <folder> is required");
  return { profileDir: resolve(profileDir), agentDir: resolve(agentDir) };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type WorkerCallId = string | number;
type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readCallId(value: unknown): WorkerCallId | undefined {
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  return undefined;
}

function readParams(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): JsonObject {
  const params = value === undefined ? {} : value;
  if (!isObject(params)) throw new Error("params must be an object");
  const allowed = new Set([...required, ...optional]);
  for (const key of required) {
    if (!(key in params)) throw new Error(`params.${key} is required`);
  }
  for (const key of Object.keys(params)) {
    if (!allowed.has(key)) throw new Error(`unknown parameter: ${key}`);
  }
  return params;
}

function readRequiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`params.${name} must be a non-empty string`);
  }
  return value;
}

function readSessionRef(value: unknown): SessionRef {
  if (!isObject(value)) throw new Error("params.sessionRef must be an object");
  const keys = Object.keys(value);
  if (keys.some((key) => key !== "workspaceId" && key !== "sessionId")) {
    throw new Error("params.sessionRef contains an unknown field");
  }
  return {
    workspaceId: readRequiredString(value.workspaceId, "sessionRef.workspaceId"),
    sessionId: readRequiredString(value.sessionId, "sessionRef.sessionId"),
  };
}

function sessionInState(state: DesktopAppState, sessionRef: SessionRef) {
  return state.workspaces
    .find((workspace) => workspace.id === sessionRef.workspaceId)
    ?.sessions.find((session) => session.id === sessionRef.sessionId);
}

async function handleCall(method: string, value: unknown): Promise<unknown> {
  if (!store) throw new Error("runtime store is not ready");
  if (method === "getState") {
    readParams(value, []);
    return store.getState();
  }
  if (method === "subscribeState") {
    readParams(value, []);
    if (!unsubscribeState) {
      let active = true;
      const unsubscribe = store.subscribe((state) => {
        if (active) writeEvent("state", state);
      });
      unsubscribeState = () => {
        active = false;
        unsubscribe();
      };
    }
    return { subscribed: true };
  }
  if (method === "unsubscribeState") {
    readParams(value, []);
    unsubscribeState?.();
    unsubscribeState = undefined;
    return { subscribed: false };
  }
  if (method === "subscribeSelectedTranscript") {
    readParams(value, []);
    if (!unsubscribeSelectedTranscript) {
      let active = true;
      const unsubscribe = store.subscribeToSelectedTranscript((transcript) => {
        if (active) writeEvent("selectedTranscript", transcript);
      });
      unsubscribeSelectedTranscript = () => {
        active = false;
        unsubscribe();
      };
    }
    return { subscribed: true };
  }
  if (method === "unsubscribeSelectedTranscript") {
    readParams(value, []);
    unsubscribeSelectedTranscript?.();
    unsubscribeSelectedTranscript = undefined;
    return { subscribed: false };
  }
  if (method === "createSession") {
    const params = readParams(value, ["workspaceId"], ["title"]);
    const input: CreateSessionInput = {
      workspaceId: readRequiredString(params.workspaceId, "workspaceId"),
      title: params.title === undefined ? undefined : readRequiredString(params.title, "title"),
    };
    const state = await store.createSession(input);
    const failure = state.lastError ?? store.readState().lastError;
    if (failure) throw new Error(failure);
    if (state.selectedWorkspaceId !== input.workspaceId || !state.selectedSessionId) {
      throw new Error("Session creation did not return its reference.");
    }
    return {
      workspaceId: input.workspaceId,
      sessionId: state.selectedSessionId,
    } satisfies SessionRef;
  }
  if (method === "send") {
    const params = readParams(value, ["sessionRef", "text"], ["deliverAs"]);
    const sessionRef = readSessionRef(params.sessionRef);
    const text = readRequiredString(params.text, "text");
    if (params.deliverAs !== undefined && params.deliverAs !== "steer") {
      throw new Error('params.deliverAs must be "steer" when provided');
    }
    await store.deliverRemoteInstruction(sessionRef, text, params.deliverAs);
    return { accepted: true };
  }
  if (method === "stop") {
    const params = readParams(value, ["sessionRef"]);
    const sessionRef = readSessionRef(params.sessionRef);
    const previousState = store.readState();
    const previousSession = sessionInState(previousState, sessionRef);
    if (!previousSession) throw new Error("Session does not exist.");
    const wasRunning = previousSession.status === "running";
    const state = await store.cancelCurrentRun(sessionRef);
    const failure = state.lastError ?? store.readState().lastError;
    if (failure && failure !== previousState.lastError) throw new Error(failure);
    if (wasRunning && sessionInState(state, sessionRef)?.status === "running") {
      throw new Error("The session is still running after the stop request.");
    }
    return { stopped: true };
  }
  throw new Error(`unknown method: ${method || "<missing>"}`);
}

function call(message: JsonObject): void {
  const id = readCallId(message.id);
  if (id === undefined) {
    console.error("[runtime-worker] call has no valid id");
    return;
  }
  const method = typeof message.method === "string" ? message.method : "";
  if (message.v !== VERSION) {
    writeErrorResult(id, `unsupported protocol version: ${String(message.v)}`);
    return;
  }
  void handleCall(method, message.params).then(
    (result) => writeResult(id, result),
    (error: unknown) => writeErrorResult(id, errorMessage(error)),
  );
}

async function start(): Promise<void> {
  const { profileDir, agentDir } = readArgs(process.argv.slice(2));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  console.error(
    `[runtime-worker] opening profile=${profileDir} agent=${agentDir} pid=${process.pid}`,
  );
  const [{ acquireProfileOwnerLock }, { DesktopAppStore }] = await Promise.all([
    import("@pi-gui/pi-sdk-driver"),
    import("./application/app-store.js"),
  ]);
  const acquired = await acquireProfileOwnerLock(profileDir, {
    onLost: () => {
      profileOwnershipLost = true;
      console.error("[runtime-worker] profile lease lost; exiting without profile writes");
      void shutdown(1);
    },
  });
  lock = acquired;
  try {
    const appStore = new DesktopAppStore({ userDataDir: profileDir, initialWorkspacePaths: [] });
    store = appStore;
    await appStore.initialize();
  } catch (error) {
    await acquired.release();
    if (lock === acquired) lock = undefined;
    throw error;
  }
  console.error(`[runtime-worker] store ready pid=${process.pid} profile=${profileDir}`);
}

function shutdown(code: number): Promise<void> {
  if (profileOwnershipLost || lock?.isLost()) {
    shuttingDown = true;
    process.exit(1);
    return Promise.resolve();
  }
  if (shutdownPromise) return shutdownPromise;
  shuttingDown = true;
  shutdownPromise = (async () => {
    unsubscribeState?.();
    unsubscribeSelectedTranscript?.();
    unsubscribeState = undefined;
    unsubscribeSelectedTranscript = undefined;
    let exitCode = code;
    if (!startupComplete) {
      try {
        await startupRun;
      } catch (error) {
        console.error(`[runtime-worker] startup failed: ${errorMessage(error)}`);
        exitCode = 1;
      }
    }
    if (profileOwnershipLost || lock?.isLost()) {
      process.exit(1);
      return;
    }
    try {
      if (store && !(await pauseAndFlushWorkerStore(store, lock))) {
        process.exit(1);
        return;
      }
    } catch (error) {
      console.error(`[runtime-worker] store shutdown failed: ${errorMessage(error)}`);
      exitCode = 1;
    }
    try {
      await lock?.release();
    } catch (error) {
      console.error(`[runtime-worker] profile release failed: ${errorMessage(error)}`);
      exitCode = 1;
    }
    lock = undefined;
    process.exit(exitCode);
  })();
  return shutdownPromise;
}

function dispatch(body: Buffer): void {
  let message: unknown;
  try {
    message = JSON.parse(body.toString("utf8")) as unknown;
  } catch (error) {
    console.error(`[runtime-worker] invalid frame: ${String(error)}`);
    return;
  }
  if (!isObject(message)) return;
  const type = typeof message.type === "string" ? message.type : "";
  if (type === "hello") {
    write({ v: VERSION, type: "ready", pid: process.pid });
  } else if (type === "call") {
    call(message);
  } else if (type === "ping") {
    write({ v: VERSION, type: "pong" });
  } else if (type === "shutdown") {
    void shutdown(0);
  } else {
    console.error(`[runtime-worker] unknown message type: ${type || "<missing>"}`);
  }
}

function enqueue(body: Buffer): void {
  void startupRun.then(() => {
    if (!shuttingDown) dispatch(body);
  });
}

stdin.on("data", (chunk: Buffer) => {
  let complete: Buffer[];
  try {
    complete = frames.push(chunk);
  } catch (error) {
    console.error(`[runtime-worker] ${String(error)}`);
    void shutdown(1);
    return;
  }
  for (const body of complete) enqueue(body);
});

stdin.on("end", () => {
  void shutdown(0);
});
process.on("SIGINT", () => {
  void shutdown(0);
});
process.on("SIGTERM", () => {
  void shutdown(0);
});

startupRun = start().then(
  () => {
    startupComplete = true;
  },
  (error: unknown) => {
    startupComplete = true;
    console.error(`[runtime-worker] startup failed: ${errorMessage(error)}`);
    void shutdown(1);
  },
);

console.error(`[runtime-worker] started pid=${process.pid}`);
