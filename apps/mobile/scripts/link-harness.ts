// node --experimental-strip-types scripts/link-harness.ts [old|new|both] [--quick]
//
// Runs the real Pegasus host (crates/target/debug/pegasus-host) with a fake desktop on its pipe that
// streams a reply (one transcript delta every 50 ms), puts a fault-injecting TCP proxy between host
// and phone client, and drives either client against it:
//   old: the SSE + POST /v1/invoke client from the base commit (api/client.ts, XMLHttpRequest shim
//        that grows responseText the way React Native's does), with the same reducer;
//   new: the store and WebSocket link of this branch (src/state/store.ts, src/api/link.ts).
// Prints JSON: steady-state latency and wire bytes per event, simulated re-renders per event, and
// for each fault the recovery time and what happened to a message sent during it.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Socket } from "../src/api/link.ts";
import {
  initialLiveState,
  reduceLive,
  type LiveInput,
  type LiveState,
} from "../src/api/live-state.ts";
import { createStore } from "../src/state/store.ts";

const which = process.argv[2] ?? "both";
const QUICK = process.argv.includes("--quick");
/** `--offline=30,120`: which outages to run (default 5,30,120; --quick: 5). */
const OFFLINE = (
  process.argv.find((a) => a.startsWith("--offline="))?.slice(10) ?? (QUICK ? "5" : "5,30,120")
)
  .split(",")
  .filter(Boolean)
  .map(Number);
const BASE = process.env.HARNESS_BASE ?? "ed6f5957";
const HOST_BIN =
  process.env.PEGASUS_HOST_BIN ??
  path.resolve(
    "../../crates/target/debug/pegasus-host" + (process.platform === "win32" ? ".exe" : ""),
  );
const TICK_MS = 50;
const TOKEN = "harness0123456789abcdefghijklmnopqrstuv";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();
const children = new Set<ChildProcess>();

/**
 * The phone's requestAnimationFrame: the callback runs at the next 60 Hz vsync. Node has none, and the
 * store's fallback (setTimeout 16) waits ~31 ms on Windows (15.6 ms timer tick), which is not what the
 * phone does. So the callback runs at once and the clock reads the vsync it would have run at.
 */
