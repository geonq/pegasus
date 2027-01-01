import { write } from "node:fs";
import { stderr, stdout } from "node:process";
import { encodeFrameWithFallback } from "./runtime-worker-frames";

export type WorkerEvent = "state" | "selectedTranscript";
export type FrameSink = (frame: Buffer, done: (error?: Error | null) => void) => void;

const writeToStdout = stdout.write.bind(stdout);

// why: stdout carries only protocol frames; printed text, also from extensions, would corrupt them.
export function redirectPrintedTextToStderr(): void {
  stdout.write = stderr.write.bind(stderr);
}

export const stdoutSink: FrameSink =
  process.platform === "win32"
    ? writeThroughThreadPool
    : (frame, done) => {
        writeToStdout(frame, done);
      };

function writeThroughThreadPool(frame: Buffer, done: (error?: Error | null) => void): void {
  const from = (offset: number) => {
    write(1, frame, offset, frame.length - offset, null, (error, written) => {
      if (error || offset + written >= frame.length) done(error);
      else from(offset + written);
    });
  };
  from(0);
}

export class WorkerOutput {
  private readonly queue: (Buffer | WorkerEvent)[] = [];
  private readonly pending = new Map<WorkerEvent, unknown>();
  private readonly idleWaiters: (() => void)[] = [];
  private writing = false;
  private broken = false;
  private stateRevision = -1;

  constructor(
    private readonly sink: FrameSink,
    private readonly maxFrame: number,
    private readonly version: number,
    private readonly onError: (error: Error) => void,
  ) {}

  send(frame: Buffer): void {
    if (this.broken) return;
    this.queue.push(frame);
    this.pump();
  }

  event(event: WorkerEvent, data: unknown): void {
    if (this.broken) return;
    if (event === "state") {
      const { revision } = data as { readonly revision: number };
      if (revision < this.stateRevision) return;
      this.stateRevision = revision;
    }
    if (!this.pending.has(event)) this.queue.push(event);
    this.pending.set(event, data);
    this.pump();
  }

  idle(): Promise<void> {
    if (!this.writing && this.queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private pump(): void {
    if (this.writing) return;
    const next = this.queue.shift();
    if (next === undefined) {
      for (const resolve of this.idleWaiters.splice(0)) resolve();
      return;
    }
    const frame = typeof next === "string" ? this.encodeEvent(next) : next;
    this.writing = true;
    this.sink(frame, (error) => {
      this.writing = false;
      if (error) {
        this.broken = true;
        this.queue.length = 0;
        this.pending.clear();
        this.onError(error);
      }
      this.pump();
    });
  }

  private encodeEvent(event: WorkerEvent): Buffer {
    const data = this.pending.get(event);
    this.pending.delete(event);
    return encodeFrameWithFallback(
      { v: this.version, type: "event", event, data },
      {
        v: this.version,
        type: "event",
        event,
        error: { message: "event exceeds 32 MB frame limit or cannot be serialized" },
      },
      this.maxFrame,
    );
  }
}
