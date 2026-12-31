//! Runtime worker entry point. It is deliberately a plain Node process: Electron main only
//! forwards typed frames and never imports the agent runtime on its UI lifecycle.
import { stdin, stdout } from "node:process";
import { resolve } from "node:path";
import type { ProfileOwnerLock } from "@pi-gui/pi-sdk-driver";
import type { DesktopAppStore } from "./application/app-store";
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

async function start(): Promise<void> {
  const { profileDir, agentDir } = readArgs(process.argv.slice(2));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  console.error(`[runtime-worker] opening profile=${profileDir} agent=${agentDir} pid=${process.pid}`);
  const [{ acquireProfileOwnerLock }, { DesktopAppStore }] = await Promise.all([
    import("@pi-gui/pi-sdk-driver"),
    import("./application/app-store"),
  ]);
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