const FRAME_MS = 1000 / 60;
let vsyncNow: number | undefined;
const clock = () => vsyncNow ?? now();
(globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = (cb: () => void) => {
  const due = Math.ceil(now() / FRAME_MS) * FRAME_MS;
  setImmediate(() => {
    vsyncNow = due;
    try {
      cb();
    } finally {
      vsyncNow = undefined;
    }
  });
};
process.on("exit", () => children.forEach((c) => c.kill()));

// ---------- fake desktop on the host's pipe ----------

class Desktop {
  private sock!: net.Socket;
  private buf = Buffer.alloc(0);
  private nextId = 1;
  private pending = new Map<number, (v: unknown) => void>();
  text = "";
  seq = 0;
  readonly history: { at: number; len: number }[] = [];
  readonly sends = new Map<string, number>();
  sendDelayMs = 0;
  private timer: ReturnType<typeof setInterval> | undefined;

  async connect(pipe: string, port: number) {
    const deadline = Date.now() + 15_000;
    for (;;) {
      try {
        this.sock = await new Promise<net.Socket>((resolve, reject) => {
          const s = net.connect(pipe, () => resolve(s));
          s.once("error", reject);
        });
        break;
      } catch (e) {
        if (Date.now() > deadline) throw e;
        await sleep(50);
      }
    }
    this.buf = Buffer.alloc(0);
    this.sock.on("data", (d) => this.onData(d));
    this.sock.on("error", () => undefined);
    const tokenSha256 = createHash("sha256").update(TOKEN).digest("hex");
    for (let i = 0; ; i += 1) {
      const r = (await this.call("remote.serve", {
        port,
        allowedOrigins: ["file://"],
        clients: [{ id: "phone", tokenSha256 }],
      })) as { error?: unknown };
      if (!r.error) break;
      if (i > 50) throw new Error(`remote.serve: ${JSON.stringify(r.error)}`);
      await sleep(100);
    }
  }

  startStreaming() {
    this.timer ??= setInterval(() => {
      this.text += `t${this.seq} `;
      this.seq += 1;
      this.history.push({ at: now(), len: this.text.length });
      this.publish({
        type: "sessionTranscriptDelta",
        delta: {
          version: 1,
          sequence: this.seq,
          workspaceId: "w",
          sessionId: "s",
          patches: [{ type: "update", id: "reply", item: this.reply() }],
        },
      });
    }, TICK_MS);
  }

  stop() {
    clearInterval(this.timer);
    this.sock?.destroy();
  }

  /** The desktop's text length at a moment (for "has the phone caught up with time t"). */
  lenAt(t: number): number {
    let len = 0;
    for (const h of this.history) if (h.at <= t) len = h.len;
    return len;
  }

  publishedAt(len: number): number | undefined {
    return this.history.find((h) => h.len === len)?.at;
  }

  private reply() {
    return {
      kind: "message",
      id: "reply",
      role: "assistant",
      text: this.text,
      createdAt: "2026-12-01T10:00:00.000Z",
    };
  }

  private state() {
    return {
      revision: 1,
      selectedWorkspaceId: "w",
      selectedSessionId: "s",
      workspaces: [
        {
          id: "w",
          name: "w",
          path: "w",
          kind: "primary",
          sessions: [
            {
              id: "s",
              title: "s",
              updatedAt: "2026-12-01T10:00:00.000Z",
              preview: "",
              status: "running",
              hasUnseenUpdate: false,
            },
          ],
        },
      ],
    };
  }

  private publish(event: object) {
    this.call("remote.publish", { clientId: "phone", event }).catch(() => undefined);
  }

  private write(obj: object) {
    const body = Buffer.from(JSON.stringify(obj));
    const head = Buffer.alloc(4);
    head.writeUInt32BE(body.length);
    this.sock.write(Buffer.concat([head, body]));
  }

  private call(method: string, params: object): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.write({ v: 2, id, method, params });
    });
  }

  private onData(d: Buffer) {
    this.buf = Buffer.concat([this.buf, d]);
    while (this.buf.length >= 4) {
      const n = this.buf.readUInt32BE(0);
      if (this.buf.length < 4 + n) break;
      const msg = JSON.parse(this.buf.subarray(4, 4 + n).toString()) as {
        id?: number;
        event?: string;
        data?: { requestId: number; method: string; args: unknown[] };
      };
      this.buf = this.buf.subarray(4 + n);
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        this.pending.get(msg.id)!(msg);
        this.pending.delete(msg.id);
      } else if (msg.event === "remoteInvoke" && msg.data) void this.invoke(msg.data);
    }
  }

  private async invoke({
    requestId,
    method,
    args,
  }: {
    requestId: number;
    method: string;
    args: unknown[];
  }) {
    let value: unknown = null;
    if (method === "getState") value = this.state();
    else if (method === "getSelectedTranscript" || method === "getTranscript")
      value = { workspaceId: "w", sessionId: "s", transcript: [this.reply()] };
    else if (method === "getAppVersion") value = "harness";
    else if (method === "sendText") {
      const text = String(args[0]);
      this.sends.set(text, (this.sends.get(text) ?? 0) + 1);
      if (this.sendDelayMs) await sleep(this.sendDelayMs);
    }
    this.call("remote.reply", { requestId, ok: true, value }).catch(() => undefined);
  }
}

// ---------- fault-injecting proxy ----------

interface Pair {
  client: net.Socket;
  up: net.Socket;
  frozen: boolean;
}

class Proxy {
  readonly pairs = new Set<Pair>();
  down = false;
  bytesToPhone = 0;
  private server!: net.Server;
  port = 0;
  constructor(private readonly target: number) {}

  async listen() {
    this.server = net.createServer((client) => {
      if (this.down) return client.destroy();
      const up = net.connect(this.target, "127.0.0.1");
      const pair: Pair = { client, up, frozen: false };
      this.pairs.add(pair);
      // The host answers only its own Host header; the phone addressed the proxy.
      const from = [`Host: 127.0.0.1:${this.port}`, `host: 127.0.0.1:${this.port}`];
      client.on("data", (d) => {
        if (pair.frozen) return;
        let s = d.toString("latin1");
        if (from.some((f) => s.includes(f))) {
          for (const f of from) s = s.split(f).join(`Host: 127.0.0.1:${this.target}`);
          d = Buffer.from(s, "latin1");
        }
        up.write(d);
      });
      up.on("data", (d) => {
        if (pair.frozen) return;
        this.bytesToPhone += d.length;
        client.write(d);
      });
      const end = () => {
        if (pair.frozen) return;
        client.destroy();
        up.destroy();
        this.pairs.delete(pair);
      };
      for (const s of [client, up]) {
        s.on("close", end);
        s.on("error", end);
      }
    });
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.port = (this.server.address() as net.AddressInfo).port;
  }

