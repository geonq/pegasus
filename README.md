<p align="center">
  <img src="./apps/desktop/public/pegasus.png" alt="Pegasus" width="96">
</p>

<h1 align="center">Pegasus</h1>

<p align="center">
  geonq's desktop app for coding agents, on Windows and macOS.<br>
  A personal build of <a href="https://github.com/minghinmatthewlam/pi-gui">pi-gui</a>, running on the
  <a href="https://github.com/earendil-works/pi">pi</a> coding agent.
</p>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT"></a>
  <a href="https://github.com/geonq/pegasus/releases"><img src="https://img.shields.io/github/v/release/geonq/pegasus?include_prereleases&label=release" alt="Latest release"></a>
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS-lightgrey.svg" alt="Platform: Windows and macOS">
</p>

<p align="center">
  <img src="./docs/media/pegasus-new-chat.png" alt="Pegasus: the new chat screen with folders and recent chats in the sidebar" width="900">
</p>

<p align="center">
  <img src="./docs/media/pegasus-chat.png" alt="Pegasus: a chat with a syntax-highlighted code answer" width="900">
</p>

<sub>Screenshots come from a clean profile with demo folders and chats. Regenerate them with
<code>playwright test -c apps/desktop/tests/demo/playwright.demo.config.ts readme-shots</code>.</sub>

Pegasus is the app I use every day to run coding agents. One Windows PC does the work:
it runs every conversation, model call and tool. My Mac is a native client for that same
backend, and an iPhone app follows and answers chats over Tailscale, so a chat started on one
device continues on the others. Codex (ChatGPT), Claude and Antigravity all sit side by side,
with their quota and history in one place.

