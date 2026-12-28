<#
.SYNOPSIS
Installation cle en main : compile notre fork Sunbird (`phoenix-alpa.dll` + `sunbird-alpa.exe`),
installe et enregistre `discord-phoenix-mcp` dans tous les clients IA detectes,
met a jour les raccourcis Sunbird vers Discord Phoenix officiel (Nitro), et relance Discord.
#>
[CmdletBinding()]
param(
    [switch]$Release,
    [switch]$SkipMcp,
    [switch]$NoLaunch,
    [string]$DiscordRoot = "$env:LOCALAPPDATA\Discord"
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$TargetDir = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { "D:\cargo-targets\sunbird" }
$ProfileName = if ($Release) { "release" } else { "dev-fast" }

# Prefer Rust 1.100+ toolchain if installed alongside an older default stable
$toolchains = (& rustup toolchain list 2>$null) -join "`n"
$ToolchainArg = if ($toolchains -match "1\.100\.0-x86_64-pc-windows-msvc") {
    "+1.100.0-x86_64-pc-windows-msvc"
} else {
    $null
}

$llvmBin = "$env:USERPROFILE\scoop\apps\llvm\current\bin"
if (Test-Path $llvmBin) { $env:PATH = "$llvmBin;$env:PATH" }
$env:CARGO_TARGET_DIR = $TargetDir

# Fix git symlink checked out as text file on Windows in cargo's sunhook checkout
Get-ChildItem "$env:USERPROFILE\.cargo\git\checkouts\sunhook-*\*\rust\sunhook-sys\shadowhook" -ErrorAction SilentlyContinue | ForEach-Object {
    if (-not $_.PSIsContainer) {
        $target = Join-Path (Split-Path (Split-Path $_.DirectoryName -Parent) -Parent) "shadowhook"
        if (Test-Path $target) {
            Remove-Item $_.FullName -Force
            New-Item -ItemType Junction -Path $_.FullName -Target $target | Out-Null
        }
    }
}

Push-Location $RepoRoot
try {
    $cargoArgs = @()
    if ($ToolchainArg) { $cargoArgs += $ToolchainArg }
    $cargoArgs += @("build", "-p", "phoenix-loader", "-p", "phoenix-inject")
    if ($Release) { $cargoArgs += "--release" } else { $cargoArgs += @("--profile", "dev-fast") }

    Write-Host "Building phoenix-loader and phoenix-inject ($ProfileName)..." -ForegroundColor Cyan
    if (Test-Path "D:\AlpaaChat\tools\cargo.ps1") {
        & powershell -NoProfile -File "D:\AlpaaChat\tools\cargo.ps1" @cargoArgs
    } else {
        & cargo @cargoArgs
    }
    if ($LASTEXITCODE -ne 0) { throw "Cargo build failed with $LASTEXITCODE" }

    $sunbirdDir = Join-Path $env:LOCALAPPDATA "Sunbird"
    New-Item -ItemType Directory -Force $sunbirdDir | Out-Null
    $alpaExe = Join-Path $sunbirdDir "sunbird-alpa.exe"
    $alpaDll = Join-Path $sunbirdDir "phoenix-alpa.dll"

    # Stop running Phoenix instances before swapping the mapped DLL
    Get-Process -Name "Discord","DiscordDevelopment" -ErrorAction SilentlyContinue | Where-Object {
        $_.Path -like "*\Discord\phoenix-*" -or $_.Path -like "*\DiscordPhoenix\*"
    } | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 1

    Copy-Item (Join-Path $TargetDir "$ProfileName\phoenix-inject.exe") $alpaExe -Force
    Copy-Item (Join-Path $TargetDir "$ProfileName\phoenix.dll") $alpaDll -Force
    Write-Host "Deployed $alpaExe and $alpaDll" -ForegroundColor Green

    # Ensure channel Sunbird home exists before plugin/MCP install
    New-Item -ItemType Directory -Force (Join-Path $DiscordRoot "phoenix\sunbird\plugins") | Out-Null

    # Install bundled custom plugins
    & (Join-Path $PSScriptRoot "install-plugins.ps1")

    # Configure discord-phoenix-mcp across all detected AI clients (Claude, Codex, Antigravity, Cursor, VS Code...)
    if (-not $SkipMcp) {
        if (Get-Command npx -ErrorAction SilentlyContinue) {
            Write-Host "Configuring discord-phoenix-mcp across detected AI clients..." -ForegroundColor Cyan
            & npx -y github:AlpaGit/discord-phoenix-mcp --install
        } else {
            Write-Warning "npx not found (Node.js 18+ required to auto-configure discord-phoenix-mcp)."
        }
    }

    # Install transparent auto-updating launcher and update Desktop/Start Menu shortcuts
    $launcherPs1 = Join-Path $sunbirdDir "launch-sunbird-alpa.ps1"
    $launcherVbs = Join-Path $sunbirdDir "launch-sunbird-alpa.vbs"
    Copy-Item (Join-Path $PSScriptRoot "launch-sunbird-alpa.ps1") $launcherPs1 -Force
    $psCmd = "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"`"$launcherPs1`"`" -Repo `"`"AlpaGit/sunbird`"`" -DiscordRoot `"`"$DiscordRoot`"`""
    Set-Content -Path $launcherVbs -Value "CreateObject(`"WScript.Shell`").Run `"$psCmd`", 0, False" -Encoding Ascii

    $ws = New-Object -ComObject WScript.Shell
    $wscriptExe = Join-Path $env:SystemRoot "System32\wscript.exe"
    $vbsArgs = "//B //Nologo `"$launcherVbs`""
    foreach ($lnkPath in @(
        (Join-Path $env:USERPROFILE "Desktop\Sunbird.lnk"),
        (Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\Sunbird.lnk")
    )) {
        $sc = $ws.CreateShortcut($lnkPath)
        $sc.TargetPath = $wscriptExe
        $sc.Arguments = $vbsArgs
        $sc.WorkingDirectory = $sunbirdDir
        if (Test-Path (Join-Path $sunbirdDir "sunbird.exe")) {
            $sc.IconLocation = (Join-Path $sunbirdDir "sunbird.exe") + ",0"
        }
        $sc.Save()
    }

    if (-not $NoLaunch) {
        Write-Host "Launching Sunbird -> $DiscordRoot..." -ForegroundColor Cyan
        Start-Process explorer.exe -ArgumentList ('"' + (Join-Path $env:USERPROFILE "Desktop\Sunbird.lnk") + '"')
    }
} finally {
    Pop-Location
}
