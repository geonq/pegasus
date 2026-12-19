#Requires -Version 7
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
