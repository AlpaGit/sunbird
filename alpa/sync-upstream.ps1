<#
.SYNOPSIS
Synchronise le fork AlpaGit/sunbird avec sunbird-tools/sunbird sans conflits
(y compris si upstream/main fait un force-update). Compatible PowerShell 5.1 & 7+.
#>
[CmdletBinding()]
param(
    [switch]$Merge,
    [switch]$Push
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path

function Invoke-Git {
    param([Parameter(ValueFromRemainingArguments = $true)][string[]]$GitArgs)
    $prev = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $out = & git @GitArgs 2>&1
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prev
    }
    foreach ($line in $out) { Write-Host $line }
    if ($code -ne 0) {
        throw "git $($GitArgs -join ' ') failed with exit code $code"
    }
}

Push-Location $RepoRoot
try {
    $dirty = (& git status --porcelain)
    if ($dirty) {
        throw "Working tree is not clean. Commit or stash your changes first."
    }

    $remotes = (& git remote)
    if ($remotes -notcontains "upstream") {
        Invoke-Git remote add upstream https://github.com/sunbird-tools/sunbird.git
    }

    Write-Host "Fetching upstream..." -ForegroundColor Cyan
    Invoke-Git fetch upstream main

    $prevBranch = (& git rev-parse --abbrev-ref HEAD).Trim()
    $oldMain = (& git rev-parse main).Trim()

    $prev = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    & git merge-base --is-ancestor main upstream/main 2>$null
    $isAncestor = ($LASTEXITCODE -eq 0)
    $ErrorActionPreference = $prev

    Write-Host "Updating main to upstream/main..." -ForegroundColor Cyan
    Invoke-Git checkout main
    if ($isAncestor) {
        Invoke-Git merge --ff-only upstream/main
    } else {
        Write-Host "upstream/main history was rewritten; resetting main cleanly..." -ForegroundColor Yellow
        Invoke-Git reset --hard upstream/main
    }

    if ($Push) {
        Write-Host "Pushing origin/main..." -ForegroundColor Cyan
        if ($isAncestor) {
            Invoke-Git push origin main
        } else {
            Invoke-Git push --force-with-lease origin main
        }
    }

    Write-Host "Updating branch alpa from main..." -ForegroundColor Cyan
    Invoke-Git checkout alpa
    if ($Merge -and $isAncestor) {
        Invoke-Git merge main
    } elseif ($isAncestor) {
        Invoke-Git rebase main
    } else {
        Invoke-Git rebase --onto main $oldMain alpa
    }

    if ($Push) {
        if ($Merge -and $isAncestor) {
            Invoke-Git push origin alpa
        } else {
            Invoke-Git push --force-with-lease origin alpa
        }
    }

    if ($prevBranch -and $prevBranch -ne "alpa" -and $prevBranch -ne "HEAD") {
        Invoke-Git checkout $prevBranch
    }

    Write-Host "Sync complete." -ForegroundColor Green
} finally {
    Pop-Location
}
