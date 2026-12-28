<#
.SYNOPSIS
Launcher silencieux et transparent pour Sunbird (Alpa Edition) + Discord Phoenix MCP.

A chaque lancement du raccourci Sunbird :
1. Applique toute mise a jour pre-compilee en attente dans %LOCALAPPDATA%\Sunbird\pending\
2. Verifie rapidement (timeout 2.5s) s'il existe une nouvelle GitHub Release sur AlpaGit/sunbird
   et la telecharge avec verification SHA-256 (uniquement si Discord Phoenix ne tourne pas deja)
3. Demarre le Hub local discord-phoenix-mcp (127.0.0.1:47622) s'il est installe et arrete
4. Lance sunbird-alpa.exe sur le dernier dossier phoenix-2.0.xxxxx officiel (transparent apres MAJ Discord)
#>
[CmdletBinding()]
param(
    [string]$Repo = "AlpaGit/sunbird",
    [string]$DiscordRoot = "",
    [switch]$SkipUpdateCheck
)

$ErrorActionPreference = "SilentlyContinue"

$sunbirdDir = Join-Path $env:LOCALAPPDATA "Sunbird"
New-Item -ItemType Directory -Force $sunbirdDir | Out-Null
$logPath = Join-Path $sunbirdDir "launcher.log"

function Write-Log([string]$msg) {
    $ts = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
    Add-Content -Path $logPath -Value "[$ts] $msg" -ErrorAction SilentlyContinue
}

# Keep launcher.log compact (~300 lines max)
if ((Test-Path $logPath) -and ((Get-Item $logPath).Length -gt 65536)) {
    $tail = Get-Content $logPath -Tail 200
    Set-Content -Path $logPath -Value $tail -ErrorAction SilentlyContinue
}

$alpaExe = Join-Path $sunbirdDir "sunbird-alpa.exe"
$alpaDll = Join-Path $sunbirdDir "phoenix-alpa.dll"
$tagFile = Join-Path $sunbirdDir "alpa-release.txt"
$pendingDir = Join-Path $sunbirdDir "pending"
$pluginName = "sunbird-discord-mcp.js"

function Find-DiscordPhoenixRoot {
    if ($DiscordRoot -and (Test-Path $DiscordRoot)) { return $DiscordRoot }
    foreach ($ch in @("Discord", "DiscordCanary", "DiscordPTB", "DiscordDevelopment")) {
        $dir = Join-Path $env:LOCALAPPDATA $ch
        if (-not (Test-Path $dir)) { continue }
        $hasPhoenix = Get-ChildItem -Path $dir -Directory -Filter "phoenix-*" -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($hasPhoenix) { return $dir }
    }
    $official = Join-Path $env:LOCALAPPDATA "DiscordPhoenix"
    if (Test-Path (Join-Path $official "app")) { return $official }
    return (Join-Path $env:LOCALAPPDATA "Discord")
}

function Install-PluginFile([string]$srcFile, [string]$discordDir) {
    if (-not (Test-Path $srcFile)) { return }
    $targets = @()
    if ($discordDir -like "*\DiscordPhoenix") {
        $targets += Join-Path $discordDir "sunbird\plugins"
    } else {
        $targets += Join-Path $discordDir "phoenix\sunbird\plugins"
    }
    $extra = Join-Path $env:LOCALAPPDATA "DiscordPhoenix\sunbird"
    if ((Test-Path $extra) -and ($targets -notcontains (Join-Path $extra "plugins"))) {
        $targets += Join-Path $extra "plugins"
    }
    foreach ($pDir in $targets) {
        New-Item -ItemType Directory -Force $pDir | Out-Null
        Copy-Item $srcFile (Join-Path $pDir $pluginName) -Force -ErrorAction SilentlyContinue
        $legacy = Join-Path $pDir "sunbird-a1pa-bridge.js"
        if (Test-Path $legacy) { Remove-Item $legacy -Force -ErrorAction SilentlyContinue }
    }
}

$targetDiscord = Find-DiscordPhoenixRoot

# Check whether Discord Phoenix is already running (if so, DLL is mapped and cannot be replaced cleanly)
$phoenixRunning = Get-Process -Name "Discord","DiscordDevelopment","DiscordCanary","DiscordPTB" -ErrorAction SilentlyContinue | Where-Object {
    $_.Path -like "*\phoenix-*" -or $_.Path -like "*\DiscordPhoenix\*"
}

