# PR flow

Every change lands through a PR on geonq/pegasus, checked by a fresh agent that runs it.

1. **Work** in your own worktree: `git -C D:\Pi\pi-gui worktree add D:\Pi\worktrees\task-<slug> -b task/<slug> main`.
2. **Open**: commit, then `pwsh -File scripts/pr/open.ps1 -What ... -Why ... -Acceptance "first | second"`
   (criteria separated by `|`).
   When the branch changes no Markdown file, also pass `-Docs "<why no doc is affected>"`; it refuses otherwise.
   It runs the local CI on the exact HEAD, pushes the branch and opens (or updates) the PR.
3. **Evidence**: `pwsh -File scripts/pr/evidence.ps1 -Pr <n> -Dir <folder>` publishes `<folder>/evidence.md` plus every
   png/jpg/gif/mp4/mov/webm there as the PR artifact `evidence`, pinned to the exact head sha. Show the change working,
   not the diff, with `node scripts/pr/render.mjs`:
   - UI (`apps/desktop/src`, `apps/mobile`): before/after screenshots of the real app (Playwright e2e harness or verify-pi-gui), or a short recording. `render.mjs page` shots a page.
   - Performance: `render.mjs chart out.png before.json after.json` (arrays of ms; bars of median, p95, max with n).
   - Behaviour, backend, Rust: `render.mjs terminal out.png raw.log -- <command>` renders the real command and its output, and keeps the raw log.
     Reference the media from `evidence.md` as `![alt](./file.png)`. A new commit voids the artifact: republish it.
4. **Check**: start a fresh child with only the PR number, head SHA and acceptance criteria; use the
   prompt below. It posts the verdict as a PR comment. It uses the `implementer` role because it must
   run commands (`reviewer` is read-only); the prompt forbids edits and commits.
5. **Merge**: `pwsh -File scripts/pr/merge.ps1 -Pr <n>`. It refuses without an `evidence` artifact for the exact head that contains an image or video, refuses without a PASS verdict for the
   exact head, refuses a branch behind main (rebase, push, get a new verdict), runs the local CI, pushes
   the head as main (fast-forward) and updates `D:\Pi\pi-gui` when its tree is clean.

Owner approval is still needed for sandbox files (see the pegasus skill).

## Checker prompt

```
[PI_CHILD_ROLE=implementer]
Load skills: code, pegasus. You are a CHECKER: run things, never edit, commit or push.
Verify PR #<n> on geonq/pegasus at head <sha> against these criteria:
<acceptance list>
Do not read the implementer's chat. Steps:
1. git -C D:\Pi\pi-gui fetch geonq; git -C D:\Pi\pi-gui worktree add --detach D:\Pi\worktrees\check-<sha7> <sha>
2. pwsh -File scripts/local-ci/run-ci.ps1 -Sha <sha> -SkipIos -StateDir D:\Pi\ci\local-ci
3. Exercise each criterion on the real app (verify-pi-gui skill; smoke checker when present); keep screenshots.
   Check the PR's `evidence` artifact (gh pr-artifact list <n> -R geonq/pegasus --json name,commitOid,body): it must be for <sha>
   and visibly show every acceptance criterion working. If it does not, the verdict is FAIL.
   Publish your own artifact: put checker-evidence.md (what you exercised, per criterion) and your screenshots in a folder, then
   gh pr-artifact publish <n> -R geonq/pegasus --name checker-evidence --body-file <folder>\checker-evidence.md --commit <sha> --attach <folder>\<shot>.png ...
   Check the docs: if the change makes README, CODEMAP, AGENTS.md, docs/ or a nested README wrong and the PR does not fix it,
   or the PR's Docs reason is false, the verdict is FAIL.
4. gh pr comment <n> -R geonq/pegasus --body-file <file>, first line exactly:
   Verdict for <full 40-char sha>: PASS   (or FAIL)
   then per criterion: observed result + evidence path; then CI exit code.
5. Remove your worktree by its exact path. Report the verdict with evidence.
```

Why a comment and not a GitHub approval: every agent acts as `geonq`, and GitHub refuses approving your own PR.
Tests: `pwsh -File scripts/pr/tests/run-tests.ps1`.
