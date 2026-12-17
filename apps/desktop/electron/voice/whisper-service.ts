import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { TranscribeAudioInput, TranscribeAudioResult } from "../../contracts/voice";
import { MAX_VOICE_AUDIO_BYTES, MAX_VOICE_SECONDS } from "../../contracts/voice";

export interface WhisperServiceOptions {
  /** The Python that has faster-whisper installed. */
  readonly python: string;
  /** resources/whisper-worker.py, or a stand-in speaking the same protocol. */
  readonly script: string;
  /** Hugging Face model id, loaded from the local cache only. */
  readonly model: string;
  /** Folders holding the NVIDIA wheels (cublas, cudnn, cuda_nvrtc) on Windows. */
  readonly cudaDllRoots: readonly string[];
  /** The worker holds about 2 GB of GPU memory; it stops after this long without a request. */
  readonly idleMs: number;
  readonly spawnWorker?: (
    command: string,
    args: readonly string[],
  ) => ChildProcessWithoutNullStreams;
}

interface Pending {
  readonly id: number;
  readonly resolve: (result: TranscribeAudioResult) => void;
  readonly reject: (error: Error) => void;
}

interface WorkerReply {
  readonly id: number;
  readonly ok: boolean;
  readonly text?: string;
  readonly language?: string;
  readonly durationMs?: number;
  readonly notice?: string;
  readonly error?: string;
}

const STOP_GRACE_MS = 5_000;
const STDERR_TAIL_CHARS = 2_000;

/**
 * Owns the one local Whisper worker. It starts on the first recording, answers recordings one at a
 * time, and stops when idle so the GPU memory comes back. The worker reads requests from its stdin,
 * so it exits by itself when this process dies and the pipe closes.
 */
export class WhisperService {
  private worker: ChildProcessWithoutNullStreams | undefined;
  private pending: Pending | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private stdout = "";
  private stderr = "";
  private nextId = 1;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly options: WhisperServiceOptions) {}

  get running(): boolean {
    return this.worker !== undefined;
  }

  transcribe(input: TranscribeAudioInput): Promise<TranscribeAudioResult> {
    const audio = Buffer.from(input.audio, "base64");
    if (audio.length === 0) return Promise.reject(new Error("The recording is empty."));
    if (audio.length > MAX_VOICE_AUDIO_BYTES) {
      return Promise.reject(new Error("The recording is larger than 25 MB."));
    }
    const next = this.queue.then(() => this.send(input.mimeType, audio));
    // A failed recording must not block the ones after it.
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** Ends the worker now: closing stdin lets it exit cleanly, a kill follows if it hangs. */
  stop(): void {
    clearTimeout(this.idleTimer);
    const worker = this.worker;
    if (!worker) return;
    this.worker = undefined;
    worker.stdin.end();
    const kill = setTimeout(() => worker.kill(), STOP_GRACE_MS);
    kill.unref?.();
    worker.once("exit", () => clearTimeout(kill));
  }

  private send(mimeType: string, audio: Buffer): Promise<TranscribeAudioResult> {
    clearTimeout(this.idleTimer);
    const worker = this.worker ?? this.start();
    const id = this.nextId++;
    return new Promise<TranscribeAudioResult>((resolve, reject) => {
      this.pending = { id, resolve, reject };
      worker.stdin.write(`${JSON.stringify({ id, mime: mimeType, bytes: audio.length })}\n`);
      worker.stdin.write(audio);
    }).finally(() => {
      this.pending = undefined;
      this.armIdleStop();
    });
  }

  private start(): ChildProcessWithoutNullStreams {
    const { python, script, model, cudaDllRoots } = this.options;
    const args = [
      // -I: the worker never imports from the current folder or user site-packages.
      ...(python.toLowerCase().includes("python") ? ["-I", "-u"] : []),
      script,
      "--model",
      model,
      "--cuda-dlls",
      cudaDllRoots.join(process.platform === "win32" ? ";" : ":"),
      "--max-seconds",
      String(MAX_VOICE_SECONDS),
      "--max-bytes",
      String(MAX_VOICE_AUDIO_BYTES),
    ];
    const worker = (this.options.spawnWorker ?? spawnHidden)(python, args);
    this.worker = worker;
    this.stdout = "";
    this.stderr = "";
    worker.stdout.setEncoding("utf8");
    worker.stdout.on("data", (chunk: string) => this.receive(chunk));
    worker.stderr.setEncoding("utf8");
    worker.stderr.on("data", (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-STDERR_TAIL_CHARS);
    });
    // A failed spawn (missing Python) reports "error"; a crash reports "exit". Either ends this worker.
    const ended = (reason: string) => {
      if (this.worker === worker) this.worker = undefined;
      this.pending?.reject(new Error(reason));
    };
    worker.once("error", (error) =>
      ended(`Voice input could not start its Whisper worker at ${python}: ${error.message}`),
    );
    worker.once("exit", (code) =>
      ended(
        `The Whisper worker stopped (exit ${code ?? "signal"}). ${lastLine(this.stderr)}`.trim(),
      ),
    );
    worker.stdin.on("error", () => undefined);
    return worker;
  }

  private receive(chunk: string): void {
    this.stdout += chunk;
    let newline: number;
    while ((newline = this.stdout.indexOf("\n")) >= 0) {
      const line = this.stdout.slice(0, newline);
      this.stdout = this.stdout.slice(newline + 1);
      let reply: WorkerReply;
      try {
        reply = JSON.parse(line) as WorkerReply;
      } catch {
        continue;
      }
      const pending = this.pending;
      if (!pending || reply.id !== pending.id) continue;
      if (!reply.ok) {
        pending.reject(new Error(reply.error || "Transcription failed."));
        continue;
      }
      pending.resolve({
        text: typeof reply.text === "string" ? reply.text : "",
        language: typeof reply.language === "string" ? reply.language : "",
        durationMs: typeof reply.durationMs === "number" ? reply.durationMs : 0,
        ...(reply.notice ? { notice: reply.notice } : {}),
      });
    }
  }

  private armIdleStop(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.stop(), this.options.idleMs);
    this.idleTimer.unref?.();
  }
}

function spawnHidden(command: string, args: readonly string[]): ChildProcessWithoutNullStreams {
  return spawn(command, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
}

function lastLine(text: string): string {
  return (
    text
      .trim()
      .split(/\r?\n/u)
      .at(-1)
      ?.replace(/^\[whisper-worker\]\s*/u, "") ?? ""
  );
}
