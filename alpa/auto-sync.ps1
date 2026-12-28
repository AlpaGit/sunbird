<#
.SYNOPSIS
Synchronisation horaire automatique de AlpaGit/sunbird avec sunbird-tools/sunbird.

Fonctionnement (execute silencieusement toutes les heures via Windows Task Scheduler) :
1. Verrou mono-instance (evite tout chevauchement pendant un build --release)
2. Recupere upstream/main -> met a jour origin/main et rebase alpa -> pousse origin/alpa
   (si le rebase echoue, abort proprement et log sans casser l'existant)
3. Determine s'il faut recompiler & publier une nouvelle GitHub Release :
   - Nouvelle version dans Cargo.toml (ex. 0.8.9 -> 0.8.10), OU
   - Nouvelle build locale de Discord Phoenix (phoenix-2.0.xxxxx) avec un commit upstream non publie, OU
   - Commits upstream touchant le code desktop/plugin depuis la derniere release ET cooldown >= 4h
4. Si rebuild requis :
   - Compile --release (phoenix-loader + phoenix-inject)
   - Publie la GitHub Release sur AlpaGit/sunbird
   - Deploie en local sans JAMAIS couper un Discord actif (met en attente dans pending\ si Discord tourne)
#>
[CmdletBinding()]
param(
    [switch]$ForceRelease,
    [int]$CooldownHours = 4
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$sunbirdDir = Join-Path $env:LOCALAPPDATA "Sunbird"
New-Item -ItemType Directory -Force $sunbirdDir | Out-Null

$logPath = Join-Path $sunbirdDir "auto-sync.log"
$lockPath = Join-Path $sunbirdDir "auto-sync.lock"
$statePath = Join-Path $sunbirdDir "auto-sync-state.json"
$pendingDir = Join-Path $sunbirdDir "pending"
$tagFile = Join-Path $sunbirdDir "alpa-release.txt"
$TargetDir = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { "D:\cargo-targets\sunbird" }

function Write-Log([string]$msg) {
    $ts = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
    $line = "[$ts] $msg"
    Add-Content -Path $logPath -Value $line -ErrorAction SilentlyContinue
    Write-Output $line
}

# Rotate log if > 256 KB
if ((Test-Path $logPath) -and ((Get-Item $logPath).Length -gt 262144)) {
    $tail = Get-Content $logPath -Tail 400
    Set-Content -Path $logPath -Value $tail -ErrorAction SilentlyContinue
}

# Single-instance lock (check if recorded PID is still alive)
if (Test-Path $lockPath) {
    $lockPid = (Get-Content $lockPath -Raw -ErrorAction SilentlyContinue).Trim()
    if ($lockPid -match '^\d+$' -and (Get-Process -Id ([int]$lockPid) -ErrorAction SilentlyContinue)) {
        Write-Log "Skip: another auto-sync instance (PID $lockPid) is already running."
        exit 0
    }
    Remove-Item $lockPath -Force -ErrorAction SilentlyContinue
}
Set-Content -Path $lockPath -Value $PID -NoNewline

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
    if ($code -ne 0) {
        $msg = ($out | Out-String).Trim()
        throw "git $($GitArgs -join ' ') failed ($code): $msg"
    }
    return $out
}

function Load-State {
    if (Test-Path $statePath) {
        try { return (Get-Content $statePath -Raw | ConvertFrom-Json) } catch { }
    }
    return [pscustomobject]@{
        lastReleasedUpstreamSha = ""
        lastReleasedVersion     = ""
        lastReleasedTag         = ""
        lastReleaseUtc          = ""
        lastLocalPhoenixBuild   = ""
    }
}

function Save-State($st) {
    $st | ConvertTo-Json -Depth 4 | Set-Content -Path $statePath -Encoding utf8
}

function Get-LatestLocalPhoenixBuild {
    $dir = Join-Path $env:LOCALAPPDATA "Discord"
    if (-not (Test-Path $dir)) { return "" }
    $latest = Get-ChildItem -Path $dir -Directory -Filter "phoenix-*" -ErrorAction SilentlyContinue |
        Sort-Object Name -Descending |
        Select-Object -First 1
    if ($latest) { return $latest.Name }
    return ""
}

function Get-SunbirdVersion {
    $m = Get-Content (Join-Path $RepoRoot "Cargo.toml") | Select-String '^version\s*=\s*"([^"]+)"' | Select-Object -First 1
    if ($m) { return $m.Matches[0].Groups[1].Value }
    return ""
}

try {
    Push-Location $RepoRoot
    $state = Load-State

    # Ensure working tree is clean before touching git
    $dirty = git status --porcelain
    if ($dirty) {
        Write-Log "Skip: working tree in $RepoRoot is dirty; refusing to auto-sync."
        exit 0
    }

    $remotes = git remote
    if ($remotes -notcontains "upstream") {
        git remote add upstream https://github.com/sunbird-tools/sunbird.git
    }

    # Sync bundled MCP plugin from D:\discord-phoenix-mcp if present and newer
    $mcpRepoPlugin = "D:\discord-phoenix-mcp\plugin\sunbird-discord-mcp.js"
    $localPlugin = Join-Path $RepoRoot "alpa\plugins\sunbird-discord-mcp.js"
    $pluginUpdated = $false
    if ((Test-Path $mcpRepoPlugin) -and (Test-Path $localPlugin)) {
        $h1 = (Get-FileHash $mcpRepoPlugin -Algorithm SHA256).Hash
        $h2 = (Get-FileHash $localPlugin -Algorithm SHA256).Hash
        if ($h1 -ne $h2) {
            Copy-Item $mcpRepoPlugin $localPlugin -Force
            git checkout alpa
            git add alpa/plugins/sunbird-discord-mcp.js
            git commit -m "alpa: sync bundled sunbird-discord-mcp.js from discord-phoenix-mcp"
            git push origin alpa
            $pluginUpdated = $true
            Write-Log "Synced updated sunbird-discord-mcp.js into alpa branch."
        }
    }

    $oldMain = (Invoke-Git rev-parse main | Select-Object -First 1).ToString().Trim()
    Invoke-Git fetch upstream main | Out-Null
    $newUpstream = (Invoke-Git rev-parse upstream/main | Select-Object -First 1).ToString().Trim()

    if ($newUpstream -ne $oldMain) {
        Write-Log "Upstream changed: $($oldMain.Substring(0,8)) -> $($newUpstream.Substring(0,8)). Syncing..."
        try {
            $prevEap = $ErrorActionPreference
            $ErrorActionPreference = "Continue"
            try {
                & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot "sync-upstream.ps1") -Push 2>&1 | ForEach-Object { Write-Log "  [sync] $_" }
                $syncCode = $LASTEXITCODE
            } finally {
                $ErrorActionPreference = $prevEap
            }
            if ($syncCode -ne 0) { throw "sync-upstream.ps1 exited with $syncCode" }
        } catch {
            Write-Log "ERROR during rebase/sync: $_. Aborting rebase cleanly."
            $prevEap = $ErrorActionPreference
            $ErrorActionPreference = "Continue"
            & git rebase --abort 2>$null
            & git checkout alpa 2>$null
            $ErrorActionPreference = $prevEap
            exit 1
        }
    } else {
        Write-Log "Upstream main unchanged ($($oldMain.Substring(0,8)))."
    }

    Invoke-Git checkout alpa | Out-Null
    $currentMain = (Invoke-Git rev-parse main | Select-Object -First 1).ToString().Trim()
    $currentVer = Get-SunbirdVersion
    $localPhoenix = Get-LatestLocalPhoenixBuild

    # Seed state on first run from latest GitHub release if state is empty
    if (-not $state.lastReleasedUpstreamSha) {
        $existingTag = if (Test-Path $tagFile) { (Get-Content $tagFile -Raw).Trim() } else { "" }
        if (-not $existingTag) {
            try {
                $existingTag = (gh release view --repo AlpaGit/sunbird --json tagName --jq .tagName 2>$null).Trim()
            } catch { }
        }
        $state.lastReleasedUpstreamSha = $currentMain
        $state.lastReleasedVersion = $currentVer
        $state.lastReleasedTag = $existingTag
        $state.lastReleaseUtc = (Get-Date).ToUniversalTime().ToString("o")
        $state.lastLocalPhoenixBuild = $localPhoenix
        Save-State $state
        if (-not $ForceRelease) {
            Write-Log "Initialized auto-sync state at Sunbird $currentVer ($($currentMain.Substring(0,8))), tag=$existingTag, phoenix=$localPhoenix."
            exit 0
        }
    }

    # Decide whether a new release build is warranted
    $needRelease = $false
    $reason = ""

    if ($ForceRelease) {
        $needRelease = $true
        $reason = "forced"
    } elseif ($pluginUpdated) {
        $needRelease = $true
        $reason = "sunbird-discord-mcp.js updated"
    } elseif ($currentVer -and $currentVer -ne $state.lastReleasedVersion) {
        $needRelease = $true
        $reason = "Sunbird version bumped ($($state.lastReleasedVersion) -> $currentVer)"
    } elseif ($currentMain -ne $state.lastReleasedUpstreamSha) {
        # Check if desktop-relevant files changed since last released SHA
        $desktopPaths = @(
            "crates/sigs", "crates/runtime", "crates/runtime-desktop", "crates/ui-desktop",
            "crates/hook", "crates/inject", "crates/loader", "crates/themes", "crates/icon",
            "Cargo.toml", "Cargo.lock"
        )
        $diffFiles = @()
        try {
            $diffFiles = @(git diff --name-only "$($state.lastReleasedUpstreamSha)..$currentMain" -- @desktopPaths 2>$null)
        } catch {
            # If old SHA was pruned by upstream force-push, treat as desktop-changed
            $diffFiles = @("crates/sigs")
        }

        if ($diffFiles.Count -gt 0) {
            $hoursSince = 999
            if ($state.lastReleaseUtc) {
                try {
                    $lastDt = [datetime]::Parse($state.lastReleaseUtc).ToUniversalTime()
                    $hoursSince = ((Get-Date).ToUniversalTime() - $lastDt).TotalHours
                } catch { }
            }
            $phoenixChanged = ($localPhoenix -and $localPhoenix -ne $state.lastLocalPhoenixBuild)
            if ($phoenixChanged) {
                $needRelease = $true
                $reason = "new local Discord Phoenix ($localPhoenix) + $($diffFiles.Count) desktop files updated upstream"
            } elseif ($hoursSince -ge $CooldownHours) {
                $needRelease = $true
                $reason = "$($diffFiles.Count) desktop files updated upstream ($([math]::Round($hoursSince,1))h since last release)"
            } else {
                Write-Log "Desktop upstream commits detected ($($diffFiles.Count) files), waiting for cooldown ($([math]::Round($hoursSince,1))h / ${CooldownHours}h)."
            }
        } else {
            Write-Log "Upstream commits do not affect Windows desktop binaries; skipping rebuild."
            $state.lastReleasedUpstreamSha = $currentMain
            $state.lastLocalPhoenixBuild = $localPhoenix
            Save-State $state
        }
    } elseif ($localPhoenix -and $localPhoenix -ne $state.lastLocalPhoenixBuild) {
        Write-Log "New local Discord Phoenix detected ($localPhoenix); upstream has no newer commits yet."
        $state.lastLocalPhoenixBuild = $localPhoenix
        Save-State $state
    }

    if (-not $needRelease) {
        Write-Log "Up to date (Sunbird $currentVer, upstream $($currentMain.Substring(0,8)), phoenix $localPhoenix)."
        exit 0
    }

    Write-Log "Starting release build + publish (reason: $reason)..."
    $shortSha = (Invoke-Git rev-parse --short HEAD | Select-Object -First 1).ToString().Trim()
    $newTag = "alpa-" + (Get-Date -Format "yyyy.MM.dd-HHmm") + "-" + $shortSha

    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot "publish-release.ps1") -Tag $newTag 2>&1 | ForEach-Object { Write-Log "  [release] $_" }
        $relCode = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevEap
    }
    if ($relCode -ne 0) { throw "publish-release.ps1 failed with $relCode" }

    # Deploy locally WITHOUT killing a running Discord call
    $relOut = Join-Path $TargetDir "release"
    $phoenixRunning = Get-Process -Name "Discord","DiscordDevelopment","DiscordCanary","DiscordPTB" -ErrorAction SilentlyContinue | Where-Object {
        $_.Path -like "*\phoenix-*" -or $_.Path -like "*\DiscordPhoenix\*"
    }

    if ($phoenixRunning) {
        New-Item -ItemType Directory -Force $pendingDir | Out-Null
        Copy-Item (Join-Path $relOut "phoenix-inject.exe") (Join-Path $pendingDir "sunbird-alpa.exe") -Force
        Copy-Item (Join-Path $relOut "phoenix.dll") (Join-Path $pendingDir "phoenix-alpa.dll") -Force
        Copy-Item $localPlugin (Join-Path $pendingDir "sunbird-discord-mcp.js") -Force
        Set-Content -Path (Join-Path $pendingDir "alpa-release.txt") -Value $newTag -NoNewline
        Write-Log "Discord is running -> staged $newTag in $pendingDir (applies automatically on next Sunbird launch)."
    } else {
        Copy-Item (Join-Path $relOut "phoenix-inject.exe") (Join-Path $sunbirdDir "sunbird-alpa.exe") -Force
        Copy-Item (Join-Path $relOut "phoenix.dll") (Join-Path $sunbirdDir "phoenix-alpa.dll") -Force
        & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot "install-plugins.ps1") | Out-Null
        Set-Content -Path $tagFile -Value $newTag -NoNewline
        Write-Log "Discord not running -> deployed $newTag directly to $sunbirdDir."
    }

    $state.lastReleasedUpstreamSha = $currentMain
    $state.lastReleasedVersion = $currentVer
    $state.lastReleasedTag = $newTag
    $state.lastReleaseUtc = (Get-Date).ToUniversalTime().ToString("o")
    $state.lastLocalPhoenixBuild = $localPhoenix
    Save-State $state

    Write-Log "Auto-sync release $newTag complete!"
} catch {
    Write-Log "FATAL: $_"
    exit 1
} finally {
    Pop-Location -ErrorAction SilentlyContinue
    Remove-Item $lockPath -Force -ErrorAction SilentlyContinue
}
