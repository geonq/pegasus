//! Runtime worker entry point. It is deliberately a plain Node process: Electron main only
//! forwards typed frames and never imports the agent runtime on its UI lifecycle.
import { stdin, stdout } from "node:process";
import { resolve } from "node:path";
import { acquireProfileOwnerLock, type ProfileOwnerLock } from "@pi-gui/pi-sdk-driver";
import { DesktopAppStore } from "./application/app-store";
import { FrameReader } from "./runtime-worker-frames";

const VERSION = 1;
const frames = new FrameReader(32 * 1024 * 1024);
let store: DesktopAppStore | undefined;
let lock: ProfileOwnerLock | undefined;
let startupComplete = false;
let shuttingDown = false;
let shutdownPromise: Promise<void> | undefined;
let startupRun: Promise<void>;

function write(message: unknown): void {
  const body = Buffer.from(JSON.stringify(message));
  const frame = Buffer.allocUnsafe(4 + body.length);
  frame.writeUInt32BE(body.length, 0);
  body.copy(frame, 4);
  stdout.write(frame);
}

function readProfileArg(argv: readonly string[]): string {
  let profile: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--profile") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) {
        throw new Error("--profile needs a folder path");
      }
      if (profile !== undefined) throw new Error("--profile given more than once");
      profile = value;
      index += 1;
    } else if (arg.startsWith("--profile=")) {
      const value = arg.slice("--profile=".length);
      if (!value) throw new Error("--profile needs a folder path");
      if (profile !== undefined) throw new Error("--profile given more than once");
      profile = value;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!profile) throw new Error("--profile <folder> is required");
  return resolve(profile);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function start(): Promise<void> {
  const profileDir = readProfileArg(process.argv.slice(2));
  console.error(`[runtime-worker] opening profile=${profileDir} pid=${process.pid}`);
  const acquired = await acquireProfileOwnerLock(profileDir, {
    onLost: () => {
      console.error("[runtime-worker] profile lease lost; shutting down");
      void shutdown(1);
    },
  });
  lock = acquired;
  try {
    store = new DesktopAppStore({ userDataDir: profileDir, initialWorkspacePaths: [] });
    await store.initialize();
  } catch (error) {
    await acquired.release();
    if (lock === acquired) lock = undefined;
    throw error;
  }
  console.error(`[runtime-worker] store ready pid=${process.pid} profile=${profileDir}`);
}

function shutdown(code: number): Promise<void> {
  if (shutdownPromise) return shutdownPromise;
  shuttingDown = true;
  shutdownPromise = (async () => {
    let exitCode = code;
    if (!startupComplete) {
      try {
        await startupRun;
      } catch (error) {
        console.error(`[runtime-worker] startup failed: ${errorMessage(error)}`);
        exitCode = 1;
      }
    }
    try {
      if (store) {
        await store.pauseRunsForUpdate(undefined);
        await store.flushPersistence();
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
  if (typeof message !== "object" || message === null) return;
  const type = "type" in message && typeof message.type === "string" ? message.type : "";
  if (type === "hello") {
    write({ v: VERSION, type: "ready", pid: process.pid });
  } else if (type === "ping") {
    write({ v: VERSION, type: "pong" });
  } else if (type === "shutdown") {
    void shutdown(0);
  } else {
    console.error(`[runtime-worker] unknown message type: ${type || "<missing>"}`);
  }
}

let handling: Promise<void> = Promise.resolve();
function enqueue(body: Buffer): void {
  handling = handling.then(async () => {
    await startupRun;
    if (shuttingDown) return;
    dispatch(body);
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
