//! Runtime worker entry point. It is deliberately a plain Node process: Electron main only
//! forwards typed frames and never imports the agent runtime on its UI lifecycle.
import { stdin, stdout } from "node:process";
import { FrameReader } from "./runtime-worker-frames";

const VERSION = 1;
const frames = new FrameReader(32 * 1024 * 1024);

function write(message: unknown): void {
  const body = Buffer.from(JSON.stringify(message));
  const frame = Buffer.allocUnsafe(4 + body.length);
  frame.writeUInt32BE(body.length, 0);
  body.copy(frame, 4);
  stdout.write(frame);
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
    process.exit(0);
  } else {
    console.error(`[runtime-worker] unknown message type: ${type || "<missing>"}`);
  }
}

stdin.on("data", (chunk: Buffer) => {
  let complete: Buffer[];
  try {
    complete = frames.push(chunk);
  } catch (error) {
    console.error(`[runtime-worker] ${String(error)}`);
    process.exit(1);
  }
  for (const body of complete) dispatch(body);
});

console.error(`[runtime-worker] started pid=${process.pid}`);
