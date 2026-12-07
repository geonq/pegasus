#Requires -Version 7
# Self-checks for the PR verdict rule. Exit 0 when every case passes.
$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot '..\PrFlow.psm1') -Force
$a = 'a' * 40; $b = 'b' * 40
$failed = 0
function Check([string]$name, [bool]$ok) { if ($ok) { "ok   $name" } else { "FAIL $name"; $script:failed++ } }

Check 'no comments: no verdict' ($null -eq (Get-PrVerdict -Bodies @()))
Check 'unrelated comment: no verdict' ($null -eq (Get-PrVerdict -Bodies @('looks good to me')))
$v = Get-PrVerdict -Bodies @("Verdict for ${a}: FAIL`nlint", "Verdict for ${b}: PASS`nevidence")
Check 'newest verdict wins' ($v.Sha -eq $b -and $v.Result -eq 'PASS')
Check 'short sha is not a verdict' ($null -eq (Get-PrVerdict -Bodies @('Verdict for abc123: PASS')))
Check 'quoted mid-line is not a verdict' ($null -eq (Get-PrVerdict -Bodies @("see ``Verdict for ${a}: PASS``")))

Check 'missing verdict blocks' ($null -ne (Test-VerdictAllowsMerge -Verdict $null -HeadSha $a))
Check 'verdict for an older head blocks' ((Test-VerdictAllowsMerge -Verdict @{ Sha = $a; Result = 'PASS' } -HeadSha $b) -match 'new head')
Check 'FAIL blocks' ((Test-VerdictAllowsMerge -Verdict @{ Sha = $a; Result = 'FAIL' } -HeadSha $a) -match 'FAIL')
Check 'PASS for the exact head allows' ($null -eq (Test-VerdictAllowsMerge -Verdict @{ Sha = $a; Result = 'PASS' } -HeadSha $a))

foreach ($f in 'open.ps1', 'merge.ps1', 'PrFlow.psm1') {
    $errs = $null; [void][Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot "..\$f"), [ref]$null, [ref]$errs)
    Check "$f parses" ($errs.Count -eq 0)
}
if ($failed) { "$failed failed"; exit 1 } else { 'all passed' }
