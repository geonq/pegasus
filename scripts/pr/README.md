# PR flow

Every change lands through a PR on geonq/pegasus, checked by a fresh agent that runs it.

1. **Work** in your own worktree: `git -C D:\Pi\pi-gui worktree add D:\Pi\worktrees\task-<slug> -b task/<slug> main`.
2. **Open**: commit, then `pwsh -File scripts/pr/open.ps1 -What ... -Why ... -Acceptance "first | second"`
   (criteria separated by `|`).
   It runs the local CI on the exact HEAD, pushes the branch and opens (or updates) the PR.
3. **Check**: start a fresh child with only the PR number, head SHA and acceptance criteria; use the
   prompt below. It posts the verdict as a PR comment. It uses the `implementer` role because it must
   run commands (`reviewer` is read-only); the prompt forbids edits and commits.
4. **Merge**: `pwsh -File scripts/pr/merge.ps1 -Pr <n>`. It refuses without a PASS verdict for the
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
2. pwsh -File scripts/local-ci/run-ci.ps1 -Sha <sha> -SkipIos -StateDir D:\Pi\scratch\local-ci-state
3. Exercise each criterion on the real app (verify-pi-gui skill; smoke checker when present); keep screenshots.
4. gh pr comment <n> -R geonq/pegasus --body-file <file>, first line exactly:
   Verdict for <full 40-char sha>: PASS   (or FAIL)
   then per criterion: observed result + evidence path; then CI exit code.
5. Remove your worktree by its exact path. Report the verdict with evidence.
```

Why a comment and not a GitHub approval: every agent acts as `geonq`, and GitHub refuses approving your own PR.
Tests: `pwsh -File scripts/pr/tests/run-tests.ps1`.