It started as a fork of [pi-gui](https://github.com/minghinmatthewlam/pi-gui) by Matthew Lam
and still runs every session through [pi](https://github.com/earendil-works/pi), so sessions,
models, sign-ins and tools behave exactly as they do in the pi CLI.

## What is different from pi-gui

- **Pegasus look.** An ASCII Pegasus mark, a compact neutral layout with dense navigation and
  small neutral actions, and native glass: Windows 11 acrylic and a matte macOS material.
- **Chats and Folders.** The sidebar switches between conversations and project folders.
  Opening a folder registers it without starting a chat, and empty projects stay out of the
  chat list.
- **Usage.** Tokens per account and model, a yearly heatmap, plan-limit meters for ChatGPT,
  Claude and Antigravity, and imported Codex, Claude Code and Antigravity CLI history. The
  import reads only numbers, timestamps and model names, never prompts or credentials.
- **Providers side by side.** ChatGPT through Codex sign-in, Claude through the official
  Claude Code CLI, and Antigravity, each with its own sign-in state.
- **Windows backend, Mac client.** The Mac app drives the Windows backend over an SSH-forwarded
  loopback port and can open or create project folders on either machine.
- **Quiet on Windows.** Background helpers, sign-in checks and Git calls run without
  flashing console windows.
- **Skills everywhere.** Global skills load in every project, and choosing a project adds
  its own skills without restarting running chats.
- **Faster start.** Startup writes the workspace catalog once in a batch instead of once per
  folder.
- **Rust backend host.** A long-lived `pegasus-host` process per profile runs terminals, Git
  review, usage scanning and the remote API, off Electron's main thread and behind one typed
  protocol (generated TypeScript types, checked in `pnpm check`). Terminals keep running when a
  window reloads; a 2000-file review takes 0.5 s instead of 1.6 s.
- **Phone.** **Settings → Phone** pairs an iPhone with a QR code over Tailscale (per-phone token,
  revocable). The iPhone app lives in [`apps/mobile`](apps/mobile/README.md).
- **Compare models.** Shift-click more models in the new-chat picker and the same prompt starts
  once per model, each in its own worktree.
- **Pull request feedback.** The Review header shows the open PR's checks and comments; one click
  sends the failing checks and review comments to the chat.
- **Self-update from inside.** A Pegasus agent can change, rebuild and restart Pegasus, then
  pick its own chat back up.
- **Snooze.** Put a chat away for an hour or until tomorrow; it comes back unread.
- **Usage that counts everything.** Every saved session is read, however large, and plan limits
  are sorted tightest first with a warning at 80 %.
- **Limit resets.** The Usage page shows each account's saved limit resets and extra usage, and
  uses a reset after you confirm it. Resets are used on the PC; the Mac app only shows them.

Everything pi-gui does is still here: parallel threads with optional git worktrees, the
review tab, a real terminal and file editor, scheduled tasks, extensions, the command palette,
fork and rewind, and themes.

## Install

Download the latest build from the [Releases page](https://github.com/geonq/pegasus/releases).

- **Windows (x64):** run `Pegasus-<version>-x64-setup.exe`. The installer is not code-signed,
  so SmartScreen asks you to confirm: choose **More info → Run anyway**.
- **macOS (Apple Silicon):** unzip `Pegasus-<version>-arm64-mac.zip` and move `Pegasus.app` to
  Applications. The app is signed ad hoc, not notarized, so open it the first time with
  right-click → **Open**, or run `xattr -dr com.apple.quarantine /Applications/Pegasus.app`.

Pegasus works standalone. The Windows-backend/Mac-client link and CLI history import are
optional and stay off until configured.

## Quickstart

1. Open Pegasus.
2. Open **Settings → Providers** and sign in to ChatGPT, Claude (Claude Code) or Antigravity.
3. Switch the sidebar to **Folders** and open a project folder.
4. Click **New chat** and send your first prompt.

| Shortcut (macOS; use Ctrl on Windows)              | Does                                  |
| -------------------------------------------------- | ------------------------------------- |
| <kbd>⌘</kbd> <kbd>K</kbd>                          | Search chats, folders and actions     |
| <kbd>⌘</kbd> <kbd>P</kbd>                          | Open any file in the current checkout |
| <kbd>Ctrl</kbd> <kbd>Tab</kbd>                     | Switch between recent chats           |
| <kbd>⌘</kbd> <kbd>J</kbd>                          | Toggle the terminal                   |
| <kbd>⌘</kbd> <kbd>R</kbd>                          | Toggle the Review tab                 |
| <kbd>Enter</kbd> while a run is going              | Queue a follow-up                     |
| <kbd>⌘</kbd> <kbd>Enter</kbd> while a run is going | Steer the current run                 |
| <kbd>⌘</kbd> <kbd>Enter</kbd> in a new chat        | Start it and stay to write the next   |
| <kbd>Shift</kbd>-click a model in a new chat       | Also run the prompt with that model   |

## Build from source

Requires Node 22.19 or newer, [pnpm](https://pnpm.io) through `corepack`, and a stable
[Rust](https://rustup.rs) toolchain for the backend host (on Windows with the MSVC build tools).

```bash
corepack enable
pnpm install
(cd crates && cargo build -p pegasus-host)        # the backend host the app starts
pnpm dev                                         # run the app with hot reload
pnpm check                                       # format, lint, boundaries, types and unit tests
pnpm --filter @pi-gui/desktop run package:win    # Windows installer (on Windows)
pnpm --filter @pi-gui/desktop run package        # macOS app (on a Mac)
```

The app is an Electron shell with a typed IPC boundary between the React renderer
(`apps/desktop/src`), the preload bridge and the main process (`apps/desktop/electron`).
`packages/pi-sdk-driver` adapts the pi coding agent without forking it, and pi's own session
files stay the source of truth. `crates/pegasus-host` is the Rust host; its protocol schema in
`crates/pegasus-core/src/protocol.rs` generates `packages/host-protocol`. See
[docs/architecture.md](docs/architecture.md).

## Roadmap

- **More of the backend in Rust.** The agent runtime as a worker process under the host, so
  runs survive an app quit or update, and per-chat updates instead of whole-state pushes. The
  React UI stays.
- **iPhone app in TestFlight**, with push notifications.

## Credits

- [pi-gui](https://github.com/minghinmatthewlam/pi-gui) by Matthew Lam, the app Pegasus is
  built from.
- [pi](https://github.com/earendil-works/pi) and
  [`@earendil-works/pi-coding-agent`](https://www.npmjs.com/package/@earendil-works/pi-coding-agent),
  the agent runtime underneath.
- [Bklit UI](https://github.com/bklit/bklit-ui) for the usage charts.
- [T3 Code](https://github.com/pingdotgg/t3code) for the mobile app's native modules (MIT, see
  `apps/mobile/LICENSE-T3`).

## License

[MIT](./LICENSE). The original pi-gui copyright notice is kept in the license file.
