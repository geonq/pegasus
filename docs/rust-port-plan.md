# Rust port plan: what to move next, measured

Goal: decide which non-UI part of Pegasus to port to Rust next, using measurements from this Windows
machine (2026-12-18, app 1.1.5, host 1.1.5, Electron 43.7.11, Node 24.22). This document only measures;
it ports nothing.

## The premise was half out of date

The background host is already Rust. `crates/pegasus-host` (9,477 lines) and `crates/pegasus-core`
(2,249 lines) are what the live app runs: the process list shows
`D:\Pi\pi-ecosystem\.state\agent\host-bin\1.1.5\pegasus-host.exe --endpoint \\.\pipe\pegasus-host-… --sessions-root … --cache …pegasus-index-cache.json`.
`apps/pegasus-rs` is the stub, and nothing starts it. The host already owns:

- the session index (`index.list`);
- session reads (`session.context`, `.slice` and `.tail`), in `crates/pegasus-core/src/rpc.rs` and `session.rs`;
- terminals, Git review, usage, atlas and quick commands;
- the phone and Mac remote API, including the phone WebSocket `GET /v1/ws` (`crates/pegasus-host/src/remote/ws.rs`, `phone.rs`, `remote.rs`).

`docs/architecture.md` "Rust backend host" says the same. Still in TypeScript are:

- agent runs, the pi SDK and application state, all in Electron main: `packages/pi-sdk-driver`, `apps/desktop/electron/application/app-store.ts` and `app-startup.ts`;
- the phone state diff (`apps/desktop/contracts/state-patch.ts`, `apps/desktop/electron/remote/remote-state-delta.ts`), which runs in Electron main. The host only relays its result.

So "port the session store and the phone sync first" means only one thing now: the parts of them
that are still TypeScript. The numbers below show those parts are not where the time goes.

## Processes (live, `Get-CimInstance Win32_Process`)

| Process                   | Exe                                                           | Code it runs                                               | Idle CPU over 60 s | Working set (private)                  |
| ------------------------- | ------------------------------------------------------------- | ---------------------------------------------------------- | ------------------ | -------------------------------------- |
| Electron main (pid 15800) | `D:\Pi\app\Pegasus.exe`                                       | `apps/desktop/electron`, `packages/*`, pi SDK, agent turns | 1.58 s             | 326–867 MB (377–583 MB), peak 2,032 MB |
| GPU (14280)               | `Pegasus.exe --type=gpu-process`                              | Chromium                                                   | 12.73 s            | 139–166 MB                             |
| Renderers ×4              | `Pegasus.exe --type=renderer`                                 | `apps/desktop/src` (React)                                 | 0.00 s             | 82–357 MB                              |
| Network utility           | `Pegasus.exe --type=utility`                                  | Chromium                                                   | 0.00 s             | 56 MB                                  |
| Host (2676)               | `pegasus-host.exe` (Rust)                                     | `crates/pegasus-host`                                      | 0.00 s             | 15–57 MB (50 MB), peak 258 MB          |
| Agent tool shells         | `pwsh.exe` under `pi-restricted.exe`                          | `pi-ecosystem/scripts/run-agent-command.ps1`               | n/a                | ~89 MB each                            |
| Tool bridge               | `Pegasus.exe …antigravity-tool-bridge.mjs` (Electron as Node) | `pi-ecosystem/src`                                         | n/a                | 102 MB                                 |
| Mac tunnel                | `node.exe …mac-backend-tunnel.mjs`                            | `pi-ecosystem/scripts`                                     | n/a                | 22–39 MB                               |

There is no separate agent-runtime worker. Agent turns run in Electron main. The only workers are
`provider-module-warmup.ts:41` and `codex-limits.ts:177`. Over its whole uptime, main used 577 CPU-s
in 2,839 s (about 20% of one core); the host used 3 CPU-s.

## Measurement table

Every number has n runs, with the median and p95. "Ours" means CPU in our code. "Wait" means disk,
child processes or the network.