  /** Every open connection stops passing bytes and never closes: a half-open link. */
  freezeAll() {
    for (const p of this.pairs) p.frozen = true;
  }

  dropAll() {
    for (const p of this.pairs) {
      p.frozen = false;
      p.client.destroy();
      p.up.destroy();
    }
    this.pairs.clear();
  }

  close() {
    for (const p of this.pairs) {
      p.client.destroy();
      p.up.destroy();
    }
    this.server.close();
  }
}

// ---------- the real host ----------

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise((r) => s.close(r));
  return port;
}

let hostRuns = 0;
function startHost(root: string): { proc: ChildProcess; pipe: string } {
  hostRuns += 1;
  const pipe =
    process.platform === "win32"
      ? `\\\\.\\pipe\\pegasus-harness-${process.pid}-${hostRuns}`
      : path.join(tmpdir(), `ph-harness-${process.pid}-${hostRuns}.sock`);
  const proc = spawn(
    HOST_BIN,
    [
      "--endpoint",
      pipe,
      "--sessions-root",
      root,
      "--idle-exit-secs",
      "600",
      "--log-dir",
      path.join(root, "logs"),
    ],
    {
      stdio: "ignore",
      windowsHide: true,
    },
  );
  children.add(proc);
  return { proc, pipe };
}

// ---------- the two clients, behind one shape ----------

interface Client {
  text(): string;
  send(text: string, key: string): Promise<unknown>;
  stop(): void;
  /** Simulated re-renders: components whose selected value changed, per published change. */
  renders: number;
  /** Time spent in the client's own receive handler. */
  cpuMs: number;
  onText?: (len: number) => void;
}

