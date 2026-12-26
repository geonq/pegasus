# Repo Guidelines

These rules apply for the full session.

## Workflow

- Read [CODEMAP.md](CODEMAP.md) first to find where a feature lives and how to verify it; update it in the same PR when files move (`node scripts/check-codemap.mjs` fails on stale paths and on dead `[text](path)` links in tracked Markdown files).
- Define success criteria before coding; if unclear, stop and clarify.
- For non-trivial work, plan verification before editing: name the affected user flow, observable result, failure cases, and existing commands that prove them. Start with the checked-in [desktop verification skill](.agents/skills/verify-pi-gui/SKILL.md) for desktop flows and [baseline checks](docs/ci-baseline.md) for repository checks.
- Every change lands through a PR checked by a fresh agent: work in your own worktree on `task/<slug>`, open with `scripts/pr/open.ps1`, land with `scripts/pr/merge.ps1` ([PR flow](scripts/pr/README.md)). Never commit to `main` in `D:\Pi\pi-gui` directly; never switch branches in another agent's worktree.
- Keep the docs true: every PR updates each doc its change makes wrong (README, CODEMAP, `AGENTS.md`, `docs/`, nested READMEs) or states why none is affected. Docs describe the current state; delete finished plans and old reports, git history keeps them.
- Commit in small focused checkpoints; don’t batch unrelated changes.
- Before closing non-trivial implementation work, review the diff for unnecessary abstractions, duplicate paths, unsafe escapes, and obsolete code; simplify within scope and rerun affected checks.

## Product

- This repo is building a Codex-style desktop app for `pi`; preserve that product direction.
- Desktop work is not done until it is verified on the real Electron surface, not only by unit tests.
- Transcript/timeline behavior, session correctness, and Codex-style UX are product features, not polish.
- Prefer clean reimplementation over patching around local complexity.

## Safety

- Never delete user session history, cached transcripts, screenshots, or temp artifacts without approval.
- Treat files you didn’t edit as read-only when multiple agents may be working.
- Ask before destructive commands or history rewrites.

## Structure

- Prefer path-scoped guidance in nested `AGENTS.md` files over growing this file.
- Follow the ownership and migration guidance in [docs/architecture.md](docs/architecture.md); target folders are not evidence that a migration is complete.
- Keep the desktop renderer/main/preload boundary tight; avoid broad Node exposure to the renderer.
- Keep `pi-sdk-driver` thin over `pi-mono`; don’t fork or reimplement `pi` runtime behavior unless necessary.

## Source Of Truth

- Root `AGENTS.md` is the repo instruction source of truth.
- Root `CLAUDE.md` should remain a symlink to `AGENTS.md`.
