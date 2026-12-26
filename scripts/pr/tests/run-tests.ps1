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

$img = '![after](./after.png)'
function Ev($name, $sha, $body) { @(@{ name = $name; commitOid = $sha; body = $body }) }
Check 'no artifacts blocks' ((Test-EvidenceAllowsMerge -Artifacts @() -HeadSha $a) -match 'no "evidence"')
Check 'other artifact name blocks' ($null -ne (Test-EvidenceAllowsMerge -Artifacts (Ev 'notes' $a $img) -HeadSha $a))
Check 'evidence for an older commit blocks' ((Test-EvidenceAllowsMerge -Artifacts (Ev 'evidence' $a $img) -HeadSha $b) -match 'republish')
Check 'evidence without a commit blocks' ($null -ne (Test-EvidenceAllowsMerge -Artifacts (Ev 'evidence' $null $img) -HeadSha $b))
Check 'text-only evidence blocks' ((Test-EvidenceAllowsMerge -Artifacts (Ev 'evidence' $a 'all green, trust me') -HeadSha $a) -match 'no image')
Check 'image evidence for the head allows' ($null -eq (Test-EvidenceAllowsMerge -Artifacts (Ev 'evidence' $a $img) -HeadSha $a))
Check 'video evidence for the head allows' ($null -eq (Test-EvidenceAllowsMerge -Artifacts (Ev 'evidence' $a '<video src="x.mp4"></video>') -HeadSha $a))

Check 'changed docs are listed' ((Get-DocsNote -Changed @('README.md', 'docs/a.md') -Reason '') -eq 'Updated: README.md, docs/a.md')
Check 'no docs with a reason is noted' ((Get-DocsNote -Changed @() -Reason 'test only') -eq 'None affected: test only')
$out = try { Get-DocsNote -Changed @() -Reason ' ' } catch { "$_" }
Check 'no docs and no reason is refused' ($out -match 'changes no docs')

function gh { $global:LASTEXITCODE = 0; if ($args -contains 'pr-artifact' -and $args -contains 'list') { $global:ghArtifacts } else { $global:ghPr } }
$global:ghPr = '{"headRefName":"task/x","headRefOid":"' + $a + '","state":"OPEN","comments":[{"body":"Verdict for ' + $a + ': PASS"}]}'
$global:ghArtifacts = '[{"name":"notes","commitOid":"' + $a + '","body":"![x](y.png)"}]'
$run = { & (Join-Path $PSScriptRoot '..\merge.ps1') -Pr 1 -Repo $env:TEMP *>&1 | Out-String }
$out = try { & $run } catch { "$_" }
Check 'merge.ps1 refuses without an evidence artifact' ($out -match 'no "evidence" artifact')
$global:ghArtifacts = '[{"name":"evidence","commitOid":"' + $a + '","body":"![x](y.png)"}]'
$out = try { & $run } catch { "$_" }
Check 'merge.ps1 passes the evidence gate with evidence' ($out -notmatch 'evidence' -and $out -match 'fetch')
Remove-Item Function:\gh

foreach ($f in 'open.ps1', 'merge.ps1', 'evidence.ps1', 'PrFlow.psm1') {
    $errs = $null; [void][Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot "..\$f"), [ref]$null, [ref]$errs)
    Check "$f parses" ($errs.Count -eq 0)
}
if ($failed) { "$failed failed"; exit 1 } else { 'all passed' }
