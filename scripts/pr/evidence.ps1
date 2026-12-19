#Requires -Version 7
<#
.SYNOPSIS
  Publishes <Dir>/evidence.md and every png/jpg/gif/mp4/mov/webm beside it as the PR artifact "evidence",
  pinned to the PR's exact head sha. The merge gate (merge.ps1) needs this artifact.
  Reference the media from evidence.md as ![alt](./file.png). Helpers: render.mjs (terminal, chart, page).
.EXAMPLE
  pwsh -File scripts/pr/evidence.ps1 -Pr 47 -Dir D:\Pi\ci\evidence\47
#>
param(
    [Parameter(Mandatory)][int]$Pr,
    [Parameter(Mandatory)][string]$Dir,
    [string]$Repo = 'geonq/pegasus'
)
$ErrorActionPreference = 'Stop'
$report = Join-Path $Dir 'evidence.md'
if (-not (Test-Path $report)) { throw "$report is missing." }
$media = @(Get-ChildItem $Dir -File | Where-Object Extension -In '.png', '.jpg', '.jpeg', '.gif', '.mp4', '.mov', '.webm')
if (-not $media) { throw "No image or video in $Dir; evidence must be visual." }
$head = (gh pr view $Pr -R $Repo --json headRefOid --jq .headRefOid).Trim()
$attach = $media | ForEach-Object { '--attach'; "$($_.FullName)#$($_.Name)" }
gh pr-artifact publish $Pr -R $Repo --name evidence --body-file $report --commit $head @attach
if ($LASTEXITCODE -ne 0) { throw "gh pr-artifact publish failed (exit $LASTEXITCODE)" }
"Published evidence for PR #$Pr at $head with $($media.Count) media file(s)."
