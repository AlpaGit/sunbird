<#
.SYNOPSIS
Compile les binaires Windows `--release` de AlpaGit/sunbird, genere le bundle .zip + SHA256SUMS,
et publie une GitHub Release prete a l'emploi avec install-sunbird-mcp.ps1 + sunbird-discord-mcp.js.

.EXAMPLE
.\alpa\publish-release.ps1
.\alpa\publish-release.ps1 -Tag "alpa-v2026.12.11" -SkipBuild
#>
[CmdletBinding()]
param(
    [string]$Tag = "",
    [switch]$SkipBuild,
    [switch]$Draft
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$TargetDir = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { "D:\cargo-targets\sunbird" }

Push-Location $RepoRoot
try {
    $shortSha = (git rev-parse --short HEAD).Trim()
    $upstreamSha = (git rev-parse --short main).Trim()
    if (-not $Tag) {
        $Tag = "alpa-" + (Get-Date -Format "yyyy.MM.dd-HHmm") + "-" + $shortSha
    }

    if (-not $SkipBuild) {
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

        $cargoArgs = @()
        if ($ToolchainArg) { $cargoArgs += $ToolchainArg }
        $cargoArgs += @("build", "--release", "-p", "phoenix-loader", "-p", "phoenix-inject")

        Write-Host "Building release binaries..." -ForegroundColor Cyan
        if (Test-Path "D:\AlpaaChat\tools\cargo.ps1") {
            & powershell -NoProfile -File "D:\AlpaaChat\tools\cargo.ps1" @cargoArgs
        } else {
            & cargo @cargoArgs
        }
        if ($LASTEXITCODE -ne 0) { throw "Cargo release build failed with $LASTEXITCODE" }
    }

    $relOut = Join-Path $TargetDir "release"
    $stage = Join-Path $TargetDir "alpa-release-stage\$Tag"
    if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
    $bundleDir = Join-Path $stage "bundle"
    New-Item -ItemType Directory -Force $bundleDir | Out-Null

    $exeAsset = Join-Path $stage "sunbird-alpa-windows-x86_64.exe"
    $dllAsset = Join-Path $stage "phoenix-alpa-windows-x86_64.dll"
    $pluginAsset = Join-Path $stage "sunbird-discord-mcp.js"
    $installerAsset = Join-Path $stage "install-sunbird-mcp.ps1"
    $launcherAsset = Join-Path $stage "launch-sunbird-alpa.ps1"
    $zipAsset = Join-Path $stage "sunbird-alpa-windows-x86_64.zip"
    $sumsAsset = Join-Path $stage "SHA256SUMS.txt"

    Copy-Item (Join-Path $relOut "phoenix-inject.exe") $exeAsset -Force
    Copy-Item (Join-Path $relOut "phoenix.dll") $dllAsset -Force
    Copy-Item (Join-Path $RepoRoot "alpa\plugins\sunbird-discord-mcp.js") $pluginAsset -Force
    Copy-Item (Join-Path $RepoRoot "alpa\install-sunbird-mcp.ps1") $installerAsset -Force
    Copy-Item (Join-Path $RepoRoot "alpa\launch-sunbird-alpa.ps1") $launcherAsset -Force

    # Build self-contained ZIP with double-click install.bat
    Copy-Item $exeAsset $bundleDir -Force
    Copy-Item $dllAsset $bundleDir -Force
    Copy-Item $pluginAsset $bundleDir -Force
    Copy-Item $installerAsset $bundleDir -Force
    Copy-Item $launcherAsset $bundleDir -Force
    $batContent = "@echo off`r`npowershell -NoProfile -ExecutionPolicy Bypass -File `"%~dp0install-sunbird-mcp.ps1`"`r`npause`r`n"
    Set-Content -Path (Join-Path $bundleDir "install.bat") -Value $batContent -Encoding Ascii -NoNewline

    Compress-Archive -Path (Join-Path $bundleDir "*") -DestinationPath $zipAsset -Force

    # Generate SHA256SUMS.txt
    $assetFiles = @($exeAsset, $dllAsset, $pluginAsset, $installerAsset, $launcherAsset, $zipAsset)
    $sums = foreach ($f in $assetFiles) {
        $h = (Get-FileHash -Path $f -Algorithm SHA256).Hash.ToLower()
        "$h  $(Split-Path -Leaf $f)"
    }
    Set-Content -Path $sumsAsset -Value ($sums -join "`n") -Encoding Ascii

    $sunbirdVer = ((Get-Content (Join-Path $RepoRoot "Cargo.toml") | Select-String '^version\s*=\s*"([^"]+)"' | Select-Object -First 1).Matches[0].Groups[1].Value)
    $notes = @"
## Sunbird $sunbirdVer (Alpa Edition) + Discord Phoenix MCP (32 tools)

Prebuilt Windows x86_64 release of [`AlpaGit/sunbird`](https://github.com/AlpaGit/sunbird) (Sunbird ``$sunbirdVer``, synced with upstream ``$upstreamSha``, supporting the latest official Nitro Discord Phoenix builds) bundled with [`discord-phoenix-mcp`](https://github.com/AlpaGit/discord-phoenix-mcp) (32 MCP tools for Claude Code, Claude Desktop, Codex, Antigravity, Gemini CLI, Cursor, VS Code & ``a1pa``).

### Install in 1 command (PowerShell)

``````powershell
irm https://github.com/AlpaGit/sunbird/releases/latest/download/install-sunbird-mcp.ps1 | iex
``````

### Or download the ZIP

1. Download **``sunbird-alpa-windows-x86_64.zip``** below.
2. Extract it and double-click **``install.bat``**.

*(No Rust, no Git, no compilation required. Install [Node.js 18+](https://nodejs.org/) if you want the installer to auto-register the 32 Discord MCP tools in your AI clients.)*
"@
    $notesFile = Join-Path $stage "RELEASE_NOTES.md"
    Set-Content -Path $notesFile -Value $notes -Encoding utf8

    $ghArgs = @(
        "release", "create", $Tag,
        "--repo", "AlpaGit/sunbird",
        "--target", "alpa",
        "--title", "Sunbird + Discord MCP ($Tag)",
        "--notes-file", $notesFile,
        "--latest"
    )
    if ($Draft) { $ghArgs += "--draft" }
    $ghArgs += @($exeAsset, $dllAsset, $pluginAsset, $installerAsset, $launcherAsset, $zipAsset, $sumsAsset)

    Write-Host "Publishing GitHub Release $Tag..." -ForegroundColor Cyan
    & gh @ghArgs
    if ($LASTEXITCODE -ne 0) { throw "gh release create failed with $LASTEXITCODE" }
} finally {
    Pop-Location
}
