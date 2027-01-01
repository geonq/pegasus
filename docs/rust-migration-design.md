# Rust migration design: P3–P6

Goal: move all non-UI code of Pegasus out of Electron main and the pi SDK into the Rust host. The
owner chose this direction; `docs/rust-port-plan.md` holds the measurements. This document is the
how. P1 (index cache, PR #36) and P2 (git service, `task/rust-p2-git-service`) are not planned
again here.

End state: Electron main is a window, IPC and OS-integration relay of under 2,000 lines.
`pegasus-host.exe` owns state, persistence, the phone diff, agent runs, the session writer,
providers, tools, skills, MCP and extensions.

## 0. Ground truth (re-checked 2026-12-19, `geonq/main` = `437229f2`)

| Claim                                                                                                                                                                                                                                                                                                                     | Evidence                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| The host supervises a Node worker only when `PEGASUS_RUNTIME_WORKER` is set, restarts it after 250 ms and sends one framed hello                                                                                                                                                                                          | `crates/pegasus-host/src/runtime.rs:22`, `:47`, `:74-79`                                                                   |
| The worker answers only `hello`, `ping` and `shutdown`                                                                                                                                                                                                                                                                    | `apps/desktop/electron/runtime-worker.ts:27-35`                                                                            |
| Framing is `u32be length + JSON`, 32 MB max                                                                                                                                                                                                                                                                               | `runtime-worker-frames.ts:16-24`, `runtime-worker.ts:7`                                                                    |
| Host wire protocol is v2, request `{v,id,method,params}` with `deny_unknown_fields`                                                                                                                                                                                                                                       | `crates/pegasus-core/src/protocol.rs:12`, `crates/pegasus-host/src/host.rs:77-85`                                          |
| Host methods today: `hello status shutdown index.* session.* terminal.* quickCommands.* review.* usage.scan files.describe atlas.build remote.*`                                                                                                                                                                          | `host.rs:218-390`                                                                                                          |
| Windows transport is a named pipe with `first_pipe_instance(true)`                                                                                                                                                                                                                                                        | `crates/pegasus-host/src/main.rs:215-223`                                                                                  |
| The host detaches with `DETACHED_PROCESS \| CREATE_NEW_PROCESS_GROUP \| CREATE_NO_WINDOW`; no job object exists anywhere                                                                                                                                                                                                  | `crates/pegasus-host/src/detach.rs:13-15`; `git grep -i CreateJobObject` → no hits                                         |
| Atomic write: per-path queue, read+validate existing, temp `<path>.<pid>.<uuid>.tmp`, fsync, copy to `.bak`, rename, 20 retries on EEXIST/EPERM/EACCES/EBUSY (Windows only), best-effort dir fsync; corrupt primary moved to `.corrupt.<uuid>`                                                                            | `apps/desktop/electron/persistence/atomic-file-write.ts:16-63`, `:131-160`, `:163-176`, `:178-190`, `:200-210`, `:222-235` |
| ui-state is schema version 19; an older file is preserved as `<name>.pre-workbench-v<N>.<uuid>.json` before the first v19 write                                                                                                                                                                                           | `persistence/app-store-persistence.ts:146-162`                                                                             |
| `DesktopStatePatch` is wire version 1; `diffDesktopState` / `applyDesktopStatePatch`                                                                                                                                                                                                                                      | `contracts/state-patch.ts:9-10`, `:128`, `:208`                                                                            |
| Phone diff runs in main through `RemoteStatePatcher`                                                                                                                                                                                                                                                                      | `electron/remote/remote-state-delta.ts:100-123`                                                                            |
| pi session writer: header + entries flushed with `openSync(..., "wx")` only once a user/assistant message exists, then `appendFileSync(JSON.stringify(entry)+"\n")`; `_rewriteFile` truncates with `"w"`; the reader appends `"\n"` after a torn last line                                                                | `node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:795-814`, `:755-766`, `:367-368` (pi 1.5.2)     |
| Session format version 3                                                                                                                                                                                                                                                                                                  | same file `:11`                                                                                                            |
| Lease: `<file>.jsonl.lease`, exclusive link, heartbeat TTL/5, TTL 5 min                                                                                                                                                                                                                                                   | `packages/pi-sdk-driver/src/session-lease.ts:8-36`                                                                         |
| Runtime sessions use `ModelRuntime`, `DefaultResourceLoader`, `SessionManager`, `createAgentSession`; 5 Claude slots; shared request budget (48)                                                                                                                                                                          | `pegasus-runtime/pi-ecosystem/src/pi-runtime.mjs:3`, `:20`, `:26`, `:48`, `:61`, `:70`, `:76-77`                           |
| native extension uses `pi.on` for 10 events (`agent_end before_agent_start before_provider_request context session_before_compact session_shutdown session_start tool_call tool_result turn_start`) plus `registerTool registerCommand registerProvider setActiveTools setModel setThinkingLevel appendEntry getAllTools` | regex count over `src/native-extension-core.mjs` (1,537 lines)                                                             |
| The agent shell runs `pwsh.exe` through `pi-restricted.exe`                                                                                                                                                                                                                                                               | `pi-ecosystem/src/scoped-tools.mjs:43-53`, `native/pi-restricted.cs`                                                       |
| App built-in extensions: `pi-gui-thread-orchestration`, `pi-gui-generative-ui`, `pi-gui-scheduled-tasks`; pi add-ons `mcp`, `codemode`, `tool-search`                                                                                                                                                                     | `apps/desktop/electron/main.ts:1530-1546`; `packages/pi-sdk-driver/src/pi-addon-extensions.ts:18-38`                       |
| pi-ai 1.10.0 ships these chat API clients: anthropic-messages, azure-openai-responses, bedrock-converse-stream, google-generative-ai, google-interactions, google-vertex, mistral-conversations, openai-codex-responses, openai-completions, openai-responses, pi-messages; plus image, classifier and decision clients   | `ls node_modules/@earendil-works/pi-ai/dist/api`                                                                           |

Line-count note: the planner's 2,650 for `app-store.ts` is `Measure-Object -Line`, which skips blank
lines. The physical count is 2,875. All counts below are physical (`[IO.File]::ReadAllLines`).

## 1. Inventory

Command (one, as asked; PowerShell):

```powershell
git ls-files apps/desktop/electron apps/desktop/contracts packages |
  ? { $_ -notmatch '(\.test\.|\.spec\.|/tests?/|__tests__|\.md$|\.json$)' -and $_ -match '\.(ts|tsx|mjs|js|cjs|rs)$' } |
  % { "$([IO.File]::ReadAllLines((Resolve-Path $_)).Count)`t$_" }
```

Result: 236 files, 61,402 lines. Targets: **H** = `crates/pegasus-host`, **C** = `crates/pegasus-core`,
**A** = new `crates/pegasus-agent` (P5), **E** = stays in Electron, **D** = deleted (no replacement).

| Area (files, lines)                                                                                                                                                   | Target                                                                                                                                                                                                                                                                                                        | Phase                                                                       | Notes                                                                                                                                                                                                                                                                                                        |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `contracts/` (28, 5,413)                                                                                                                                              | types → C `state.rs` (serde), TS kept for the renderer                                                                                                                                                                                                                                                        | P3                                                                          | `state-patch.ts` (268) + `state-replica.ts` (83) → C `patch.rs`; TS `applyDesktopStatePatch` stays for the renderer and the phone. `ipc.ts` (1,095), `theme.ts` (392), `tool-labels.ts` (236), `generative-ui.ts` (540) stay **E** (renderer-facing). TS types become generated from Rust (`ts-rs`) in P3-03 |
| `electron/main.ts` (2,528)                                                                                                                                            | **E**, shrinks to ~600                                                                                                                                                                                                                                                                                        | P6                                                                          | window boot, tray, protocol handlers; store wiring and driver options (`:1516-1560`) leave                                                                                                                                                                                                                   |
| `electron/preload.ts` (953)                                                                                                                                           | **E**                                                                                                                                                                                                                                                                                                         | —                                                                           | renderer bridge                                                                                                                                                                                                                                                                                              |
| `runtime-worker.ts` (49), `runtime-worker-frames.ts` (40)                                                                                                             | grows in P4, **D** in P5                                                                                                                                                                                                                                                                                      | P4/P5                                                                       |                                                                                                                                                                                                                                                                                                              |
| `application/app-store.ts` (2,875), `app-store-utils.ts` (562), `refresh-state-options.ts` (17), `background-timers.ts` (168)                                         | H `state/`                                                                                                                                                                                                                                                                                                    | P3                                                                          | timers become tokio intervals                                                                                                                                                                                                                                                                                |
| `application/app-startup.ts` (433)                                                                                                                                    | split: window part **E**, state boot → H `state/boot.rs`                                                                                                                                                                                                                                                      | P3                                                                          |                                                                                                                                                                                                                                                                                                              |
| `application/ui-preferences.ts` (205)                                                                                                                                 | H `state/prefs.rs`                                                                                                                                                                                                                                                                                            | P3                                                                          |                                                                                                                                                                                                                                                                                                              |
| `automation/native-automation-ingress.ts` (895)                                                                                                                       | H `automation.rs`                                                                                                                                                                                                                                                                                             | P3                                                                          |                                                                                                                                                                                                                                                                                                              |
| `conversation/*` (11, 3,458)                                                                                                                                          | H `state/conversation/`                                                                                                                                                                                                                                                                                       | P3 (projection), P5 (`session-commands`, `extension-command-compatibility`) | `streaming-ui-publisher.ts` → H event stream                                                                                                                                                                                                                                                                 |
| `diagnostics/*` (4, 479)                                                                                                                                              | `event-log`, `session-events` → H `log.rs` (exists, 128); `ipc-trace` **E**                                                                                                                                                                                                                                   | P3                                                                          |                                                                                                                                                                                                                                                                                                              |
| `extensions/*` (7, 1,337)                                                                                                                                             | view owner, dialogs, frame document **E** (webContents); `extension-view-source`, `app-operations`, `extension-notices` → H                                                                                                                                                                                   | P5                                                                          |                                                                                                                                                                                                                                                                                                              |
| `generative-ui/generative-ui-runtime.ts` (190)                                                                                                                        | A `builtins/generative_ui.rs`                                                                                                                                                                                                                                                                                 | P5                                                                          |                                                                                                                                                                                                                                                                                                              |
| `ipc/register-desktop-ipc.ts` (1,441)                                                                                                                                 | **E**, becomes a table-driven relay ~250                                                                                                                                                                                                                                                                      | P3                                                                          | 130 `ipcMain.handle` sites (`sls` count) map 1:1 to host methods                                                                                                                                                                                                                                             |
| `ipc/request-validation.ts` (565)                                                                                                                                     | C (serde `deny_unknown_fields`)                                                                                                                                                                                                                                                                               | P3                                                                          | validation moves, not dropped                                                                                                                                                                                                                                                                                |
| `ipc/` rest (5, 362)                                                                                                                                                  | **E**                                                                                                                                                                                                                                                                                                         | —                                                                           | frame IPC, pixels                                                                                                                                                                                                                                                                                            |
| `orchestration/app-store-orchestration.ts` (2,346), `orchestration-runtime.ts` (396), `report-route.ts`, `thread-tool-format.ts`                                      | H `orchestration/` (state) + A `builtins/orchestration.rs` (tools)                                                                                                                                                                                                                                            | P3/P5                                                                       |                                                                                                                                                                                                                                                                                                              |
| `persistence/*` (4, 1,676)                                                                                                                                            | C `atomic.rs`, H `state/persist.rs`, H `attachments.rs`                                                                                                                                                                                                                                                       | P3                                                                          |                                                                                                                                                                                                                                                                                                              |
| `platform/files/*` (11, 1,778)                                                                                                                                        | H `files.rs` (exists), git actions → P2 service                                                                                                                                                                                                                                                               | P3                                                                          | `git-actions.ts` waits for P2                                                                                                                                                                                                                                                                                |
| `platform/worktrees/*` (3, 976)                                                                                                                                       | H (P2 owns refresh; setup → H `worktrees.rs`)                                                                                                                                                                                                                                                                 | P3                                                                          |                                                                                                                                                                                                                                                                                                              |
| `platform/terminal-service.ts` (627)                                                                                                                                  | H `terminals.rs` exists; TS becomes client only                                                                                                                                                                                                                                                               | P3                                                                          |                                                                                                                                                                                                                                                                                                              |
| `platform/` notifications, badge, tray, theme, window-state, login-prompt, self-update, update-_, managed-_-launch, main-thread-stalls, agy-update-quiet (17, ~3,000) | **E**                                                                                                                                                                                                                                                                                                         | —                                                                           | OS UI; `update-checker.ts` (291) → H `updates.rs` (exists, 301) in P6                                                                                                                                                                                                                                        |
| `remote/*` (21, 4,984)                                                                                                                                                | `remote-state-delta.ts`, `remote-workspace-state-projector.ts`, `phone-notification-rules.ts`, `phone-notifier.ts`, `remote-workspace-folders.ts`, `workspace-folder-service.ts`, `remote-desktop-policy.ts` (1,073) → H `remote/`; `remote-desktop-*-preload`, `broker-renderer`, `client-preferences` **E** | P3                                                                          | host already serves `/v1/ws` (`remote/ws.rs`)                                                                                                                                                                                                                                                                |
| `runtime-settings/*` (2, 1,084)                                                                                                                                       | A `settings.rs`                                                                                                                                                                                                                                                                                               | P5                                                                          | until P5 it moves with the worker (P4)                                                                                                                                                                                                                                                                       |
| `scheduled-tasks/*` (4, 1,643)                                                                                                                                        | H `scheduled/`                                                                                                                                                                                                                                                                                                | P3                                                                          |                                                                                                                                                                                                                                                                                                              |
| `usage/*` (16, 2,044)                                                                                                                                                 | H `usage.rs`/C `usage.rs` (exists, 398); `codex-limits-worker.ts` **D**                                                                                                                                                                                                                                       | P3                                                                          |                                                                                                                                                                                                                                                                                                              |
| `voice/*` (4, 315)                                                                                                                                                    | **E** (`whisper-service` → H in P6)                                                                                                                                                                                                                                                                           | P6                                                                          |                                                                                                                                                                                                                                                                                                              |
| `windows/*` (7, 1,527)                                                                                                                                                | **E**                                                                                                                                                                                                                                                                                                         | —                                                                           |                                                                                                                                                                                                                                                                                                              |
| `workbench/checkpoint-store.ts` (1,360), `review-owner.ts` (636), `reviewed-store.ts`, `git-draft.ts`                                                                 | H `workbench/`                                                                                                                                                                                                                                                                                                | P3                                                                          | review backend already in H `review.rs`                                                                                                                                                                                                                                                                      |
| `workspace/*` (4, 1,357)                                                                                                                                              | H `state/workspace.rs`                                                                                                                                                                                                                                                                                        | P3                                                                          |                                                                                                                                                                                                                                                                                                              |
| `packages/catalogs` (9, 942)                                                                                                                                          | C `catalog.rs`                                                                                                                                                                                                                                                                                                | P3                                                                          | `atomic-write.ts` (91) is a second atomic writer → replaced by C `atomic.rs`                                                                                                                                                                                                                                 |
| `packages/extension-ui` (7, 862)                                                                                                                                      | **E** (iframe bridge)                                                                                                                                                                                                                                                                                         | —                                                                           |                                                                                                                                                                                                                                                                                                              |
| `packages/host-protocol` (3, 918)                                                                                                                                     | **E**, regenerated from Rust                                                                                                                                                                                                                                                                                  | P3                                                                          | `generated.ts` (329) already generated                                                                                                                                                                                                                                                                       |
| `packages/session-driver` (9, 1,128)                                                                                                                                  | contract → C `driver.rs`; TS types generated                                                                                                                                                                                                                                                                  | P4                                                                          | `SessionDriver` (`types.ts:402-431`) is the parity interface                                                                                                                                                                                                                                                 |
| `packages/pi-sdk-driver` (34, 9,879)                                                                                                                                  | moves into the worker (P4), replaced by A (P5), **D** (P6)                                                                                                                                                                                                                                                    | P4–P6                                                                       | `session-supervisor.ts` 3,710, `runtime-supervisor.ts` 1,799                                                                                                                                                                                                                                                 |

Outside the inventory command but in scope for P5: `pi-ecosystem/src` (57 files, the runtime layer;
largest `native-extension-core.mjs` 1,537, `mac.mjs` 826, `cli-history.mjs` 754, `web-tools.mjs`
624, `skill-catalog.mjs` 603) and the pi SDK itself.

Sum by target (inferred from the table): ~21,000 lines stay **E** before P6 trimming; ~30,000 move
to H/C (P3–P4); ~10,000 (`pi-sdk-driver`) plus the SDK move to A (P5).

## 2. Phases

### P3 — state, persistence and phone diff in the host

**Layout.**

```
crates/pegasus-core/src/
  atomic.rs        write_atomic_queued / read_json_with_backup (port of atomic-file-write.ts)
  state.rs         DesktopAppState and sub-records (serde, camelCase), schema v19 decode/encode
  patch.rs         diff_desktop_state / apply (DesktopStatePatch v1), transcript delta
  catalog.rs       json-catalog-store
crates/pegasus-host/src/state/
  mod.rs           StateOwner: one tokio task owns DesktopAppState; commands in, revisions out
  persist.rs       ui-state.json, attachments, scheduled tasks, checkpoints, reviewed
  workspace.rs conversation/ orchestration/ scheduled/ workbench/ prefs.rs boot.rs
crates/pegasus-host/src/remote/state_delta.rs
```

`StateOwner` is an actor (mpsc of `StateCommand` enum, `watch` of `Arc<DesktopAppState>` + revision)
— one writer, no locks across awaits. This replaces `DesktopAppStore` (`app-store.ts:163`).

**RPC.** Protocol v2 → v3. New methods: `state.get {view}`, `state.subscribe` (event
`stateUpdate {rev, patch | full}`), `state.command {kind, …}` — one tagged enum covering the
~130 IPC handlers; `kind` names equal today's `desktopIpc.*` keys so the relay is a table. Events
reuse `HostEvent` with a new `StateUpdate` variant (`host.rs:38-46` routes it to all). A v2 client
gets `unsupported_protocol` and replaces the host, as today (`HOST_VERSION` rule, `host.rs:17-21`).
The driver (still TS in main during P3) reaches the state through `state.command
{kind:"driverEvent"}`; P4 moves that caller into the worker.

**Formats.** On-disk JSON files keep their exact shape and version (ui-state v19). Rust serializes
with `serde_json` + the same `JSON.stringify(_, null, 2)+"\n"` layout where the TS writer used it
(`phone-notifier.ts:152`, `remote-desktop-client-preferences.ts:109`); compact elsewhere
(`reviewed-store.ts:46`). Key order follows struct field order = TS declaration order; a test pins
it (P3-02).

**Migration.** None on disk: same files, same versions. The host reads `.bak` exactly like
`readJsonWithBackup`. Order of control: one release ships with `PEGASUS_STATE_OWNER=host|main`
(default `main`), the next flips the default. Both owners never write the same file: the flag is read
once at start; main refuses to write when the host reports `stateOwner:"host"` in `hello`.

**Parity test.** (a) `atomic.rs` against `atomic-file-write.ts`: same 14 scenarios as its spec,
plus a crash-injection test that kills the writer between each syscall and asserts the reader
returns old-or-new, never neither. (b) Record-replay: a TS harness records every
`(command, stateBefore, stateAfter)` from the existing unit suites and the e2e lane into
`fixtures/state-trace/*.ndjson`; Rust replays them and requires deep-equal state. (c) Patch fuzz:
10,000 random state pairs; `apply(prev, diff_rs(prev,next)) == next` and the Rust patch is
byte-equal to the TS patch after canonical JSON.

**Benchmark / bar.** Main RSS with 5 chats open ≤ current −30% (today 216/260 MB median/p95 fresh,
`rust-port-plan.md`). IPC round-trip `getState` p95 ≤ 5 ms via relay. Zero lost writes in 1,000
kill-during-persist runs.

**Rollback.** Set `PEGASUS_STATE_OWNER=main`; TS store code is not deleted until P6.

### P4 — agent runs in the host-supervised worker, crash-safe session writes

**Layout.**

```
crates/pegasus-host/src/runtime.rs      supervisor: always on, job object, request routing, restart
crates/pegasus-host/src/runtime/rpc.rs  worker frames <-> host methods/events
crates/pegasus-core/src/session_log.rs  crash-safe JSONL append + recovery (shared with P5)
apps/desktop/electron/runtime-worker.ts grows: imports pi-sdk-driver, serves SessionDriver
```

The worker stays Node in P4 (pi is a Node SDK). Electron main no longer imports `pi-sdk-driver`.

**RPC.** Host method family `driver.*` = one method per `SessionDriver` member (`types.ts:403-431`):
`driver.createSession`, `driver.sendUserMessage`, `driver.cancelCurrentRun`, … ; host forwards to
the worker as `{v:1,type:"call",id,method,params}`, worker answers `{type:"result",id,ok|error}` and
emits `{type:"event",sessionRef,event}` (the `SessionDriverEvent` union). Host fans events to the
`StateOwner` (P3) and to subscribed clients. The initial store-facing worker surface is `getState`,
`createSession`, `send`, and `stop`, with `subscribeState` / `unsubscribeState` and
`subscribeSelectedTranscript` / `unsubscribeSelectedTranscript`; events use
`{v:1,type:"event",event:"state"|"selectedTranscript",data}`. Its replies are
`{type:"result",id,ok:true,result}` or `{type:"result",id,ok:false,error:{message}}`. `send`
acknowledges when queued or started, does not consume the window draft, and is never replayed by the
worker. The host will map its `driver.*` calls onto this transport. Worker frames: `hello/ready`
handshake gains `protocol`, `driverVersion`; `ping` every 5 s, two misses = kill and restart.
`stop` answers `{stopped:true}` once the run has ended, `{stopped:false,pending:true}` when the run
is still starting and is aborted as soon as it starts, and an error when the abort failed. While the
reader is slow, only the newest unsent `state` and `selectedTranscript` are kept, so revisions can
skip; results are never dropped or reordered among themselves.

The worker also exposes the existing store actions below. Each call rejects unknown fields, wrong
shapes and unknown chat or workspace IDs before changing store state. Calls to these actions are
serialized. A call is an RPC error when its own action reports a store error. Success returns the
updated `DesktopAppState` in `result`; its `lastError` can still hold the text of an earlier error,
so it does not say whether this call failed. Clean shutdown drains this action queue before the store
flush.

| Method                       | Params                                       | Result                        | Store method                                           |
| ---------------------------- | -------------------------------------------- | ----------------------------- | ------------------------------------------------------ |
| `renameSession`              | `{sessionRef:{workspaceId,sessionId},title}` | `DesktopAppState`             | `renameSession`                                        |
| `archiveSession`             | `{sessionRef}`                               | `DesktopAppState`             | `archiveSession`                                       |
| `unarchiveSession`           | `{sessionRef}`                               | `DesktopAppState`             | `unarchiveSession`                                     |
| `setSessionPinned`           | `{sessionRef,pinned:boolean}`                | `DesktopAppState`             | `setSessionPinned`                                     |
| `reorderPinnedSessions`      | `{sessionRefs:SessionRef[]}`                 | `DesktopAppState`             | `reorderPinnedSessions`                                |
| `setSessionSnoozed`          | `{sessionRef,until:string                    | null}`; `null` wakes the chat | `DesktopAppState`                                      | `setSessionSnoozed`         |
| `markSessionRead`            | `{sessionRef}`                               | `DesktopAppState`             | `markSessionRead`                                      |
| `selectSession`              | `{sessionRef}`                               | `DesktopAppState`             | `selectSession`                                        |
| `addWorkspace`               | `{workspaceId}` (canonical folder path)      | `DesktopAppState`             | `addWorkspace`                                         |
| `renameWorkspace`            | `{workspaceId,displayName}`                  | `DesktopAppState`             | `renameWorkspace`                                      |
| `removeWorkspace`            | `{workspaceId}`                              | `DesktopAppState`             | `removeWorkspace`                                      |
| `reorderWorkspaces`          | `{workspaceIds:string[]}`                    | `DesktopAppState`             | `reorderWorkspaces`                                    |
| `setSessionModel`            | `{sessionRef,provider,modelId}`              | `DesktopAppState`             | `setSessionModel`                                      |
| `setSessionThinkingLevel`    | `{sessionRef,thinkingLevel}`                 | `DesktopAppState`             | `setSessionThinkingLevel`                              |
| `setSessionPermission`       | `{sessionRef,permission}`                    | `DesktopAppState`             | `runExtensionCommand` with `/permissions <permission>` |
| `setThemeMode`               | `{mode:"system"                              | "light"                       | "dark"}`                                               | `DesktopAppState`           | `setThemeMode` |
| `setThemePresetId`           | `{presetId}`                                 | `DesktopAppState`             | `setThemePresetId`                                     |
| `setEnableTransparency`      | `{enabled:boolean}`                          | `DesktopAppState`             | `setEnableTransparency`                                |
| `setModelSettingsScopeMode`  | `{mode:"app-global"                          | "per-repo"}`                  | `DesktopAppState`                                      | `setModelSettingsScopeMode` |
| `setEnableSkillCommands`     | `{workspaceId,enabled:boolean}`              | `DesktopAppState`             | `setEnableSkillCommands`                               |
| `setIntegratedTerminalShell` | `{shellPath:string}`                         | `DesktopAppState`             | `setIntegratedTerminalShell`                           |
| `updateComposerDraft`        | `{sessionRef,draft:string}`                  | `DesktopAppState`             | `updateComposerDraft`                                  |

`sessionRef` is `{workspaceId,sessionId}`. Pin ordering accepts explicit session references and maps
them to the store's `sessionKey` values. Theme mode and transparency persist through the store, but
the worker does not invoke Electron's live `ThemeManager` or `BrowserWindow` effects.

In-flight calls on worker death fail with `ErrorCode::WorkerRestarted`; the StateOwner marks running
sessions `interrupted` and the UI offers resume.

**Crash-safe writes.** pi appends with `appendFileSync` and no fsync
(`session-manager.js:813`), first write `wx` (`:801`), rewrite with `"w"` truncate (`:758`) — the
rewrite is the corruption window (a kill after truncate leaves a partial file). Design:

1. Append path: stays append-only without a per-entry fsync (a kill, unlike power loss, does not
   lose written page-cache bytes). Each line is self-delimiting and the loader already drops a torn tail (`:367-368`). A torn tail is not
   corruption under this definition: **corrupt = the file fails `pi --session` load, or a parsed
   entry's `parentId` is missing**. The append path cannot produce that (entry is one `write` < 4 KB
   in most cases; above that a torn tail is dropped).
2. Rewrite path (`_rewriteFile`, branch, header migration): patch via the pi SDK hook point
   `SessionManager` subclass in `session-supervisor` that writes temp + fsync + rename (reuse the
   atomic-write rules; no `.bak` for 23 MB files — the old file is the backup until rename).
3. Lease (`session-lease.ts`) moves to the host so a dead worker's lease is released by the
   supervisor, not by TTL (5 min, `:30`).

**Job objects (Windows).** The worker and every tool child it spawns are assigned to one job with
`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`; the host holds the handle. Kill = `TerminateJobObject`, so
no orphan `pwsh.exe`/`pi-restricted.exe` survive a restart. Needs `windows-sys` features
`Win32_System_JobObjects` (Cargo.toml today lists only Foundation, Security, Threading).
`pi-restricted.exe` already puts its child in its own `KILL_ON_JOB_CLOSE` job with no breakaway
flag (`pi-ecosystem/native/pi-restricted.cs:77-84`); Windows 8+ nests jobs, so the host job's
terminate reaches it and the restricted runner needs no change.
macOS: process group + `killpg`.

**Formats.** Session JSONL unchanged, byte-identical (same writer). Lease file unchanged.

**Migration.** None on disk. Flag `PEGASUS_RUNTIME_WORKER` becomes default-on with the packaged
`runtime-worker.js`; `PEGASUS_AGENT_IN_MAIN=1` keeps the old in-main driver for one release.

**Parity test.** The deterministic runtime integration lane (faux provider) runs every scenario
twice, in-main and in-worker; session files must be byte-equal after normalizing `id`/`timestamp`
(seeded) and event sequences equal.

**Kill test (the bar).** `crates/pegasus-host/tests/kill_fuzz.rs`: faux provider streaming with
tool calls and a forced compaction every 20 turns; a seeded RNG kills the worker (job terminate) at
a random point, 1,000 times, across 10 sessions; after each kill the host restarts the worker,
reopens the session and continues. Check after each: every file loads with pi's loader and the Rust
`session.rs` reader, no dangling `parentId`, no duplicate ids, header first. Bar: **0 corrupt
files in 1,000 kills**, restart-to-ready p95 ≤ 1.5 s. Plus: main RSS ≤ 150 MB with 5 open chats.

**Rollback.** `PEGASUS_AGENT_IN_MAIN=1`.

### P5 — Rust agent loop replaces pi-sdk-driver and the pi SDK

**Layout.** New workspace crate `crates/pegasus-agent`:

```
session/   writer.rs (JSONL v3, byte-compatible), tree.rs (SessionManager: append, labels, v1/v2
           migration), branch.rs (branch, fork, navigate), context.rs (entries to model context),
           compact.rs (compaction plan; the summary call belongs to loop.rs)
loop.rs    turn loop: context build, stream, tool dispatch, steering/follow-up queue, abort
providers/ anthropic/ openai/ (responses, codex over SSE, completions) google.rs
           bedrock.rs azure.rs mistral.rs openrouter.rs  + auth.rs (auth.json, OAuth refresh)
           claude_pool.rs (5 slots, quota failover), budget.rs
tools/     fs.rs (read/ls/edit/write, scoped), shell.rs (pwsh via pi-restricted.exe), web.rs,
           memory.rs, history.rs, mac.rs, screen_record.rs, update.rs
skills.rs  catalog, scope, policy, find/read tools
mcp.rs     stdio + http clients, OAuth, mcp.json
ext/       host.rs (extension API), js.rs (Node extension sidecar), builtins/{orchestration,
           generative_ui,scheduled_tasks,roles,codemode,tool_search}.rs
settings.rs models.rs (models.json, catalog), titles.rs, usage.rs
```

Dependencies (new): `reqwest` (rustls, stream), `eventsource-stream`, `rmcp` (MCP SDK) — check
licenses in P5-01.

**Extensions — the decision.** JS extensions keep running in Node. The Rust loop talks to a
**Node extension sidecar** (the P4 worker, slimmed) over the same frames: `ext.load`,
`ext.event {name, payload}` → `ext.eventResult {mutations}` for the 10 hook events listed in §0,
and `ext.callTool`. The sidecar exposes a shim `pi` object with the subset in §0. First-party
extensions (app built-ins, `native-extension-core` roles/tool gating, mcp, codemode, tool-search) are
ported to Rust and leave the sidecar; third-party ones stay. Without a JS extension loaded, no Node
process runs.

**Formats.** Session JSONL must be byte-equal to pi 1.5.2 output: `JSON.stringify` key order =
insertion order, no spaces, `\n`, non-ASCII unescaped, `/` unescaped, numbers in JS shortest
round-trip form (use `serde_json` with `preserve_order` + `ryu`-js formatting; integers stay
integers; `-0` → `0`). A golden test diffs Rust re-serialization of every line of the 55 fixture
sessions (`D:\pf\fixture`, 256 MB) against the original bytes. Those sessions are real chats and stay
on the PC (`PEGASUS_SESSION_FIXTURE`); the repo holds only made-up sessions, written by
`crates/pegasus-agent/tests/fixtures/make-sessions.mjs`. Never commit a real session, even redacted.
`session-tree/record.mjs` runs pi's own `SessionManager` over scripted operations and those made-up
sessions; `tests/session_tree.rs` requires the same results and file bytes.

**Flag and parity.** `PEGASUS_AGENT=pi|rust` per session (default `pi`). Parity lane: faux
provider record/replay — the same recorded provider stream drives both loops; require identical
session JSONL (seeded ids/timestamps) and identical `SessionDriverEvent` sequences, for every
scenario of the runtime integration lane plus: compaction, fork, tree navigate, abort mid-tool,
queued steer, MCP tool, skill read, child thread, Claude quota failover, budget exhaustion.
Then a shadow week: owner sessions on `rust`, `pi` one flag away.

**Benchmark / bar.** Per-turn own CPU ≤ 50% of the TS path (measured with the faux provider);
time from send to first provider byte p95 ≤ 50 ms; host RSS with 5 active sessions ≤ 120 MB;
parity lane 100% green; zero corrupt files on the P4 kill test rerun with the Rust writer.

**Rollback.** `PEGASUS_AGENT=pi` until P6 deletes it; session files are the same format, so a
session can switch loops between turns.

### P6 — delete the dead TS

Delete `packages/pi-sdk-driver`, `packages/session-driver` (types generated from Rust), the
`@earendil-works/*` dependencies, the TS store/persistence/remote modules moved in P3, the in-main
and worker flags. Electron main keeps: `main.ts` (boot/window), `preload.ts`, `windows/`,
notifications, tray, theme, updates UI, extension views, relay IPC. Bar: `electron/` (excluding
`preload.ts` and renderer-only preloads) under 2,000 lines by the §1 command; enforced by the
existing file-size baseline ratchet.

## 3. Work units

Size ≤ ~1,500 changed lines each. Parallel groups: units with the same letter can run at the same
time once their dependencies are merged.

| Id    | Title                                                                                           | Depends on          | Group |
| ----- | ----------------------------------------------------------------------------------------------- | ------------------- | ----- |
| P3-01 | `pegasus-core::atomic` port + crash-injection test                                              | —                   | A     |
| P3-02 | `pegasus-core::state` types + ts-rs export + key-order test                                     | —                   | A     |
| P3-03 | `pegasus-core::patch` diff/apply + 10k fuzz vs TS                                               | P3-02               | B     |
| P3-04 | Protocol v3: `state.get/subscribe/command`, `StateUpdate` event, TS client regen                | P3-02               | B     |
| P3-05 | `StateOwner` actor + persist (ui-state v19, attachments)                                        | P3-01, P3-04        | C     |
| P3-06 | State trace recorder (TS) + replay harness (Rust)                                               | P3-02               | B     |
| P3-07 | Port workspace + prefs + boot state                                                             | P3-05, P3-06        | D     |
| P3-08 | Port conversation projection + session marks/state map                                          | P3-05, P3-06        | D     |
| P3-09 | Port scheduled tasks + catalogs                                                                 | P3-05               | D     |
| P3-10 | Port workbench (checkpoints, reviewed)                                                          | P3-05, P2           | D     |
| P3-11 | Port orchestration state                                                                        | P3-08               | E     |
| P3-12 | Phone diff + projector + notifier rules in host; `remote.publish` fed from StateOwner           | P3-03, P3-07        | E     |
| P3-13 | IPC relay table; `PEGASUS_STATE_OWNER` flag                                                     | P3-07..P3-12        | F     |
| P4-01 | Job objects + always-on supervisor + ping/restart                                               | —                   | A     |
| P4-02 | Worker RPC: `driver.*` frames, host routing, `WorkerRestarted`                                  | P3-04, P4-01        | C     |
| P4-03 | Move pi-sdk-driver into the worker; main uses host client                                       | P4-02, P3-13        | G     |
| P4-04 | Crash-safe rewrite path + host-owned lease                                                      | P4-03               | H     |
| P4-05 | Kill-fuzz test (1,000 kills) + in-main vs worker parity lane                                    | P4-04               | I     |
| P5-01 | `pegasus-agent` skeleton, session writer + golden byte test                                     | —                   | A     |
| P5-02 | Session tree, fork, navigate, compaction entries                                                | P5-01               | B     |
| P5-03 | Provider: anthropic + auth.json/OAuth                                                           | P5-01               | B     |
| P5-04 | Provider: openai responses/codex/completions                                                    | P5-01               | B     |
| P5-05 | Providers: google, vertex, bedrock, azure, mistral, openrouter                                  | P5-03               | C     |
| P5-06 | Turn loop + faux provider + record/replay parity harness                                        | P5-02, P5-03        | C     |
| P5-07 | Tools: fs scoped, pwsh via pi-restricted.exe, web                                               | P5-06, P4-01        | D     |
| P5-08 | Claude pool (5 slots, failover) + request budget                                                | P5-03               | C     |
| P5-09 | Skills catalog/scope/policy + skill tools                                                       | P5-06               | D     |
| P5-10 | MCP client + `mcp.json` + OAuth                                                                 | P5-06               | D     |
| P5-11 | Node extension sidecar + `pi` shim + 10 hook events                                             | P5-06, P4-03        | D     |
| P5-12 | Port built-ins: orchestration, generative UI, scheduled tasks                                   | P5-11, P3-11        | E     |
| P5-13 | Port native-extension-core: roles, tool gating, delegation, child threads, history/memory tools | P5-11               | E     |
| P5-14 | Mac tools + screen record + update tool                                                         | P5-07               | E     |
| P5-15 | Settings, models catalog, titles, usage, codemode, tool-search                                  | P5-06               | D     |
| P5-16 | `PEGASUS_AGENT` flag, driver switch, full parity + kill rerun                                   | P5-07..P5-15, P4-05 | F     |
| P6-01 | Delete pi-sdk-driver, session-driver, SDK deps                                                  | P5-16 + shadow week | G     |
| P6-02 | Delete moved TS store/remote/persistence; drop flags                                            | P3-13 + one release | G     |
| P6-03 | Trim main.ts/register-desktop-ipc; ratchet ≤ 2k                                                 | P6-01, P6-02        | H     |

Briefs (each implementer loads `code`, `pegasus`, `rigor`; works in its own worktree off
`geonq/main`; pushes only to `geonq`; reports commit, test exit codes, measured numbers):

- **P3-01** Port `apps/desktop/electron/persistence/atomic-file-write.ts` to
  `crates/pegasus-core/src/atomic.rs`: per-path async queue, validate-existing callback,
  `preserve_existing_as`, temp name `<path>.<pid>.<uuid>.tmp`, fsync, copy to `.bak`, rename with
  21 attempts and backoff `min(5·2^n,100)+n%7` ms on Windows for EEXIST/EPERM/EACCES/EBUSY,
  `.corrupt.<uuid>` on recovery, best-effort dir fsync. Port every case of the TS spec, add a test
  that injects a failure after each step and asserts old-or-new on read. Also port
  `packages/catalogs/src/node/atomic-write.ts` callers' needs.
- **P3-02** Define `DesktopAppState` and records from `apps/desktop/contracts/desktop-state.ts`
  (498) and friends in `pegasus-core/src/state.rs` with serde camelCase, field order = TS
  declaration order; export TS with `ts-rs` and diff against the hand-written types in CI; decode
  ui-state v18/v19 like `app-store-persistence.ts:90-260`.
- **P3-03** Port `contracts/state-patch.ts` + `remote-state-delta.ts` transcript delta to
  `pegasus-core/src/patch.rs`. Build a Node script that emits 10,000 seeded state pairs and the TS
  patch; the Rust test reads them and requires byte-equal canonical patches and
  `apply(prev,patch)==next`. Built: `scripts/state-patch-fuzz.mjs` generates the cases and
  `crates/pegasus-core/tests/patch.rs` checks them. JSON drops keys set to `undefined`, so `==next`
  is required only where the TS patch survives JSON; elsewhere Rust must equal the TS result.
  Nothing calls the port yet; P3-12 will.
- **P3-04** Bump `PROTOCOL` to 3 (`protocol.rs:12`); add `state.get`, `state.subscribe`,
  `state.command` (tagged enum keyed by today's `desktopIpc` names) and `HostEvent::StateUpdate`;
  regenerate `packages/host-protocol/src/generated.ts`; extend `crates/pegasus-host/tests/host.rs`.
- **P3-05** Add `crates/pegasus-host/src/state/mod.rs` actor (mpsc commands, watch revisions),
  boot from ui-state via `atomic.rs`, debounce persists; wire into `Host::new` (`host.rs:108`).
- **P3-06** Add a recording wrapper around `DesktopAppStore` (test-only) that writes
  `(command,before,after)` ndjson during `pnpm test` and the e2e lane; add the Rust replay runner.
- **P3-07/08/09/10/11** Port the named TS module group behind `state.command` kinds; each passes its
  slice of the replay traces; TS remains the default owner.
- **P3-12** Move phone diff, workspace projector and notification rules to
  `crates/pegasus-host/src/remote/`; publish from StateOwner revisions; phone sees identical wire
  frames (golden test on `/v1/ws`).
- **P3-13** Replace handlers in `register-desktop-ipc.ts` with a table forwarding to
  `state.command`; keep `request-validation.ts` until Rust validation is proven by the same tests;
  add `PEGASUS_STATE_OWNER`.
- **P4-01** In `runtime.rs` create a job object with KILL_ON_JOB_CLOSE, assign the worker, add
  `ping` every 5 s and kill after two misses; make supervision on by default when the packaged
  worker exists; add `Win32_System_JobObjects`.
- **P4-02** Frame protocol `call/result/event` between host and `runtime-worker.ts`; host methods
  `driver.*` per `SessionDriver` member; in-flight failure on restart; tests with a fake worker.
- **P4-03** Worker imports `pi-sdk-driver` and serves `driver.*`; main's store uses a
  `HostSessionDriver` client; builtin extensions that need app state call back via host
  `state.command`. Flag `PEGASUS_AGENT_IN_MAIN`.
- **P4-04** Route pi's `_rewriteFile`/branch writes through temp+fsync+rename; move the lease to the
  host keyed by worker pid.
- **P4-05** `tests/kill_fuzz.rs` exactly as specified in P4; run 1,000 kills, report the corrupt
  count and restart p95; add the in-main vs worker parity lane to CI.
- **P5-01** Create `crates/pegasus-agent`; implement JSONL v3 reader/writer; golden test
  re-serializes all lines of `D:\pf\fixture` sessions and requires byte equality.
- **P5-02..P5-15** Each ports the named area to `crates/pegasus-agent`, with fixtures recorded from
  the pi path through the P5-06 harness; each must pass its parity scenarios before merge.
- **P5-16** Add `PEGASUS_AGENT=pi|rust`; run the full parity lane and the P4 kill test with the Rust
  writer; report numbers against the P5 bar.
- **P6-01..03** Delete as listed in P6; run the §1 command and the file-size ratchet.

Critical path: P3-02 → P3-04 → P3-05 → P3-08 → P3-13 → P4-03 → P4-04 → P4-05 → P5-16 → P6.
P4-01 and the P5-01..P5-05 provider/writer units can start now, in parallel with P3.

## 4. Risks

1. **Extensions (highest).** Third-party pi extensions assume in-process access to the pi object
   and SDK classes (`native-extension.mjs:9-32` even rewires module resolution to reuse the host
   SDK). The sidecar shim covers only the API surface in §0; anything else breaks. Mitigation:
   inventory real extensions' `pi.*` usage before P5-11; keep `PEGASUS_AGENT=pi` per session.
2. **Session byte compatibility.** JS `JSON.stringify` number and escape rules differ from
   `serde_json` defaults; any drift makes pi CLI and old Pegasus read differently. Mitigation:
   P5-01 golden test over 256 MB of real sessions.
3. **Windows process control.** The host has no job object today (§0); `pi-restricted.exe` nests
   its own (`pi-restricted.cs:77-84`), but a tool child spawned outside it (Mac tunnel, tool
   bridge, MCP stdio servers) orphans on a worker kill unless the host job holds it too; `pwsh.exe`
   shells cost ~89 MB each. Named pipes: the pipe uses `first_pipe_instance` (`main.rs:220`) — a new worker
   channel must not reuse the host endpoint name.
4. **Provider and auth parity.** 14 API clients, OAuth refresh, Claude slot failover and the codex
   path have provider-specific streaming quirks; a missed field changes cost or tool behaviour
   silently. Mitigation: recorded-stream replay per provider; ship providers one at a time behind
   the flag.
5. **Mac client and phone.** The Mac runs the same app plus `mac.mjs` tools over a tunnel
   (`scripts/mac-backend-tunnel.mjs`); the host must build for macOS (unix socket path exists,
   `main.rs:2-7`) and job objects become process groups. The phone sees only `DesktopStatePatch` v1;
   any state field rename breaks the mobile app. Mitigation: ts-rs type diff in CI, `/v1/ws` golden.

Other: the sandbox files (`scoped-tools.mjs`, `native-extension-core.mjs`, `native/`) need owner
approval to change (pegasus skill rule 6) — P5-07 and P5-13 must be approved before start.

**Exact list P5 must reimplement**

- Session: JSONL v3 read/write, torn-tail repair, deferred first flush, rewrite, labels, tree
  navigation, fork, branch summaries, compaction (incl. `handover-compaction.mjs`,
  `context-retrieval.mjs` retrieval compaction), session lease.
- Loop: context assembly, system prompt and `instructions.mjs`, thinking levels, steering/follow-up
  queue, abort, max turns, `before_provider_request` / `context` mutation hooks, turn capture
  boundaries (`turn-capture.ts`), usage accounting (`session-usage.ts`), thread titles
  (`thread-title-generator.ts`), one-shot text (`one-shot-text.ts`).
- Providers: the 14 pi-ai API clients in §0, `models.json`/`auth.json`/models store, custom
  providers (`custom-provider-store.ts`), OAuth aliases, 5 Claude account slots with quota
  failover (`claude-pool.mjs`), shared request budget, paid-usage guard, antigravity provider and
  tool bridge, Claude tool-id mapping (`claude-tool-ids.mjs`).
- Tools: scoped read/ls/edit/write, `project_shell` via `pi-restricted.exe` + `pwsh.exe`, web
  fetch/search/browse (`web-tools.mjs`), memory index/read/zoom, session history, screen record,
  `schedule_pegasus_update`, Mac tools (`mac*.mjs`), delegation and child threads
  (`delegation.mjs`, orchestration), `show_ui`, `ask_user`, `select_role` and role tool gating.
- Skills: catalog, scope, policy, `find_skills`/`read_skill`/`read_skill_file`.
- MCP: `mcp.json`, stdio/http servers, OAuth sign-in, `/mcp` command, codemode, tool-search.
- Extensions: loader, settings enable/disable, `builtin:`/`<inline:>` naming, the 10 hook events,
  `registerTool/Command/Provider`, `setActiveTools/Model/ThinkingLevel`, `appendEntry`, host UI
  requests (`unsupported-host-ui.ts`, extension dialogs), desktop extension views bridge, npm
  package fallback.
- Settings: global/project settings compat (`compat/pi-*-settings.ts`), model settings scope,
  runtime settings owner.

Unverified: the full
set of third-party extensions installed on the owner's profile — listing
`D:\Pi\pi-ecosystem\.state\agent\extensions` (sandbox-denied here) settles it.
