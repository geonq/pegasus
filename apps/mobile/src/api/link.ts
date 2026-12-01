import type { Pairing, RemoteEvent } from "./types.ts";

/**
 * The phone's one connection to the Pegasus host: a WebSocket on /v1/ws
 * (crates/pegasus-host/src/remote/ws.rs) carrying the event stream and every call.
 * - Events keep the SSE ids; a reconnect sends the last one (Last-Event-ID) and resumes after it.
 * - Calls wait while offline and are sent again after a reconnect until answered. Writes carry an
 *   idempotency key, so the PC runs each one once however often it is resent.
 * - A ping every 10 s (the host closes a socket silent for 35 s); nothing received within 5 s of
 *   a ping, or 20 s of silence, means the link is dead (half-open), so it is dropped and opened
 *   again at once. Retries back off with jitter up to 5 s.
 */
export type StreamStatus =
  | { readonly state: "connecting" }
  | { readonly state: "live"; readonly resumed?: boolean }
  | { readonly state: "retrying"; readonly inMs: number; readonly reason: string }
  /** The PC refused this phone's key: only pairing again helps, so retrying stops. */
  | { readonly state: "revoked"; readonly reason: string };

/** A failure the person should see, with the host's error code when it sent one. */
export class PegasusError extends Error {
  readonly code: string;
  readonly status: number | undefined;
  constructor(message: string, code: string, status?: number) {
    super(message);
    this.name = "PegasusError";
    this.code = code;
    this.status = status;
  }
}

/** The part of a WebSocket the link uses (RN's and Node's both fit). */
export interface Socket {
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: (() => void) | null;
  send(data: string): void;
  close(): void;
}

export interface LinkOptions {
  readonly onEvent: (event: RemoteEvent) => void;
  readonly onStatus: (status: StreamStatus) => void;
  readonly open?: (url: string, headers: Record<string, string>) => Socket;
  /** Why a handshake failed: the HTTP status of the same request without the upgrade. */
  readonly probe?: (url: string, token: string) => Promise<number>;
}

export const PING_MS = 10_000;
export const PONG_MS = 5_000;
export const DEAD_MS = 20_000;
const CHECK_MS = 1_000;
const HANDSHAKE_MS = 10_000;
/** Low: a connect while offline fails at once on iOS, so retrying often costs nothing. */
const MAX_BACKOFF_MS = 5_000;
/** Writes are resent with their key this long; the host remembers a key for 10 min. */
const WRITE_DEADLINE_MS = 5 * 60_000;
const READ_DEADLINE_MS = 30_000;

