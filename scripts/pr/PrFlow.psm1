Set-StrictMode -Version 3.0

# A checker posts its verdict as a PR comment (GitHub refuses approving your own PR, and every agent is geonq).
# Format, first line:  Verdict for <40-hex sha>: PASS   (or FAIL)
$script:VerdictPattern = '(?m)^Verdict for ([0-9a-f]{40}): (PASS|FAIL)\b'

function Get-PrVerdict {
    <# Returns the newest verdict among the comment bodies: @{ Sha; Result } or $null. #>
    param([string[]]$Bodies)
    $latest = $null
    foreach ($body in $Bodies) {
        foreach ($m in [regex]::Matches([string]$body, $script:VerdictPattern)) {
            $latest = @{ Sha = $m.Groups[1].Value; Result = $m.Groups[2].Value }
        }
    }
    $latest
}

function Test-VerdictAllowsMerge {
    <# A verdict counts only for the exact head it names; any later commit voids it. Returns $null when allowed, else the reason. #>
    param($Verdict, [string]$HeadSha)
    if (-not $Verdict) { return "no checker verdict on the PR yet" }
    if ($Verdict.Sha -ne $HeadSha) { return "the verdict is for $($Verdict.Sha.Substring(0, 10)), but the head is $($HeadSha.Substring(0, 10)); a checker must verify the new head" }
    if ($Verdict.Result -ne 'PASS') { return "the checker verdict for $($HeadSha.Substring(0, 10)) is FAIL" }
    $null
}

function Test-EvidenceAllowsMerge {
    param($Artifacts, [string]$HeadSha)
    $e = @($Artifacts | Where-Object name -eq 'evidence') | Select-Object -First 1
    if (-not $e) { return 'no "evidence" artifact on the PR (scripts/pr/evidence.ps1)' }
    if ($e.commitOid -ne $HeadSha) { return "the evidence artifact is for $("$($e.commitOid)".PadRight(10).Substring(0, 10).Trim()), but the head is $($HeadSha.Substring(0, 10)); republish it" }
    if ([string]$e.body -notmatch '(?i)(!\[[^\]]*\]\([^)]+\)|<(img|video)\b)') { return 'the evidence artifact shows no image or video' }
    $null
}

function Get-DocsNote {
    param([string[]]$Changed, [string]$Reason)
    $files = @($Changed | Where-Object { $_ })
    if ($files.Count) { return "Updated: $($files -join ', ')" }
    if ([string]::IsNullOrWhiteSpace($Reason)) { throw 'This branch changes no docs. Update the docs it makes wrong, or pass -Docs "<why no doc is affected>".' }
    "None affected: $($Reason.Trim())"
}

Export-ModuleMember -Function Get-PrVerdict, Test-VerdictAllowsMerge, Test-EvidenceAllowsMerge, Get-DocsNote
