<#
.SYNOPSIS
Installeur cle en main Windows pour AlpaGit/sunbird + discord-phoenix-mcp (32 tools).
Zero Rust, zero compilation. Installe aussi le launcher auto-update silencieux.

.EXAMPLE
irm https://github.com/AlpaGit/sunbird/releases/latest/download/install-sunbird-mcp.ps1 | iex
#>
[CmdletBinding()]
param(
    [string]$Repo = "AlpaGit/sunbird",
    [string]$DiscordRoot = "",
    [switch]$SkipMcp,
    [switch]$NoLaunch
)

$ErrorActionPreference = "Stop"

Write-Host ""
Write-Host "=== Sunbird (Alpa edition) + Discord Phoenix MCP ===" -ForegroundColor Cyan
Write-Host ""

$sunbirdDir = Join-Path $env:LOCALAPPDATA "Sunbird"
New-Item -ItemType Directory -Force $sunbirdDir | Out-Null

$alpaExe = Join-Path $sunbirdDir "sunbird-alpa.exe"
$alpaDll = Join-Path $sunbirdDir "phoenix-alpa.dll"
$launcherPs1 = Join-Path $sunbirdDir "launch-sunbird-alpa.ps1"
$launcherVbs = Join-Path $sunbirdDir "launch-sunbird-alpa.vbs"
$tagFile = Join-Path $sunbirdDir "alpa-release.txt"
$pluginName = "sunbird-discord-mcp.js"

# Detect whether we are running from an extracted release zip (local files beside script) or via irm | iex
$localDir = if ($PSScriptRoot) { $PSScriptRoot } else { "" }
$hasLocalBundle = $localDir -and
    (Test-Path (Join-Path $localDir "sunbird-alpa-windows-x86_64.exe")) -and
    (Test-Path (Join-Path $localDir "phoenix-alpa-windows-x86_64.dll"))

# Stop any running Phoenix processes before swapping DLL
$running = Get-Process -Name "Discord","DiscordDevelopment","DiscordCanary","DiscordPTB" -ErrorAction SilentlyContinue | Where-Object {
    $_.Path -like "*\phoenix-*" -or $_.Path -like "*\DiscordPhoenix\*"
}
if ($running) {
    Write-Host "Closing running Discord Phoenix before updating DLL..." -ForegroundColor Yellow
    $running | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
}

$tmpPlugin = Join-Path $env:TEMP $pluginName
$installedTag = ""

if ($hasLocalBundle) {
    Write-Host "Installing from local release bundle..." -ForegroundColor Green
    Copy-Item (Join-Path $localDir "sunbird-alpa-windows-x86_64.exe") $alpaExe -Force
    Copy-Item (Join-Path $localDir "phoenix-alpa-windows-x86_64.dll") $alpaDll -Force
    if (Test-Path (Join-Path $localDir $pluginName)) {
        Copy-Item (Join-Path $localDir $pluginName) $tmpPlugin -Force
    }
    if (Test-Path (Join-Path $localDir "launch-sunbird-alpa.ps1")) {
        Copy-Item (Join-Path $localDir "launch-sunbird-alpa.ps1") $launcherPs1 -Force
    }
    try {
        $rel = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest" -Headers @{ "User-Agent" = "sunbird-alpa-installer" } -TimeoutSec 3
        $installedTag = [string]$rel.tag_name
    } catch { }
} else {
    $base = "https://github.com/$Repo/releases/latest/download"
    Write-Host "Downloading latest release from https://github.com/$Repo ..." -ForegroundColor Cyan
    try {
        $rel = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest" -Headers @{ "User-Agent" = "sunbird-alpa-installer" } -TimeoutSec 5
        $installedTag = [string]$rel.tag_name
    } catch { }
    Invoke-WebRequest -Uri "$base/sunbird-alpa-windows-x86_64.exe" -OutFile $alpaExe -UseBasicParsing
    Invoke-WebRequest -Uri "$base/phoenix-alpa-windows-x86_64.dll" -OutFile $alpaDll -UseBasicParsing
    Invoke-WebRequest -Uri "$base/$pluginName" -OutFile $tmpPlugin -UseBasicParsing
    try {
        Invoke-WebRequest -Uri "$base/launch-sunbird-alpa.ps1" -OutFile $launcherPs1 -UseBasicParsing
    } catch { }
}

if ($installedTag) {
    Set-Content -Path $tagFile -Value $installedTag -NoNewline
}

Write-Host "Installed launcher -> $alpaExe" -ForegroundColor Green
Write-Host "Installed loader   -> $alpaDll" -ForegroundColor Green