| Component                                                         | Language                               | Measured cost (median / p95)                                                                       | Share of user-visible latency                                           | Crash or bug count (30 d)                          | Expected Rust gain (reason)                                                                                                     | Port effort      |
| ----------------------------------------------------------------- | -------------------------------------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| Session read: open the 23 MB session, then project it             | TS fallback (pi `SessionManager.open`) | 87 / 99 ms (n=20)                                                                                  | 0: the host path is used                                                | 0 crashes; 6 fix commits in `pi-sdk-driver`        | already done: the host path takes 43 ms. That is 2.0x, and the result is identical (163 rows in both, `parity.rows.equal=true`) | none             |
| Session read via the host (`session.context`, then TS projection) | Rust + TS                              | 43 / 45 ms (n=20); the projection is 1.3 / 2.1 ms of that                                          | under 3% of a chat switch                                               | included in the host row                           | the remaining 1.3 ms is TS projection; porting it saves ≤ 1 ms                                                                  | small, no value  |
| Transcript search (163 rows)                                      | TS                                     | 1.8 / 2.0 ms (n=20)                                                                                | negligible                                                              | 0                                                  | under 2 ms                                                                                                                      | small, no value  |
| Session index, warm (`index.list`, 51 files, 256 MB)              | Rust                                   | 15 / 15 ms (n=20)                                                                                  | negligible                                                              | 0                                                  | already Rust; pi's TS lister takes 987–1,043 ms (n=5), a 68x gap                                                                | none             |
| Session index, cold with `--cache` on (app start)                 | Rust                                   | 0.1–14 s (n=6, `index-probe.ts`); 3.1–3.5 s in the first app start; 1.7–2.1 s in later cold starts | **largest single item in a cold start: 35–60% of time to first window** | 0 crashes, but an unlogged latency bug (see below) | not a port: fix the Rust cache write                                                                                            | small (Rust fix) |
| Phone state patch (diff 480 sessions)                             | TS in Electron main                    | 0.01 / 0.03 ms (n=400); the patch is 338 B against a 120 KB state                                  | negligible                                                              | 2 fix commits in state-patch and remote            | under 0.05 ms per update; the gain is not measurable                                                                            | medium; no value |
| Phone transcript delta                                            | TS                                     | 0.04 / 0.06 ms (n=400), 1,268 B                                                                    | negligible                                                              | as above                                           | same                                                                                                                            | medium; no value |
| Worktree refresh at start                                         | TS, waiting on `git`                   | 0.85 / 1.03 s warm (n=9); 1.1 s cold                                                               | 30–35% of a warm start, after the window shows                          | not counted                                        | little: this is waiting on git child processes, not CPU. Moving it into the host could run it concurrently and cache it         | medium           |
| `persist ui state` at start                                       | TS, disk writes                        | 0.09–0.42 s warm; up to 1.4 s cold                                                                 | 10–25%, after the window                                                | not counted                                        | none from the language: it is write and fsync time                                                                              | n/a              |
| App start: first window, warm                                     | Electron + TS                          | 1,681 / 2,081 ms (n=9)                                                                             | 100% of start                                                           | 1 app hang (2026-11-21, `AppHangB1`)               | main imports alone take ~930 ms (`startup.log`); Rust does not touch that                                                       | n/a              |
| App start: first window, cold profile                             | Electron + TS + Rust                   | 3,866 / 5,704 ms (n=5); sidebar 4,787 / 6,710 ms                                                   | 100% of start                                                           | as above                                           | about 1.7–3.5 s of it is the cold index row above                                                                               | see that row     |
| Host start until the first answer                                 | Rust                                   | 48 / 62 ms (n=20)                                                                                  | small                                                                   | 1 crash (2026-12-02, 0xc0000409)                   | already Rust                                                                                                                    | none             |
| Main-process memory                                               | Electron + TS                          | 216 / 260 MB RSS, 41 / 69 MB JS heap in a fresh profile (n=9); live 326–867 MB                     | n/a                                                                     | 1 leak report (RADAR, 2026-11-23)                  | the heap is pi SDK, transcripts and state; Rust frees it only if agent runs leave Electron                                      | large            |
| Agent turn: model wait                                            | network                                | 10.8 s median, 95.7 s p95 per model call (n=10,785)                                                | **~52% of turn time**                                                   | n/a                                                | none: this is provider latency                                                                                                  | n/a              |
| Agent turn: tool wait                                             | child processes                        | 2.9 s median, 96.6 s p95 per tool call (n=11,943); `project_shell` is 84% of tool time             | **~48% of turn time**                                                   | n/a                                                | none: this is pwsh, git and build time                                                                                          | n/a              |
| Agent turn: our code                                              | TS                                     | 1.58 s of main CPU per idle minute; 577 CPU-s over 47 min live                                     | under 2% of turn time (inferred)                                        | n/a                                                | small                                                                                                                           | large            |

## What each number measures

- **Session read, 87 ms in TS and 43 ms in Rust.** Both read the whole 23 MB file from the OS cache.
  TS is limited by `JSON.parse` of every line in pi's `SessionManager.open`. Rust parses only the
  `type`, `id` and `parentId` fields (`session.rs` `Meta`) and passes entries through as raw bytes.
  The 43 ms is mostly the named-pipe transfer and the JSON decode of 294 raw entries on the Node side,
  so it measures our code, not the network. Unverified: the split between pipe time and decode time.
  A `--cpu-prof` run of the bench would settle it.
