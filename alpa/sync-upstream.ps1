<#
.SYNOPSIS
Synchronise le fork AlpaGit/sunbird avec sunbird-tools/sunbird sans conflits.

.DESCRIPTION
1. Recupere upstream/main (sunbird-tools/sunbird)
2. Met a jour la branche locale `main` en fast-forward et la pousse sur `origin/main`
3. Rebase (ou merge avec -Merge) la branche `alpa` sur `main`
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

    Write-Host "Fast-forwarding main to upstream/main..." -ForegroundColor Cyan
    git checkout main
    git merge --ff-only upstream/main

    if ($Push) {
        Write-Host "Pushing origin/main..." -ForegroundColor Cyan
        git push origin main
    }

    Write-Host "Updating branch alpa from main..." -ForegroundColor Cyan
    git checkout alpa
    if ($Merge) {
        git merge main
    } else {
        git rebase main
    }

    if ($Push) {
        if ($Merge) {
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
