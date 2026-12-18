// Session store and phone sync costs, TS (pi SessionManager) vs the Rust host, on real session files.
// Build and run: see docs/rust-port-plan.md "Reproduce".
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { HostClient } from "@pi-gui/host-protocol";
import { transcriptFromSession } from "../../../packages/pi-sdk-driver/src/session-supervisor-utils";
import { diffDesktopState } from "../../../apps/desktop/contracts/state-patch";
import { transcriptChange } from "../../../apps/desktop/electron/remote/remote-state-delta";
import {
  createEmptyDesktopAppState,
  type DesktopAppState,
} from "../../../apps/desktop/contracts/desktop-state";

const [fixture, hostBin, out, runsArg = "15"] = process.argv.slice(2);
const RUNS = Number(runsArg);
const sessionsRoot = join(fixture, "sessions");
const files = readdirSync(sessionsRoot)
  .flatMap((d) => readdirSync(join(sessionsRoot, d)).map((f) => join(sessionsRoot, d, f)))
  .filter((f) => f.endsWith(".jsonl"))
  .map((f) => ({ f, size: statSync(f).size }))
  .sort((a, b) => b.size - a.size);
const largest = files[0]!;
const PIN = "pi.extension-pin.v1";

const stats = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]!;
  return {
    n: s.length,
    median: +q(0.5).toFixed(2),
    p95: +q(0.95).toFixed(2),
    min: +s[0]!.toFixed(2),
    max: +s.at(-1)!.toFixed(2),
  };
};
async function time(runs: number, fn: () => unknown | Promise<unknown>): Promise<number[]> {
  const xs: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t = performance.now();
    await fn();
    xs.push(performance.now() - t);
  }
  return xs;
}
const results: Record<string, unknown> = {
  largest: { file: largest.f, bytes: largest.size },
  files: files.length,
  runs: RUNS,
};
const record = (k: string, xs: number[], extra: object = {}) => {
  results[k] = { ...stats(xs), ...extra };
  console.log(k, JSON.stringify(results[k]));
};

// 1. TS path: pi opens and parses the whole file, then the driver projects the transcript.
let items: ReturnType<typeof transcriptFromSession> = [];
record("ts.open", await time(RUNS, () => SessionManager.open(largest.f)));
const sm = SessionManager.open(largest.f);
record("ts.project", await time(RUNS, () => (items = transcriptFromSession(sm))), {
  rows: items.length,
});
record(
  "ts.open+project",
  await time(RUNS, () => transcriptFromSession(SessionManager.open(largest.f))),
);
const needle = "pegasus-host";
let hits = 0;
record(
  "ts.search",
  await time(RUNS, () => {
    hits = 0;
    for (const it of items) if (JSON.stringify(it).includes(needle)) hits++;
  }),
  { needle, hits },
);

// 2. Rust host on a private pipe: the same file via session.context, then index.list over all files.
const ep = `\\\\.\\pipe\\pegasus-bench-${process.pid}`;
mkdirSync(join(fixture, "..", "bench", "logs"), { recursive: true });
const hostStart = performance.now();
const cacheFile = join(fixture, "..", "bench", `index-cache-${process.pid}.json`);
const hostArgs = [
  "--endpoint",
  ep,
  "--sessions-root",
  sessionsRoot,
  "--cache",
  cacheFile,
  "--log-dir",
  join(fixture, "..", "bench", "logs"),
  "--idle-exit-secs",
  "5",
];
const c = await HostClient.attach({
  endpoint: ep,
  launch: { binary: hostBin, args: hostArgs },
  client: "bench",
  appVersion: "bench",
  replaceMismatched: false,
  connectTimeoutMs: 10_000,
} as never);
results["host.attach"] = { ms: +(performance.now() - hostStart).toFixed(2) };
{
  const dirs = readdirSync(sessionsRoot).map((d) => join(sessionsRoot, d));
  const t = performance.now();
  const each = await Promise.all(
    dirs.map(async (dir) => {
      await c.call("index.list", { dir });
      return performance.now() - t;
    }),
  );
  results["rust.index.list.coldPerDirParallel"] = {
    dirs: dirs.length,
    firstMs: +Math.min(...each).toFixed(1),
    lastMs: +Math.max(...each).toFixed(1),
  };
  console.log(
    "rust.index.list.coldPerDirParallel",
    JSON.stringify(results["rust.index.list.coldPerDirParallel"]),
  );
}
for (const [k, m, p] of [
  ["rust.index.list.first", "index.list", {}],
  ["rust.context.first", "session.context", { path: largest.f, pinType: PIN }],
] as const) {
  const t = performance.now();
  const r = (await c.call(m as never, p as never)) as { sessions?: unknown[] };
  results[k] = { ms: +(performance.now() - t).toFixed(2), sessions: r.sessions?.length };
  console.log(k, JSON.stringify(results[k]));
}
let ctxEntries = 0;
record(
  "rust.context",
  await time(RUNS, async () => {
    const r = await c.call("session.context", { path: largest.f, pinType: PIN });
    ctxEntries = r.entries.length;
  }),
  { entries: ctxEntries },
);
const fromHost = await c.call("session.context", { path: largest.f, pinType: PIN });
record(
  "rust.context+project",
  await time(RUNS, async () => {
    const r = await c.call("session.context", { path: largest.f, pinType: PIN });
    transcriptFromSession({
      buildContextEntries: () => [...r.entries],
      getBranch: () => [...r.pins],
    } as never);
  }),
);
const tsRows = transcriptFromSession(sm).length;
const rsRows = transcriptFromSession({
  buildContextEntries: () => [...fromHost.entries],
  getBranch: () => [...fromHost.pins],
} as never).length;
results["parity.rows"] = { ts: tsRows, rust: rsRows, equal: tsRows === rsRows };
record(
  "rust.slice200",
  await time(RUNS, () =>
    c.call("session.slice", { path: largest.f, pinType: PIN, start: 0, count: 200 }),
  ),
);
record("rust.index.list(all)", await time(RUNS, () => c.call("index.list", {})));
let listed = 0;
const dirs = readdirSync(sessionsRoot).map((d) => join(sessionsRoot, d));
record(
  "ts.list(all)",
  await time(Math.min(RUNS, 5), async () => {
    listed = 0;
    for (const d of dirs) listed += (await SessionManager.listAll(d)).length;
  }),
  { sessions: listed },
);
{
  const { pid } = await c.call("status", {});
  const ws = execFileSync(
    "pwsh",
    [
      "-NoProfile",
      "-Command",
      `(Get-Process -Id ${pid}).WorkingSet64; (Get-Process -Id ${pid}).PeakWorkingSet64`,
    ],
    { encoding: "utf8" },
  )
    .trim()
    .split(/\r?\n/)
    .map(Number);
  results["host.rssAfterLoad"] = {
    rssMB: Math.round(ws[0]! / 2 ** 20),
    peakMB: Math.round(ws[1]! / 2 ** 20),
  };
  console.log("host.rssAfterLoad", JSON.stringify(results["host.rssAfterLoad"]));
}
await c.call("shutdown", { reason: "bench done", force: true });
c.close();
await new Promise((r) => setTimeout(r, 1500));