/** A new id per action; the PC answers a repeat of it once (Idempotency-Key). */
export function newSendId(): string {
  const bytes = new Uint8Array(16);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Reads are safe to resend as they are; everything else gets a key. */
const isRead = (method: string) => method.startsWith("get") || method === "selectSession";

interface Call {
  readonly id: number;
  readonly frame: string;
  readonly deadline: number;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
}

const defaultOpen = (url: string, headers: Record<string, string>): Socket =>
  // RN takes headers as the third argument; the second (protocols) stays empty.
  new (WebSocket as unknown as new (u: string, p: null, o: object) => Socket)(url, null, {
    headers,
  });

const defaultProbe = async (url: string, token: string) =>
  (await fetch(url, { headers: { Authorization: `Bearer ${token}` } })).status;

export class Link {
  private socket: Socket | null = null;
  private ready = false;
  private stopped = false;
  private attempt = 0;
  private lastEventId: string | undefined;
  private lastInbound = 0;
  private lastPing = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private handshakeTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly ticker: ReturnType<typeof setInterval>;
  private nextId = 1;
  private readonly calls = new Map<number, Call>();
  private readonly pairing: Pairing;
  private readonly options: LinkOptions;

  constructor(pairing: Pairing, options: LinkOptions) {
    this.pairing = pairing;
    this.options = options;
    this.ticker = setInterval(() => this.tick(), CHECK_MS);
    this.connect();
  }

  /** Drops the link and connects now, skipping any backoff (app came to the front). */
  reconnect(): void {
    if (this.stopped) return;
    this.attempt = 0;
    this.drop();
    this.connect();
  }

  /** Back in the foreground: a link that does not answer within 2.5 s is replaced. */
  check(): void {
    if (this.stopped) return;
    if (!this.ready) return this.reconnect();
    const asked = Date.now();
    this.ping();
    setTimeout(() => {
      if (this.ready && this.lastInbound < asked) this.reconnect();
    }, 2_500);
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.ticker);
    this.drop();
    for (const call of this.calls.values()) {
      call.reject(new PegasusError("Disconnected from the PC.", "stopped"));
    }
    this.calls.clear();
  }

  /** One remote method; resolves with its result once the PC answered (see the class comment). */
  call<T>(method: string, args: readonly unknown[] = [], key?: string): Promise<T> {
    const id = this.nextId++;
    const once = key ?? (isRead(method) ? undefined : newSendId());
    const frame = JSON.stringify({ id, method, args, ...(once ? { key: once } : {}) });
    const deadline = Date.now() + (once ? WRITE_DEADLINE_MS : READ_DEADLINE_MS);
    return new Promise<T>((resolve, reject) => {
      if (this.stopped) {
        reject(new PegasusError("This phone is not paired.", "unpaired"));
        return;
      }
      this.calls.set(id, { id, frame, deadline, resolve: resolve as (v: unknown) => void, reject });
      if (!this.ready) return;
      this.socket?.send(frame);
      // An action is when a dead link hurts most: prove the link now instead of at the next ping.
      if (this.lastPing <= this.lastInbound) this.ping();
    });
  }

  private connect(): void {
    this.retryTimer = undefined;
    if (this.stopped) return;
    this.options.onStatus({ state: "connecting" });
    const url = `${this.pairing.url.replace(/^http/u, "ws")}/v1/ws`;
    const headers: Record<string, string> = { Authorization: `Bearer ${this.pairing.token}` };
    if (this.lastEventId) headers["Last-Event-ID"] = this.lastEventId;
    let socket: Socket;
    try {
      socket = (this.options.open ?? defaultOpen)(url, headers);
    } catch {
      this.retry(`Cannot reach ${this.pairing.hostName}.`);
      return;
    }
    this.socket = socket;
    let opened = false;
    this.handshakeTimer = setTimeout(() => {
      if (this.socket === socket && !this.ready) this.fail(opened);
    }, HANDSHAKE_MS);
    socket.onopen = () => {
      opened = true;
    };
    socket.onmessage = (message) => {
      if (this.socket !== socket) return;
      this.lastInbound = Date.now();
      if (typeof message.data !== "string") return;
      let frame: { type?: string; id?: unknown; event?: RemoteEvent; resumed?: boolean };
      try {
        frame = JSON.parse(message.data) as typeof frame;
      } catch {
        return;
      }
      if (frame.type === "event" && frame.event) {
        if (typeof frame.id === "string") this.lastEventId = frame.id;
        this.options.onEvent(frame.event);
      } else if (frame.type === "reply") {
        this.settle(frame as { id?: unknown; result?: unknown; error?: HostError });
      } else if (frame.type === "ready") {
        clearTimeout(this.handshakeTimer);
        this.ready = true;
        this.lastPing = 0;
        this.attempt = 0;
        this.options.onStatus(frame.resumed ? { state: "live", resumed: true } : { state: "live" });
        for (const call of this.calls.values()) socket.send(call.frame);
      }
    };
    socket.onerror = () => {
      if (this.socket === socket) this.fail(opened);
    };
    socket.onclose = () => {
      if (this.socket === socket) this.fail(opened);
    };
  }

  private settle(reply: { id?: unknown; result?: unknown; error?: HostError }): void {
    const call = typeof reply.id === "number" ? this.calls.get(reply.id) : undefined;
    if (!call) return;
    this.calls.delete(call.id);
    if (reply.error) {
      call.reject(new PegasusError(reply.error.message, reply.error.code, reply.error.status));
    } else call.resolve(reply.result);
  }

  private fail(opened: boolean): void {
    this.drop();
    if (this.stopped) return;
    if (opened) {
      this.retry(`Lost the connection to ${this.pairing.hostName}.`);
      return;
    }
    // The handshake failed: one plain request tells a refused key from an unreachable PC.
    (this.options.probe ?? defaultProbe)(`${this.pairing.url}/v1/ws`, this.pairing.token)
      .then((status) => {
        if (this.stopped || this.socket) return;
        if (status === 401) {
          this.stopped = true;
          this.options.onStatus({
            state: "revoked",
            reason: "This phone's key was revoked. Pair it again.",
          });
        } else if (status === 404) {
          this.retry("Pegasus on the PC is older than this app. Update Pegasus on the PC.");
        } else this.retry(`${this.pairing.hostName} did not accept the connection.`);
      })
      .catch(() => {
        if (!this.stopped && !this.socket) this.retry(`Cannot reach ${this.pairing.hostName}.`);
      });
  }

  private retry(reason: string): void {
    if (this.stopped || this.retryTimer) return;
    this.attempt += 1;
    // First retry almost at once (most drops are a moment), then jittered backoff up to 8 s.
    const base = this.attempt === 1 ? 250 : Math.min(MAX_BACKOFF_MS, 500 * 2 ** (this.attempt - 1));
    const inMs = Math.round(base * (0.5 + Math.random() / 2));
    this.options.onStatus({ state: "retrying", inMs, reason });
    this.retryTimer = setTimeout(() => this.connect(), inMs);
  }

  private drop(): void {
    clearTimeout(this.handshakeTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    const socket = this.socket;
    this.socket = null;
    this.ready = false;
    if (socket) {
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
      try {
        socket.close();
      } catch {
        // Already closed.
      }
    }
  }

  private ping(): void {
    this.lastPing = Date.now();
    this.socket?.send(JSON.stringify({ type: "ping", t: this.lastPing }));
  }

  private tick(): void {
    const now = Date.now();
    for (const call of this.calls.values()) {
      if (now < call.deadline) continue;
      this.calls.delete(call.id);
      call.reject(
        new PegasusError(
          `Cannot reach ${this.pairing.hostName}. Is Tailscale on, on both devices?`,
          "unreachable",
        ),
      );
    }
    if (!this.ready) return;
    const unanswered = this.lastPing > this.lastInbound && now - this.lastPing > PONG_MS;
    if (unanswered || now - this.lastInbound > DEAD_MS) {
      this.drop();
      this.retry(`Lost the connection to ${this.pairing.hostName}.`);
    } else if (now - this.lastPing >= PING_MS) this.ping();
  }
}

interface HostError {
  readonly code: string;
  readonly message: string;
  readonly status?: number;
}