/** The old client from the base commit, with RN-like XMLHttpRequest on Node's http. */
async function oldClient(url: string): Promise<Client> {
  const dir = mkdtempSync(path.join(tmpdir(), "old-client-"));
  for (const f of ["client.ts", "sse.ts"]) {
    const src = execFileSync("git", ["show", `${BASE}:apps/mobile/src/api/${f}`], {
      encoding: "utf8",
    });
    writeFileSync(path.join(dir, f), src.replace('from "./sse"', 'from "./sse.ts"'));
  }
  const timing = { cpuMs: 0 };
  class NodeXhr {
    status = 0;
    responseText = "";
    onprogress: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onabort: (() => void) | null = null;
    onload: (() => void) | null = null;
    private url = "";
    private headers: Record<string, string> = {};
    private req: http.ClientRequest | undefined;
    private aborted = false;
    open(_m: string, u: string) {
      this.url = u;
    }
    setRequestHeader(k: string, v: string) {
      this.headers[k] = v;
    }
    send() {
      const u = new URL(this.url);
      this.req = http.request(
        { host: u.hostname, port: u.port, path: u.pathname, headers: this.headers },
        (res) => {
          this.status = res.statusCode ?? 0;
          res.setEncoding("utf8");
          res.on("data", (d: string) => {
            // RN appends every chunk to responseText, which the client then slices.
            this.responseText += d;
            const t0 = now();
            this.onprogress?.();
            timing.cpuMs += now() - t0;
          });
          res.on("end", () => !this.aborted && this.onload?.());
          res.on("error", () => !this.aborted && this.onerror?.());
        },
      );
      this.req.on("error", () => !this.aborted && this.onerror?.());
      this.req.end();
    }
    abort() {
      this.aborted = true;
      this.req?.destroy();
      this.onabort?.();
    }
  }
  (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = NodeXhr;
  const { PegasusClient } = (await import(pathToFileURL(path.join(dir, "client.ts")).href)) as {
    PegasusClient: new (p: object) => {
      invoke<T>(m: string, ...a: unknown[]): Promise<T>;
      invokeOnce<T>(k: string, m: string, ...a: unknown[]): Promise<T>;
      follow(
        e: (ev: never) => void,
        s: (st: { state: string; resumed?: boolean }) => void,
      ): { stop(): void };
    };
  };
  const client = new PegasusClient({ url, token: TOKEN, hostName: "PC" });
  let live: LiveState = initialLiveState;
  const self: Client = {
    text: () => (live.transcript?.transcript[0] as { text?: string } | undefined)?.text ?? "",
    send: (text, key) => client.invokeOnce(key, "sendText", text),
    stop: () => stream.stop(),
    renders: 0,
    get cpuMs() {
      return timing.cpuMs;
    },
  };
  const feed = (input: LiveInput) => {
    const r = reduceLive(live, input);
    if (r.live !== live) {
      // The old provider: every change re-rendered every usePegasus consumer (CONSUMERS of them).
      self.renders += CONSUMERS.length;
      live = r.live;
      self.onText?.(self.text().length);
    }
    if (r.pullTranscript)
      client
        .invoke("getSelectedTranscript")
        .then((t) => feed({ kind: "pulledTranscript", transcript: t as never }))
        .catch(() => undefined);
  };
  const stream = client.follow(
    (event) => feed({ kind: "event", event }),
    (s) => {
      if (s.state === "live" && !s.resumed) {
        feed({ kind: "streamOpened" });
        client.invoke("useStatePatches").catch(() => undefined);
      }
    },
  );
  return self;
}

/**
 * What is mounted while a chat is open (the chat list stays under it in the stack), with what each
 * reads from the store after this branch (usePegasus selectors).
 */
type View = ReturnType<ReturnType<typeof createStore>["get"]>;
const target = { workspaceId: "w", sessionId: "s" };
const CONSUMERS: ((v: View) => unknown)[][] = [
  [(v) => v.pairing], // App Root
  [(v) => v.status, (v) => v.pairing], // DemoDirector
  [(v) => v.pairing, (v) => v.state], // ChatLinkHandler
  [(v) => v.state, (v) => v.status, (v) => v.pairing], // ChatsScreen
  [(v) => v.status, (v) => v.pairing?.hostName, (v) => v.state], // ConnectionBanner
  [(v) => v.state, (v) => v.status, (v) => v.transcript, (v) => v.cached(target) ?? null], // ChatScreen
  [(v) => v.state], // AgentsPill (useChatAgents)
];

async function newClient(url: string): Promise<Client> {
  const timing = { cpuMs: 0 };
  const store = createStore({
    readSnapshot: async () => null,
    writeSnapshot: async () => undefined,
    forgetSnapshot: () => undefined,
    savePairing: async () => undefined,
    forgetPairing: async () => undefined,
    open: (u, headers) => {
      const ws = new (WebSocket as unknown as new (u: string, o: object) => WebSocket)(u, {
        headers,
      });
      const socket: Socket = {
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        send: (d) => ws.readyState === 1 && ws.send(d),
        close: () => ws.close(),
      };
      ws.onopen = () => socket.onopen?.();
      ws.onerror = (e) => socket.onerror?.(e);
      ws.onclose = () => socket.onclose?.();
      // Time the link's own handler, like the old client's onprogress.
      ws.onmessage = (e) => {
        const t0 = now();
        socket.onmessage?.({ data: e.data });
        timing.cpuMs += now() - t0;
      };
      return socket;
    },
    probe: async (u, token) =>
      (await fetch(u, { headers: { Authorization: `Bearer ${token}` } })).status,
  });
  const text = () =>
    (store.get().transcript?.transcript[0] as { text?: string } | undefined)?.text ?? "";
  let selected = CONSUMERS.map((sels) => sels.map((s) => s(store.get())));
  const self: Client = {
    text,
    send: (t, key) => store.call("sendText", [t], key),
    stop: () => store.setPairing(null),
    renders: 0,
    get cpuMs() {
      return timing.cpuMs;
    },
  };
  // useSyncExternalStore: a component re-renders when any selector's value is not Object.is-equal.
  let lastStatus = "";
  store.subscribe(() => {
    const v = store.get();
    if (process.env.HARNESS_DEBUG && JSON.stringify(v.status) !== lastStatus) {
      lastStatus = JSON.stringify(v.status);
      console.error("status", lastStatus, "text", text().length);
    }
    const next = CONSUMERS.map((sels) => sels.map((s) => s(v)));
    next.forEach((vals, i) => {
      if (vals.some((x, j) => !Object.is(x, selected[i]![j]))) self.renders += 1;
    });
    selected = next;
    self.onText?.(text().length);
  });
  store.setPairing({ url, token: TOKEN, hostName: "PC" });
  return self;
}

// ---------- runs ----------

const stats = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) =>
    Number((s[Math.min(s.length - 1, Math.floor(p * s.length))] ?? NaN).toFixed(1));
  return { n: s.length, p50: q(0.5), p95: q(0.95), max: q(1) };
};

/** How long after `since` the client shows everything the desktop had published by then. */
async function caughtUp(
  c: Client,
  d: Desktop,
  since: number,
  timeoutMs: number,
): Promise<number | null> {
  if (since > now()) await sleep(since - now());
  const t0 = now();
  while (now() - t0 < timeoutMs) {
    const want = d.lenAt(since);
    if (want > 0 && c.text().length >= want) return Math.round(now() - since);
    await sleep(10);
  }
  return null;
}