// Host start: process launch to the first answered call, a fresh process and pipe each run.
record(
  "host.start->hello",
  await time(RUNS, async () => {
    const e = `\\\\.\\pipe\\pegasus-bench-start-${process.pid}-${Math.random().toString(36).slice(2)}`;
    const h = await HostClient.attach({
      endpoint: e,
      launch: {
        binary: hostBin,
        args: ["--endpoint", e, "--sessions-root", sessionsRoot, "--idle-exit-secs", "5"],
      },
      client: "bench",
      appVersion: "bench",
      replaceMismatched: false,
      connectTimeoutMs: 10_000,
    } as never);
    await h.call("status", {});
    await h.call("shutdown", { reason: "bench", force: true });
    h.close();
  }),
);

// 3. Phone sync: one streamed token changes one session's preview and the open transcript's last row.
const ws = (id: string, n: number) => ({
  id,
  name: id,
  path: `D:/w/${id}`,
  lastOpenedAt: "2026-12-01T00:00:00.000Z",
  kind: "primary" as const,
  sessions: Array.from({ length: n }, (_, i) => ({
    id: `${id}-${i}`,
    title: `Chat ${i}`,
    updatedAt: "2026-12-01T00:00:00.000Z",
    preview: "x".repeat(120),
    status: "idle" as const,
    hasUnseenUpdate: false,
  })),
});
const base: DesktopAppState = {
  ...createEmptyDesktopAppState(),
  revision: 1,
  workspaces: Array.from({ length: 12 }, (_, i) => ws(`w${i}`, 40)),
};
const stateBytes = Buffer.byteLength(JSON.stringify(base));
const tick = (s: DesktopAppState, k: number): DesktopAppState => {
  const w = s.workspaces[3]!;
  const sessions = w.sessions.map((x, i) =>
    i === 0 ? { ...x, preview: `token ${k}`, status: "running" as const } : x,
  );
  return {
    ...s,
    revision: s.revision + 1,
    workspaces: s.workspaces.map((x, i) => (i === 3 ? { ...w, sessions } : x)),
  };
};
let prev = base,
  patchBytes = 0;
record(
  "phone.diffState",
  await time(RUNS * 20, () => {
    const next = tick(prev, prev.revision);
    const p = diffDesktopState(prev, next, 1);
    patchBytes = Buffer.byteLength(JSON.stringify(p));
    prev = next;
  }),
  { stateBytes, patchBytes },
);
const tr = { workspaceId: "w3", sessionId: "w3-0", transcript: items as never[] };
let deltaBytes = 0;
record(
  "phone.transcriptDelta",
  await time(RUNS * 20, () => {
    const last = tr.transcript.at(-1) as Record<string, unknown>;
    const next = {
      ...tr,
      transcript: [
        ...tr.transcript.slice(0, -1),
        { ...last, text: `${String(last.text ?? "")}x` },
      ] as never[],
    };
    const d = transcriptChange(tr, next, 1);
    deltaBytes = typeof d === "string" ? 0 : Buffer.byteLength(JSON.stringify(d));
  }),
  { rows: tr.transcript.length, deltaBytes },
);
record("phone.fullStateStringify", await time(RUNS * 20, () => JSON.stringify(prev)));

writeFileSync(out, JSON.stringify(results, null, 2));
process.exit(0);
