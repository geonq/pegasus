#Requires -Version 7
<#
.SYNOPSIS
  Lands a PR on geonq main: needs a checker PASS verdict for the exact head, rebases onto main (a moved
  head voids the verdict), runs the local CI on the result, pushes it as main, closes the PR, and
  fast-forwards D:\Pi\pi-gui when its tree is clean. Linear history, no merge commits.
.EXAMPLE
  pwsh -File scripts/pr/merge.ps1 -Pr 42
#>
param(
    [Parameter(Mandatory)][int]$Pr,
    [string]$Repo = 'D:\Pi\pi-gui',
    [string]$StateDir = 'D:\Pi\ci\local-ci'
)
$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'PrFlow.psm1') -Force
$ci = Join-Path $Repo 'scripts/local-ci/run-ci.ps1'

$info = gh pr view $Pr -R geonq/pegasus --json headRefName,headRefOid,state,comments | ConvertFrom-Json
if ($info.state -ne 'OPEN') { throw "PR #$Pr is $($info.state)." }
$head = $info.headRefOid
$why = Test-VerdictAllowsMerge -Verdict (Get-PrVerdict -Bodies @($info.comments | ForEach-Object body)) -HeadSha $head
if ($why) { throw "PR #${Pr} cannot merge: $why." }

$artifacts = @(gh pr-artifact list $Pr -R geonq/pegasus --json name,commitOid,body | ConvertFrom-Json)
if ($LASTEXITCODE -ne 0) { throw "gh pr-artifact list failed (exit $LASTEXITCODE); cannot check the evidence" }
$why = Test-EvidenceAllowsMerge -Artifacts $artifacts -HeadSha $head
if ($why) { throw "PR #${Pr} cannot merge: $why." }

git -C $Repo fetch -q geonq main $info.headRefName
if ($LASTEXITCODE -ne 0) { throw 'git fetch geonq failed' }
$main = (git -C $Repo rev-parse geonq/main).Trim()
git -C $Repo merge-base --is-ancestor $main $head
if ($LASTEXITCODE -ne 0) {
    throw "PR #$Pr is behind geonq/main. Rebase task branch $($info.headRefName) onto main in its worktree, push it, and get a new checker verdict for the new head."
}

& $ci -Sha $head -Repo $Repo -SkipIos -WaitSeconds 1800 -StateDir $StateDir
if ($LASTEXITCODE -ne 0) { throw "Local CI failed for $($head.Substring(0, 10)) (exit $LASTEXITCODE); not merged." }

$env:PEGASUS_MERGE = '1'
try {
    git -C $Repo push -q geonq "${head}:refs/heads/main"
    if ($LASTEXITCODE -ne 0) { throw 'push to geonq main failed (someone landed first? re-run after rebasing)' }
} finally { Remove-Item Env:PEGASUS_MERGE }
gh pr comment $Pr -R geonq/pegasus --body "Merged $head into main by scripts/pr/merge.ps1 (fast-forward)." | Out-Null

if ((git -C $Repo branch --show-current).Trim() -eq 'main' -and -not (git -C $Repo status --porcelain --untracked-files=no)) {
    git -C $Repo merge -q --ff-only $head
    "D:\Pi\pi-gui main fast-forwarded to $($head.Substring(0, 10))"
} else { "D:\Pi\pi-gui has local edits or is not on main; it was left alone. Run git pull --ff-only there later." }
"PR #$Pr landed as $($head.Substring(0, 10))"
