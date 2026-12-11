<#
.SYNOPSIS
Installe les plugins custom de `alpa/plugins/` dans Discord Phoenix (Nitro officiel + DiscordPhoenix).
#>
[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
$srcDir = Join-Path $PSScriptRoot "plugins"
$targets = @(
    (Join-Path $env:LOCALAPPDATA "Discord\phoenix\sunbird\plugins"),
    (Join-Path $env:LOCALAPPDATA "DiscordCanary\phoenix\sunbird\plugins"),
    (Join-Path $env:LOCALAPPDATA "DiscordPTB\phoenix\sunbird\plugins"),
    (Join-Path $env:LOCALAPPDATA "DiscordPhoenix\sunbird\plugins")
)

$files = Get-ChildItem -Path $srcDir -File | Where-Object { $_.Extension -in ".js", ".wasm" }
foreach ($dstDir in $targets) {
    $sunbirdHome = Split-Path -Parent $dstDir
    if (-not (Test-Path $sunbirdHome)) { continue }
    New-Item -ItemType Directory -Force $dstDir | Out-Null
    foreach ($f in $files) {
        Copy-Item -Path $f.FullName -Destination (Join-Path $dstDir $f.Name) -Force
        Write-Host "Installed $($f.Name) -> $dstDir" -ForegroundColor Green
    }
    # Clean up legacy bridge filename to avoid duplicate polling
    $legacy = Join-Path $dstDir "sunbird-a1pa-bridge.js"
    if (Test-Path $legacy) { Remove-Item $legacy -Force }
}