- **Phone patch, 0.01 ms.** `diffDesktopState` returns early on identity for every unchanged
  workspace (`state-patch.ts:valueEqual`). The cost grows with the changed sessions, not with state
  size. It measures our CPU, on synthetic state shaped like the real one: 12 workspaces with 40 chats
  each. Unverified: the real live state size. `getState()` on the live app would settle it; the
  sandbox blocks the live profile.
- **Cold index, 0.1–14 s.** The same 51 files take 99–116 ms without `--cache`, in 3 of 3 runs.
  With `--cache`, the same calls took 109 ms to 14,058 ms. The app always passes `--cache`
  (`packages/host-protocol/src/shared.ts`, `attachOptions`). `crates/pegasus-core/src/index.rs:269-305`
  rewrites the whole 186 KB cache with a write-then-rename after every `list_paths` that changed
  anything. Startup sends 11 parallel `index.list {dir}` calls, which means 11 whole-cache rewrites,
  serialized by the session mutex in `host.rs:256`. The host logged each call as `host.call.slow`
  (788–1,354 ms, `agent/logs/host-events.ndjson`). Writing and renaming 186 KB on `D:\pf` took
  1.4–2.2 ms normally, but 36–4,840 ms in 3 of 30 tries, so the tail is disk or antivirus latency
  that the rewrites multiply. This measures waiting on the disk, triggered by our own write pattern.
- **Start.** `startup.log` shows ~930 ms before `main imports loaded`. That is Electron and the
  bundle load, which no Rust port touches. The warm window then appears ~700 ms later. Worktree
  refresh runs after the window and waits on `git` child processes.
- **Turn split.** Taken from pi's own timestamps over 55 real session files (`turn-split.mjs`). The
  model share is the time from the previous entry to the assistant message, so it includes our
  pre-request work. The main-process CPU numbers bound that work at a few percent. This counts
  waiting on the network and on child processes, not our code.
- **Memory.** These are working sets from `Get-Process`. Renderers and GPU are Chromium; the Rust
  host stays at 10–57 MB under load (peak 59 MB in the bench).

## Crash and restart history (Windows Application log, last 30 days)

`Get-WinEvent -FilterHashtable @{LogName='Application'; StartTime=(Get-Date).AddDays(-30); Id=1000,1001,1002}`
filtered to Pegasus and the host:

| Date             | Process                                           | Event                                                    | Cause                                                                                                                                                                                                                                                       |
| ---------------- | ------------------------------------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-12-02 16:56 | `pegasus-host.exe` (in `D:\Pi\app\resources\bin`) | 1000 crash, `0xc0000409` (Rust `panic=abort` lands here) | Unverified. Commit `82dd6c30` on the same day, 18:11 ("Python atlas parser no longer panics on non-ASCII text") is the likely fix. Reading the `PANIC` line in `agent/logs/pegasus-host.log` from that day would settle it; the sandbox denies that folder. |
| 2026-11-23 08:25 | `Pegasus.exe` 1.1.1                               | `RADAR_PRE_LEAK_64`                                      | Windows memory-leak heuristic; no stack                                                                                                                                                                                                                     |
| 2026-11-21 23:29 | `Pegasus.exe` 1.1.1                               | 1002 `AppHangB1`                                         | The main thread blocked; the stack is not in the event                                                                                                                                                                                                      |

So in 30 days there was 1 host crash, 1 app hang and 0 app crashes. Commits since 2026-11-18 that
look like fixes: Rust host 5 of 22, Electron main 10 of 42, `pi-sdk-driver` 6 of 15, state patch and
remote 2 of 12, mobile 30 of 97.

## Port order

The numbers say not to start with the session store and the phone sync. Their TypeScript remainder
costs 1–2 ms and 0.01–0.04 ms. A port cannot show a user-visible gain there, and a 2x speedup on
0.01 ms is not a success bar worth paying for. The order instead:

1. **Fix the host's index cache write (Rust, not a port).**
   - Interface kept: `index.list` params and results, and the cache file format (`CACHE_FORMAT`).
   - Change: write the cache once per batch (debounced or on idle) instead of after each `list_paths`.
   - Parity test: `crates/pegasus-core/tests/store.rs`, plus `index-probe.ts` comparing the result sets with and without `--cache`.
   - Success bar: a cold-profile `workspace sync (11 workspaces)` ≤ 300 ms at p95 over 10 cold starts (now 1.7–3.5 s), and no `host.call.slow` for `index.list` in `host-events.ndjson`.
