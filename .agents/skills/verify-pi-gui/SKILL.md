---
name: verify-pi-gui
description: "Check a pi-gui/Pegasus desktop change by running it: a hidden, isolated smoke of the core flows (start, project, chat, send, model picker, settings, child-thread row) with report and screenshots, plus the visible real-provider conversation recipes. Use instead of read-only review to give a verdict with evidence."
---

# Verify pi-gui

Default verification is running the app, not reading the diff. A checker returns a verdict only with evidence: the report path and the screenshot paths it looked at. No evidence, no verdict.

## Checker procedure (default)

1. **Exact commit.** Never check in the author's working tree. From `D:\Pi\pi-gui`:
   `git worktree add --detach D:\Pi\worktrees\check-<short> <sha>` (or reuse one with `git -C <wt> checkout --detach <sha>`), then `pnpm install --frozen-lockfile` there. Confirm `git rev-parse HEAD` equals the SHA you were given.
2. **Run the smoke** from that worktree: `node scripts/verify/smoke.mjs` (builds first; `--no-build` reuses `apps/desktop/out` of the same SHA). Run it detached with output to a file when your shell has a short timeout. Exit 0 = all flows passed, 1 = a flow or the build failed, 2 = runner error.
3. **Read the evidence** in `.artifacts/verify/<sha>/`: `report.json` (per flow: status, ms, screenshot, note, error; console and page errors; window identity; visibility checks), `screenshots/*.png`, `run.log`, `build.log`, and Playwright's trace under `playwright/` on failure.
4. **Look at every screenshot** that touches the change (open the PNG). A green flow whose screenshot shows a broken layout, an error banner or an empty pane is a fail. If you cannot view images, say "saved, not viewed".
5. **Exercise the change itself.** The smoke proves the app still works; it does not prove the new behavior. Run the core spec for the touched surface (`apps/desktop/tests/AGENTS.md` lists lanes) or add a step, and screenshot the changed surface.
6. **Verdict:** `pass` / `fail` / `blocked`, then the SHA, the report path, the screenshot paths you viewed, exit codes, and each claim labelled (tested, inspected, live-verified). Name what was not run (native pickers, real provider, packaged app).

## What the smoke guarantees

- `PI_APP_TEST_MODE=background`: the window is created with `show: false` and never shown; the spec asserts after every flow that no window is visible (`environment.visibility` in the report). It never opens a window on the owner's desktop.
- Fresh temp profile (`PI_APP_USER_DATA_DIR`, own agent dir); owner profile and provider variables are scrubbed by `tests/helpers/electron-app.ts`; the report records the real `userData` path.
- Replies come from a local OpenAI-compatible stub (`startAnsweringModelServer`): no network, no credentials, no usage. `PEGASUS_HOST=0` unless set.
- Flows: `app-starts`, `open-project` (through `piApp.addWorkspacePath`, not the native picker), `create-chat`, `send-message` (stub reply rendered twice), `model-picker`, `settings` (Models section), `child-thread-row` (via the `create_child_thread` test hook).
- The same spec (`apps/desktop/tests/core/verify-smoke.spec.ts`) runs in the core lane and as local CI stage `e2e-smoke` (`scripts/local-ci/run-ci.ps1`, only when desktop app code changed; `-SkipE2e` opts out). CI keeps its report under `<run>/e2e-smoke/`.

## Process safety

The spec closes only the Electron app it launched (`harness.close()`), even on failure. If a run is stranded, stop only that PID (`identity.pid` in the report). Never kill by name. Keep artifacts; deleting them needs approval.

## Deeper proof

The smoke is fixture-backed. For streaming, tools, stop, drafts and restart with a real provider, and the visible settings and maintenance sweeps (`prove.sh`), read [references/real-provider.md](references/real-provider.md). Feature coverage map: [features/README.md](features/README.md). Performance: [references/performance.md](references/performance.md).