# Auto-detect Discord Phoenix installation (prefers official Nitro %LOCALAPPDATA%\Discord with phoenix-*)
function Find-DiscordPhoenixRoot {
    if ($DiscordRoot -and (Test-Path $DiscordRoot)) { return $DiscordRoot }
    $channels = @("Discord", "DiscordCanary", "DiscordPTB", "DiscordDevelopment")
    foreach ($ch in $channels) {
        $dir = Join-Path $env:LOCALAPPDATA $ch
        if (-not (Test-Path $dir)) { continue }
        $hasPhoenix = Get-ChildItem -Path $dir -Directory -Filter "phoenix-*" -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($hasPhoenix) { return $dir }
    }
    $official = Join-Path $env:LOCALAPPDATA "DiscordPhoenix"
    if (Test-Path (Join-Path $official "app")) { return $official }
    return (Join-Path $env:LOCALAPPDATA "Discord")
}

$detectedDiscord = Find-DiscordPhoenixRoot
Write-Host "Target Discord     -> $detectedDiscord" -ForegroundColor Green

# Ensure plugin directories exist and install sunbird-discord-mcp.js
$pluginTargets = @()
if ($detectedDiscord -like "*\DiscordPhoenix") {
    $pluginTargets += Join-Path $detectedDiscord "sunbird\plugins"
} else {
    $pluginTargets += Join-Path $detectedDiscord "phoenix\sunbird\plugins"
}
$extraHome = Join-Path $env:LOCALAPPDATA "DiscordPhoenix\sunbird"
if ((Test-Path $extraHome) -and ($pluginTargets -notcontains (Join-Path $extraHome "plugins"))) {
    $pluginTargets += Join-Path $extraHome "plugins"
}

foreach ($pDir in $pluginTargets) {
    New-Item -ItemType Directory -Force $pDir | Out-Null
    if (Test-Path $tmpPlugin) {
        Copy-Item $tmpPlugin (Join-Path $pDir $pluginName) -Force
        Write-Host "Installed plugin   -> $(Join-Path $pDir $pluginName)" -ForegroundColor Green
    }
    $legacy = Join-Path $pDir "sunbird-a1pa-bridge.js"
    if (Test-Path $legacy) { Remove-Item $legacy -Force }
}
Remove-Item $tmpPlugin -Force -ErrorAction SilentlyContinue

# Auto-configure discord-phoenix-mcp across all detected AI clients (Claude, Codex, Antigravity, Cursor, VS Code...)
if (-not $SkipMcp) {
    if (Get-Command npx -ErrorAction SilentlyContinue) {
        Write-Host ""
        Write-Host "Configuring discord-phoenix-mcp across detected AI clients..." -ForegroundColor Cyan
        & npx -y github:AlpaGit/discord-phoenix-mcp --install
    } else {
        Write-Host ""
        Write-Warning "Node.js 18+ (npx) not found — skipped automatic MCP client registration."
        Write-Host "Install Node.js from https://nodejs.org then run: npx -y github:AlpaGit/discord-phoenix-mcp --install" -ForegroundColor Yellow
    }
}

# Create silent VBS wrapper (runs launch-sunbird-alpa.ps1 with zero console flash) and Desktop/Start Menu shortcuts
$ws = New-Object -ComObject WScript.Shell
$iconSrc = if (Test-Path (Join-Path $sunbirdDir "sunbird.exe")) {
    (Join-Path $sunbirdDir "sunbird.exe") + ",0"
} else {
    $alpaExe + ",0"
}

if (Test-Path $launcherPs1) {
    $psCmd = "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"`"$launcherPs1`"`" -Repo `"`"$Repo`"`" -DiscordRoot `"`"$detectedDiscord`"`""
    Set-Content -Path $launcherVbs -Value "CreateObject(`"WScript.Shell`").Run `"$psCmd`", 0, False" -Encoding Ascii
    $shortcutTarget = (Join-Path $env:SystemRoot "System32\wscript.exe")
    $shortcutArgs = "//B //Nologo `"$launcherVbs`""
} else {
    $shortcutTarget = $alpaExe
    $shortcutArgs = '--discord "' + $detectedDiscord + '" "' + $alpaDll + '"'
}

foreach ($lnkPath in @(
    (Join-Path $env:USERPROFILE "Desktop\Sunbird.lnk"),
    (Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\Sunbird.lnk")
)) {
    $sc = $ws.CreateShortcut($lnkPath)
    $sc.TargetPath = $shortcutTarget
    $sc.Arguments = $shortcutArgs
    $sc.WorkingDirectory = $sunbirdDir
    $sc.IconLocation = $iconSrc
    $sc.Save()
}
Write-Host "Updated Desktop & Start Menu shortcuts (Sunbird.lnk -> auto-updating launcher)." -ForegroundColor Green

if (-not $NoLaunch) {
    Write-Host ""
    Write-Host "Launching Discord Phoenix via Sunbird..." -ForegroundColor Cyan
    Start-Process explorer.exe -ArgumentList ('"' + (Join-Path $env:USERPROFILE "Desktop\Sunbird.lnk") + '"')
}

Write-Host ""
Write-Host "All done! Launch Discord using the 'Sunbird' shortcut (auto-updates transparently), and reload your AI clients to use the 32 Discord MCP tools." -ForegroundColor Green