if (-not $phoenixRunning) {
    # 1. Apply locally staged pending update (from hourly auto-sync)
    if (Test-Path (Join-Path $pendingDir "phoenix-alpa.dll")) {
        Write-Log "Applying staged pending update from $pendingDir..."
        try {
            if (Test-Path (Join-Path $pendingDir "sunbird-alpa.exe")) {
                Copy-Item (Join-Path $pendingDir "sunbird-alpa.exe") $alpaExe -Force
            }
            Copy-Item (Join-Path $pendingDir "phoenix-alpa.dll") $alpaDll -Force
            if (Test-Path (Join-Path $pendingDir $pluginName)) {
                Install-PluginFile (Join-Path $pendingDir $pluginName) $targetDiscord
            }
            if (Test-Path (Join-Path $pendingDir "alpa-release.txt")) {
                Copy-Item (Join-Path $pendingDir "alpa-release.txt") $tagFile -Force
            }
            Remove-Item $pendingDir -Recurse -Force -ErrorAction SilentlyContinue
            Write-Log "Applied staged pending update."
        } catch {
            Write-Log "Pending update failed: $_"
        }
    }

    # 2. Fast GitHub Release check (2.5s timeout, fail-open if offline/rate-limited)
    if (-not $SkipUpdateCheck) {
        try {
            $localTag = if (Test-Path $tagFile) { (Get-Content $tagFile -Raw).Trim() } else { "" }
            $rel = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest" -Headers @{ "User-Agent" = "sunbird-alpa-launcher" } -TimeoutSec 3
            $remoteTag = [string]$rel.tag_name
            if ($remoteTag -and $remoteTag -ne $localTag) {
                Write-Log "New release found: $remoteTag (local: $localTag). Downloading..."
                $tmpDir = Join-Path $env:TEMP ("sunbird-update-" + $PID)
                New-Item -ItemType Directory -Force $tmpDir | Out-Null
                $base = "https://github.com/$Repo/releases/download/$remoteTag"

                $newExe = Join-Path $tmpDir "sunbird-alpa-windows-x86_64.exe"
                $newDll = Join-Path $tmpDir "phoenix-alpa-windows-x86_64.dll"
                $newPlugin = Join-Path $tmpDir $pluginName
                $sumsFile = Join-Path $tmpDir "SHA256SUMS.txt"

                Invoke-WebRequest -Uri "$base/SHA256SUMS.txt" -OutFile $sumsFile -UseBasicParsing -TimeoutSec 10
                Invoke-WebRequest -Uri "$base/sunbird-alpa-windows-x86_64.exe" -OutFile $newExe -UseBasicParsing -TimeoutSec 30
                Invoke-WebRequest -Uri "$base/phoenix-alpa-windows-x86_64.dll" -OutFile $newDll -UseBasicParsing -TimeoutSec 60
                Invoke-WebRequest -Uri "$base/$pluginName" -OutFile $newPlugin -UseBasicParsing -TimeoutSec 15

                # Verify SHA-256 checksums before replacing binaries
                $expected = @{}
                foreach ($line in (Get-Content $sumsFile)) {
                    if ($line -match '^([a-fA-F0-9]{64})\s+(.+)$') {
                        $expected[$Matches[2].Trim()] = $Matches[1].ToLower()
                    }
                }
                $ok = $true
                foreach ($pair in @(
                    @("sunbird-alpa-windows-x86_64.exe", $newExe),
                    @("phoenix-alpa-windows-x86_64.dll", $newDll),
                    @($pluginName, $newPlugin)
                )) {
                    $want = $expected[$pair[0]]
                    $got = (Get-FileHash -Path $pair[1] -Algorithm SHA256).Hash.ToLower()
                    if (-not $want -or $got -ne $want) {
                        Write-Log "SHA256 mismatch for $($pair[0]): got=$got expected=$want"
                        $ok = $false
                        break
                    }
                }

                if ($ok) {
                    Copy-Item $newExe $alpaExe -Force
                    Copy-Item $newDll $alpaDll -Force
                    Install-PluginFile $newPlugin $targetDiscord
                    Set-Content -Path $tagFile -Value $remoteTag -NoNewline
                    Write-Log "Updated cleanly to $remoteTag."
                }
                Remove-Item $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
            }
        } catch {
            Write-Log "Release check skipped: $($_.Exception.Message)"
        }
    }
}

# 3. Ensure local discord-phoenix-mcp Hub is running silently (if installed)
$mcpScript = Join-Path $env:USERPROFILE ".discord-phoenix-mcp\discord-phoenix-mcp.mjs"
if (Test-Path $mcpScript) {
    $hubAlive = try { (Invoke-RestMethod -Uri "http://127.0.0.1:47622/health" -TimeoutSec 1).ok } catch { $false }
    if (-not $hubAlive) {
        $nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
        if ($nodeCmd) {
            Start-Process -FilePath $nodeCmd.Source -ArgumentList "`"$mcpScript`" --hub" -WindowStyle Hidden
            Write-Log "Started discord-phoenix-mcp hub."
        }
    }
}

# 4. Launch Discord Phoenix through Sunbird (always resolves the latest phoenix-2.0.xxxxx build)
if ((Test-Path $alpaExe) -and (Test-Path $alpaDll)) {
    Write-Log "Launching $alpaExe --discord `"$targetDiscord`" `"$alpaDll`""
    Start-Process -FilePath $alpaExe -ArgumentList "--discord `"$targetDiscord`" `"$alpaDll`"" -WorkingDirectory $sunbirdDir
} else {
    Write-Log "Missing sunbird-alpa.exe or phoenix-alpa.dll in $sunbirdDir"
}
