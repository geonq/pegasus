#Requires -Version 7
<#
.SYNOPSIS
  Opens a PR on geonq/pegasus for the current task branch after the local CI passes on its exact HEAD.
  Run inside the task worktree (D:\Pi\worktrees\task-<slug>, branch task/<slug>).
.EXAMPLE
  pwsh -File scripts/pr/open.ps1 -What "Fix model picker losing GPT models" -Why "..." -Acceptance "first check | second check"
  (pwsh -File passes one string per parameter, so separate criteria with |)
#>
param(
    [Parameter(Mandatory)][string]$What,
    [Parameter(Mandatory)][string]$Why,
    [Parameter(Mandatory)][string[]]$Acceptance,
    [string]$Evidence = '',
    [string]$Docs = '',
    [string]$StateDir = 'D:\Pi\ci\local-ci',
    # The runner takes pnpm from the main checkout's install; it still checks the exact SHA in its own worktree.
    [string]$Repo = 'D:\Pi\pi-gui'
)
$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'PrFlow.psm1') -Force
$Acceptance = @($Acceptance | ForEach-Object { $_ -split '\s*\|\s*' } | Where-Object { $_ })
$branch = (git branch --show-current).Trim()
if ($branch -notlike 'task/*') { throw "Run this on a task/<slug> branch in its own worktree, not '$branch'." }
if (git status --porcelain) { throw 'Commit your changes first; the PR is opened for the committed HEAD only.' }
$head = (git rev-parse HEAD).Trim()
git fetch -q geonq main
if ($LASTEXITCODE -ne 0) { throw 'git fetch from geonq failed' }
$changedDocs = @(git diff --name-only 'geonq/main...HEAD' -- '*.md')
if ($LASTEXITCODE -ne 0) { throw 'git diff against geonq/main failed' }
$docsSection = "## Docs`n$(Get-DocsNote -Changed $changedDocs -Reason $Docs)"

& (Join-Path $Repo 'scripts/local-ci/run-ci.ps1') -Sha $head -Repo $Repo -SkipIos -WaitSeconds 1800 -StateDir $StateDir
if ($LASTEXITCODE -ne 0) { throw "Local CI failed for $($head.Substring(0, 10)) (exit $LASTEXITCODE); fix it before opening a PR." }

git push -q geonq "HEAD:refs/heads/$branch"
if ($LASTEXITCODE -ne 0) { throw 'git push to geonq failed' }

$body = @"
## What
$What

## Why
$Why

## Acceptance
$(($Acceptance | ForEach-Object { "- [ ] $_" }) -join "`n")

$docsSection

## Evidence
- Local CI passed for ``$head`` (state: $StateDir\status.json)
$Evidence

Head SHA: ``$head``
A checker verdict must name this exact SHA: ``Verdict for $head`: PASS``
"@
$bodyFile = Join-Path ([IO.Path]::GetTempPath()) "pr-body-$($head.Substring(0, 10)).md"
Set-Content -Path $bodyFile -Value $body -Encoding utf8
$existing = gh pr list -R geonq/pegasus --head $branch --state open --json number --jq '.[0].number'
if ($existing) { gh pr edit $existing -R geonq/pegasus --body-file $bodyFile | Out-Null; "PR #$existing updated for $($head.Substring(0, 10))" }
else { gh pr create -R geonq/pegasus --base main --head $branch --title $What --body-file $bodyFile }
Remove-Item $bodyFile -ErrorAction SilentlyContinue
