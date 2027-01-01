param(
    [string]$Target = (Join-Path $env:USERPROFILE '.config\opencode\plugins\opencode-free-limit')
)

# OpenCode Free Unlimited - installer helper for Windows PowerShell 5+ / pwsh 7+.
#
# Copies the plugin files from this repository into the global OpenCode plugins folder:
#   %USERPROFILE%\.config\opencode\plugins\opencode-free-limit
#
# Existing settings.json, auto-reset.json and reset-limit.log are never overwritten.
# Usage:
#   .\scripts\install.ps1
#   .\scripts\install.ps1 -Target "D:\custom\plugins\opencode-free-limit"

$ErrorActionPreference = 'Stop'

$src = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if ((Test-Path $Target) -and ((Resolve-Path $Target).Path -ieq $src)) {
    Write-Host "Plugin is already in place: $src" -ForegroundColor Green
    Write-Host 'No copy needed. Open OpenCode Desktop -> Settings -> OpenCode Free.'
    exit 0
}

$files = @(
    'index.ts',
    'init.ts',
    'cooldown.ts',
    'usage.ts',
    'i18n.ts',
    'tui.tsx',
    'plugin.toml',
    'package.json',
    'settings.example.json',
    'README.md',
    'README.ru.md',
    'README.de.md',
    'README.es.md',
    'README.zh.md',
    'CHANGELOG.md',
    'LICENSE'
)
$dirs = @('scripts', 'assets', 'locales')

New-Item -ItemType Directory -Force -Path $Target | Out-Null
foreach ($f in $files) {
    $from = Join-Path $src $f
    if (Test-Path $from) { Copy-Item $from (Join-Path $Target $f) -Force }
}
foreach ($d in $dirs) {
    $fromDir = Join-Path $src $d
    if (-not (Test-Path $fromDir)) { continue }
    $toDir = Join-Path $Target $d
    New-Item -ItemType Directory -Force -Path $toDir | Out-Null
    Get-ChildItem $fromDir -File | ForEach-Object {
        Copy-Item $_.FullName (Join-Path $toDir $_.Name) -Force
    }
}

Write-Host "Installed to: $Target" -ForegroundColor Green
Write-Host 'Code files updated; settings.json, auto-reset.json, state.json and reset-limit.log were left untouched.'
Write-Host 'Next: restart OpenCode Desktop if needed, confirm the trust prompt, sign in to 2+ OpenCode accounts.'
Write-Host 'Later you can disable the plugin completely with .\scripts\toggle.ps1 -Off (enable back with -On).'