async function run(kind: "old" | "new") {
  const root = mkdtempSync(path.join(tmpdir(), `harness-${kind}-`));
  mkdirSync(path.join(root, "logs"), { recursive: true });
  const port = await freePort();
  let host = startHost(root);
  const desktop = new Desktop();
  await desktop.connect(host.pipe, port);
  desktop.startStreaming();
  const proxy = new Proxy(port);
  await proxy.listen();
  const url = `http://127.0.0.1:${proxy.port}`;
  const client = kind === "old" ? await oldClient(url) : await newClient(url);
  const out: Record<string, unknown> = { kind };
  if ((await caughtUp(client, desktop, now() + 300, 20_000)) === null)
    throw new Error(`${kind}: never connected`);

  // Steady streaming: latency from the desktop's publish to the client's change, bytes, renders.
  const lat: number[] = [];
  client.onText = (len) => {
    const at = desktop.publishedAt(len);
    if (at !== undefined) lat.push(clock() - at);
  };
  const steadyMs = QUICK ? 4_000 : 10_000;
  const [b0, r0, c0, s0] = [proxy.bytesToPhone, client.renders, client.cpuMs, desktop.seq];
  await sleep(steadyMs);
  const events = desktop.seq - s0;
  client.onText = undefined;
  out.steady = {
    events,
    latencyMs: stats(lat),
    bytesPerEvent: Math.round((proxy.bytesToPhone - b0) / events),
    rendersPerEvent: Number(((client.renders - r0) / events).toFixed(2)),
    clientCpuMsPerEvent: Number(((client.cpuMs - c0) / events).toFixed(3)),
  };

  const faults: Record<string, unknown> = {};
  const sendDuring = (name: string) => {
    const text = `${kind}-${name}`;
    const t0 = now();
    const result = client.send(text, `key-${kind}-${name}-0001`).then(
      () => ({ outcome: "delivered", afterMs: Math.round(now() - t0) }),
      (e: Error) => ({ outcome: `rejected: ${e.message}`, afterMs: Math.round(now() - t0) }),
    );
    return async () => {
      const r = await Promise.race([
        result,
        sleep(60_000).then(() => ({ outcome: "no answer in 60 s", afterMs: 60_000 })),
      ]);
      return { ...r, desktopCalls: desktop.sends.get(text) ?? 0 };
    };
  };

  // 1. The connection closes cleanly (PC sleep, Wi-Fi handover with a reset).
  {
    const t0 = now();
    proxy.dropAll();
    faults.drop = { recoveryMs: await caughtUp(client, desktop, t0 + 300, 120_000) };
  }
  // 2. No network for N s: open links go silent (no close), new connects fail at once.
  for (const secs of OFFLINE) {
    proxy.freezeAll();
    proxy.down = true;
    const sent = sendDuring(`offline${secs}`);
    await sleep(secs * 1000);
    proxy.down = false;
    const restored = now();
    faults[`offline${secs}s`] = {
      recoveryAfterRestoreMs: await caughtUp(client, desktop, restored, 180_000),
      send: await sent(),
    };
    console.error(kind, `offline${secs}s`, JSON.stringify(faults[`offline${secs}s`]));
  }
  // 3. Half-open: the link stops passing bytes but nothing errors; new connections work.
  {
    const t0 = now();
    proxy.freezeAll();
    faults.halfOpen = { recoveryMs: await caughtUp(client, desktop, t0 + 300, 180_000) };
  }
  // 4. Pegasus on the PC restarts (new host run: the resume log is gone).
  {
    host.proc.kill();
    children.delete(host.proc);
    await sleep(1_000);
    host = startHost(root);
    await desktop.connect(host.pipe, port);
    const restored = now();
    faults.hostRestart = {
      recoveryAfterRestartMs: await caughtUp(client, desktop, restored, 180_000),
    };
  }
  // 5. The link drops while a send is in flight on the PC: it must arrive exactly once.
  {
    desktop.sendDelayMs = 1_500;
    const sent = sendDuring("inflight");
    await sleep(300);
    proxy.dropAll();
    faults.dropDuringSend = await sent();
    desktop.sendDelayMs = 0;
  }
  out.faults = faults;
  client.stop();
  desktop.stop();
  proxy.close();
  host.proc.kill();
  children.delete(host.proc);
  return out;
}

const kinds = which === "both" ? (["old", "new"] as const) : ([which] as ("old" | "new")[]);
const results = [];
for (const kind of kinds) results.push(await run(kind));
console.log(JSON.stringify(results, null, 2));
process.exit(0);
