<#
.SYNOPSIS
Synchronise le fork AlpaGit/sunbird avec sunbird-tools/sunbird sans conflits
(y compris si upstream/main fait un force-update).
#>
[CmdletBinding()]
param(
    [switch]$Merge,
    [switch]$Push
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path

Push-Location $RepoRoot
try {
    $dirty = git status --porcelain
    if ($dirty) {
        throw "Working tree is not clean. Commit or stash your changes first."
    }

    $remotes = git remote
    if ($remotes -notcontains "upstream") {
        git remote add upstream https://github.com/sunbird-tools/sunbird.git
    }

    Write-Host "Fetching upstream..." -ForegroundColor Cyan
    git fetch upstream main

    $prevBranch = (git rev-parse --abbrev-ref HEAD).Trim()
    $oldMain = (git rev-parse main).Trim()

    git merge-base --is-ancestor main upstream/main 2>$null
    $isAncestor = ($LASTEXITCODE -eq 0)

    Write-Host "Updating main to upstream/main..." -ForegroundColor Cyan
    git checkout main
    if ($isAncestor) {
        git merge --ff-only upstream/main
    } else {
        Write-Host "upstream/main history was rewritten; resetting main cleanly..." -ForegroundColor Yellow
        git reset --hard upstream/main
    }

    if ($Push) {
        Write-Host "Pushing origin/main..." -ForegroundColor Cyan
        if ($isAncestor) {
            git push origin main
        } else {
            git push --force-with-lease origin main
        }
    }

    Write-Host "Updating branch alpa from main..." -ForegroundColor Cyan
    git checkout alpa
    if ($Merge -and $isAncestor) {
        git merge main
    } elseif ($isAncestor) {
        git rebase main
    } else {
        git rebase --onto main $oldMain alpa
    }

    if ($Push) {
        if ($Merge -and $isAncestor) {
            git push origin alpa
        } else {
            git push --force-with-lease origin alpa
        }
    }

    if ($prevBranch -and $prevBranch -ne "alpa" -and $prevBranch -ne "HEAD") {
        git checkout $prevBranch
    }

    Write-Host "Sync complete." -ForegroundColor Green
} finally {
    Pop-Location
}