2. **Move the worktree refresh into the host, concurrently and cached.** It is the largest warm-start item (0.85 s).
   - Interface kept: `WorkspaceOwner.syncAndListWorktrees` result shape.
   - Parity test: the same `WorktreeRecord[]` from TS and from the host for every `D:\pf\ws` workspace and for `D:\Pi\pi-gui`, which has worktrees.
   - Success bar: `refresh workspace worktrees` ≤ 300 ms at the warm p95.
   - What helps here is concurrency and caching the git output, not the language.
3. **Agent runtime as a worker under the host** (the README roadmap). This is the only step that frees main-process memory (216–867 MB) and lets runs survive an app restart.
   - Interface kept: the `SessionDriver` contract in `packages/session-driver`.
   - Parity test: the existing deterministic runtime integration lane, with byte-identical session files written by both.
   - Success bar: zero session-file corruption in a kill-and-restart fuzz test (1,000 random kills during a turn), and main RSS ≤ 150 MB with 5 open chats.
   - The worker stays Node, because pi is a Node SDK. Rust here is the supervisor, not a rewrite of pi.
4. **Phone state diff in the host.** Only after step 3, when the host owns the state anyway.
   - Interface kept: `DesktopStatePatch` v1 on the wire.
   - Parity test: fuzz random state sequences through `diffDesktopState` in TS and Rust, apply each with `applyDesktopStatePatch`, and require deep equality (10,000 cases).
   - Success bar: zero mismatches. The speed is irrelevant at 0.01 ms.

Not to port: transcript projection and search (under 2 ms), and app start before the window (Electron
module load).

## Could not measure

- **Live profile logs and sessions.** The sandbox denies `D:\Pi\pi-ecosystem\.state\agent`, `.state\pi-gui` and `self-update`. That blocks:
  - host `PANIC` lines and `main-thread-stalls.log`;
  - the 30-day restart and install history;
  - the live `startup.log`;
  - the real live state size.

  All session numbers use `D:\pf\fixture`, which holds 55 copied real sessions (256 MB, largest 23 MB).

- **A true cold disk.** There was no OS file-cache flush, because that needs admin rights. "Cold" here means a fresh profile with no index cache and no catalog.
- **The installed app's start.** The runs used the dev build at `D:\Pi\pi-gui\apps\desktop\out` with a hidden window (`PI_APP_TEST_MODE=background`, `--no-sandbox`); the live app was not restarted. The host binary is the installed one (`D:\Pi\app\resources\bin\pegasus-host.exe`, 1.1.5).
- **One live agent turn's CPU profile.** No `--cpu-prof` of main during a real turn was taken. The turn split comes from session timestamps over 22,728 calls.
- **Machine load.** A concurrent `pnpm install` (another agent) ran during some runs. That explains outliers such as the `ts.open` max of 2,994 ms. The medians held steady across 3 bench repeats.

## Reproduce

```powershell
# worktrees have no node_modules: bundle into the main checkout's cache
node scripts/bench/rust-port/build.mjs D:\Pi\pi-gui D:\Pi\pi-gui\node_modules\.cache\rust-port-bench\session-bench.mjs
node scripts/bench/rust-port/build.mjs D:\Pi\pi-gui D:\Pi\pi-gui\node_modules\.cache\rust-port-bench\index-probe.mjs index-probe.ts
$env:PI_CODING_AGENT_DIR='D:\pf\bench\agent'
node D:\Pi\pi-gui\node_modules\.cache\rust-port-bench\session-bench.mjs D:\pf\fixture D:\Pi\app\resources\bin\pegasus-host.exe out.json 20
node D:\Pi\pi-gui\node_modules\.cache\rust-port-bench\index-probe.mjs D:\pf\fixture D:\Pi\app\resources\bin\pegasus-host.exe cache
node scripts/bench/rust-port/startup-bench.mjs D:\Pi\pi-gui D:\pf\fixture D:\pf\bench\startup 10 startup.json
node scripts/bench/rust-port/startup-bench.mjs D:\Pi\pi-gui D:\pf\fixture D:\pf\bench\startup 5 startup-cold.json cold
node scripts/bench/rust-port/turn-split.mjs D:\pf\fixture\sessions turn-split.json
$a = Get-Process -Id <main>,<host>; Start-Sleep 60; Get-Process -Id <main>,<host>   # CPU delta and working set
```

Raw results are in `D:\pf\bench\` (`session-bench*.json`, `startup.json`, `startup-cold.json`, `turn-split.json`).
