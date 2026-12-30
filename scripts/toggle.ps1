param(
    [switch]$On,
    [switch]$Off,
    [string]$Config
)

# OpenCode Free Unlimited - full enable/disable helper (Windows PowerShell 5+ / pwsh 7+).
#
#   .\scripts\toggle.ps1 -Off   disable the plugin completely (UI + server):
#                               adds "-opencode-free-limit" to plugins in the global opencode.json
#   .\scripts\toggle.ps1 -On    enable it back (removes that entry)
#   .\scripts\toggle.ps1        show the current state
#
# The switch in Settings -> Plugins only turns off the plugin's desktop UI. This script edits the
# "plugins" array in the global opencode.json so the server half (commands, reset, auto-reset) is
# unloaded too. Only the plugins array is touched - formatting, key order and JSONC comments are
# preserved. A backup opencode.json.bak-toggle-* is written before every change.

$ErrorActionPreference = 'Stop'

if ($On -and $Off) { Write-Host 'Use either -On or -Off, not both.' -ForegroundColor Red; exit 1 }

$entry = '-opencode-free-limit'
$entryLit = '"' + $entry + '"'
$config = if ($Config) { $Config } else { Join-Path $env:USERPROFILE '.config\opencode\opencode.json' }
if (-not (Test-Path $config)) {
    Write-Host "Not found: $config" -ForegroundColor Red
    exit 1
}

function Skip-Trivia([string]$text, [int]$i) {
    while ($i -lt $text.Length) {
        $c = $text[$i]
        if ($c -eq ' ' -or $c -eq "`t" -or $c -eq "`n" -or $c -eq "`r") { $i++; continue }
        $n = if ($i + 1 -lt $text.Length) { $text[$i + 1] } else { [char]0 }
        if ($c -eq '/' -and $n -eq '/') {
            $nl = $text.IndexOf("`n", $i)
            if ($nl -lt 0) { return $text.Length }
            $i = $nl + 1
            continue
        }
        if ($c -eq '/' -and $n -eq '*') {
            $end = $text.IndexOf('*/', $i + 2)
            if ($end -lt 0) { return $text.Length }
            $i = $end + 2
            continue
        }
        break
    }
    return $i
}

function Skip-String([string]$text, [int]$i) {
    # $i points at the opening quote; returns the index after the closing quote
    $i++
    while ($i -lt $text.Length) {
        if ($text[$i] -eq '\') { $i += 2; continue }
        if ($text[$i] -eq '"') { return $i + 1 }
        $i++
    }
    return $text.Length
}

function Strip-JsonComments([string]$text) {
    # strips // and /* */ comments outside strings (for validation on Windows PowerShell 5.1)
    $sb = New-Object System.Text.StringBuilder
    $i = 0
    $inStr = $false
    while ($i -lt $text.Length) {
        $c = $text[$i]
        $n = if ($i + 1 -lt $text.Length) { $text[$i + 1] } else { [char]0 }
        if ($inStr) {
            [void]$sb.Append($c)
            if ($c -eq '\' -and $i + 1 -lt $text.Length) { [void]$sb.Append($n); $i += 2; continue }
            if ($c -eq '"') { $inStr = $false }
            $i++
            continue
        }
        if ($c -eq '"') { $inStr = $true; [void]$sb.Append($c); $i++; continue }
        if ($c -eq '/' -and $n -eq '/') {
            $nl = $text.IndexOf("`n", $i)
            if ($nl -lt 0) { break }
            $i = $nl
            continue
        }
        if ($c -eq '/' -and $n -eq '*') {
            $end = $text.IndexOf('*/', $i + 2)
            if ($end -lt 0) { break }
            $i = $end + 2
            continue
        }
        [void]$sb.Append($c)
        $i++
    }
    return $sb.ToString()
}

function Find-Close([string]$text, [int]$open) {
    $d = 0
    $i = $open
    while ($i -lt $text.Length) {
        $c = $text[$i]
        if ($c -eq '"') { $i = Skip-String $text $i; continue }
        $n = if ($i + 1 -lt $text.Length) { $text[$i + 1] } else { [char]0 }
        if ($c -eq '/' -and $n -eq '/') {
            $nl = $text.IndexOf("`n", $i)
            $i = if ($nl -lt 0) { $text.Length } else { $nl + 1 }
            continue
        }
        if ($c -eq '/' -and $n -eq '*') {
            $end = $text.IndexOf('*/', $i + 2)
            $i = if ($end -lt 0) { $text.Length } else { $end + 2 }
            continue
        }
        if ($c -eq '[' -or $c -eq '{') { $d++ }
        elseif ($c -eq ']' -or $c -eq '}') {
            $d--
            if ($d -eq 0) { return $i }
        }
        $i++
    }
    return -1
}

function Find-PluginsArray([string]$text) {
    $i = 0
    $depth = 0
    while ($i -lt $text.Length) {
        $c = $text[$i]
        $n = if ($i + 1 -lt $text.Length) { $text[$i + 1] } else { [char]0 }
        if ($c -eq '/' -and $n -eq '/') {
            $nl = $text.IndexOf("`n", $i)
            $i = if ($nl -lt 0) { $text.Length } else { $nl + 1 }
            continue
        }
        if ($c -eq '/' -and $n -eq '*') {
            $end = $text.IndexOf('*/', $i + 2)
            $i = if ($end -lt 0) { $text.Length } else { $end + 2 }
            continue
        }
        if ($c -eq '"') {
            $after = Skip-String $text $i
            $key = $text.Substring($i + 1, $after - $i - 2)
            $k = Skip-Trivia $text $after
            if ($depth -eq 1 -and $key -eq 'plugins' -and $k -lt $text.Length -and $text[$k] -eq ':') {
                $v = Skip-Trivia $text ($k + 1)
                if ($v -lt $text.Length -and $text[$v] -eq '[') {
                    $close = Find-Close $text $v
                    if ($close -gt 0) { return @{ Open = $v; Close = $close } }
                }
            }
            $i = $after
            continue
        }
        if ($c -eq '{' -or $c -eq '[') { $depth++ }
        elseif ($c -eq '}' -or $c -eq ']') { $depth-- }
        $i++
    }
    return $null
}

function Add-PluginsArray([string]$text) {
    # inserts a top-level "plugins": ["-opencode-free-limit"] into the root object
    $i = Skip-Trivia $text 0
    if ($i -ge $text.Length -or $text[$i] -ne '{') { return $null }
    $close = Find-Close $text $i
    if ($close -lt 0) { return $null }
    $before = $text.Substring(0, $close)
    $trimmed = $before.TrimEnd([char[]]@(' ', [char]9, [char]13, [char]10))
    $trailing = $before.Substring($trimmed.Length)
    $entryText = '"plugins": [' + $entryLit + ']'
    if ($trimmed.EndsWith('{')) {
        if ($trailing.Contains("`n")) {
            $m = [regex]::Match($trailing, '\n([ \t]*)$')
            $closeIndent = if ($m.Success) { $m.Groups[1].Value } else { '' }
            $newBefore = $trimmed + "`n" + $closeIndent + '  ' + $entryText + $trailing
        } else {
            $newBefore = $trimmed + $entryText + $trailing
        }
    } else {
        $newBefore = $trimmed + ",`n  " + $entryText + $trailing
    }
    return $newBefore + $text.Substring($close)
}

$raw = [IO.File]::ReadAllText($config)
$arr = Find-PluginsArray $raw
if ($null -eq $arr) {
    if ($raw -match '"plugins"\s*:') {
        Write-Host 'Found a "plugins" key in opencode.json, but it is not an array. Edit it manually (see README).' -ForegroundColor Red
        exit 1
    }
    if (-not $Off) {
        if ($On) { Write-Host 'Plugin is already enabled (no "-opencode-free-limit" entry).' -ForegroundColor Green }
        else { Write-Host 'Plugin is ENABLED (no "-opencode-free-limit" entry).' -ForegroundColor Green }
        exit 0
    }
    $next = Add-PluginsArray $raw
    if ($null -eq $next) {
        Write-Host 'Could not find the root object in opencode.json. Add "plugins": ["-opencode-free-limit"] manually.' -ForegroundColor Red
        exit 1
    }
    try { $null = $next | ConvertFrom-Json } catch {
        try { $null = (Strip-JsonComments $next) | ConvertFrom-Json } catch {
            Write-Host 'Could not edit opencode.json safely. Add "-opencode-free-limit" to plugins manually.' -ForegroundColor Red
            exit 1
        }
    }
    $backup = "$config.bak-toggle-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
    Copy-Item $config $backup -Force
    [IO.File]::WriteAllText($config, $next, (New-Object System.Text.UTF8Encoding($false)))
    Write-Host "Plugin disabled. Backup: $backup" -ForegroundColor Yellow
    Write-Host 'OpenCode picks up the config change automatically in a couple of seconds.'
    exit 0
}

$open = $arr.Open
$close = $arr.Close
$inner = $raw.Substring($open + 1, $close - $open - 1)
$hasEntry = $inner.Contains($entryLit)

if (-not $On -and -not $Off) {
    if ($hasEntry) { Write-Host 'Plugin is DISABLED ("-opencode-free-limit" is in plugins).' -ForegroundColor Yellow }
    else { Write-Host 'Plugin is ENABLED (no "-opencode-free-limit" entry).' -ForegroundColor Green }
    exit 0
}

if ($Off) {
    if ($hasEntry) { Write-Host 'Plugin is already disabled.' -ForegroundColor Yellow; exit 0 }
    if ($inner.Trim() -eq '') {
        if ($inner.Contains("`n")) {
            $m = [regex]::Match($inner, '\n([ \t]*)$')
            $closeIndent = if ($m.Success) { $m.Groups[1].Value } else { '' }
            $inner2 = "`n" + ($closeIndent + '  ') + $entryLit + "`n" + $closeIndent
        } else {
            $inner2 = $entryLit
        }
    } else {
        # insert before the first existing element, matching its indentation
        $m = [regex]::Match($inner, '^([ \t\r\n]*)')
        $lead = $m.Groups[1].Value
        $rest = $inner.Substring($lead.Length)
        if ($lead.Contains("`n")) {
            $nl = $lead.LastIndexOf("`n")
            $itemIndent = $lead.Substring($nl + 1)
            $inner2 = $lead + $entryLit + ",`n" + $itemIndent + $rest
        } else {
            $inner2 = $lead + $entryLit + ', ' + $rest
        }
    }
    $next = $raw.Substring(0, $open + 1) + $inner2 + $raw.Substring($close)
} else {
    if (-not $hasEntry) { Write-Host 'Plugin is already enabled.' -ForegroundColor Green; exit 0 }
    $lit = $entryLit
    if ($inner.Trim() -eq $lit) {
        if ($inner.Contains("`n")) {
            $m = [regex]::Match($inner, '\n([ \t]*)$')
            $closeIndent = if ($m.Success) { $m.Groups[1].Value } else { '' }
            $inner2 = "`n" + $closeIndent
        } else {
            $inner2 = ''
        }
    } else {
        # fast path: the entry was inserted before the first element by this script
        $m = [regex]::Match($inner, '^([ \t\r\n]*)' + [regex]::Escape($lit) + ',(\r?\n[ \t]*| )')
        if ($m.Success) {
            $inner2 = $m.Groups[1].Value + $inner.Substring($m.Length)
        } else {
            $idx = $inner.IndexOf($lit)
            $lineStart = if ($idx -gt 0) { $inner.LastIndexOf("`n", $idx - 1) + 1 } else { 0 }
            $lineEnd = $inner.IndexOf("`n", $idx + $lit.Length)
            if ($lineEnd -lt 0) { $lineEnd = $inner.Length }
            $beforeOnLine = $inner.Substring($lineStart, $idx - $lineStart)
            $afterOnLine = $inner.Substring($idx + $lit.Length, $lineEnd - $idx - $lit.Length)
            $isOwnLine = ($beforeOnLine.Trim() -eq '') -and ($afterOnLine.Trim() -eq '' -or $afterOnLine.Trim() -eq ',')
            if ($isOwnLine) {
                $hasCommaAfter = $afterOnLine.Trim() -eq ','
                $head = $inner.Substring(0, $lineStart)
                $tailStart = if ($lineEnd -lt $inner.Length) { $lineEnd + 1 } else { $lineEnd }
                $tail = $inner.Substring($tailStart)
                if (-not $hasCommaAfter) {
                    # drop the comma that separated the previous element from this line
                    $hm = [regex]::Match($head, ',[ \t]*(\r?\n[ \t]*)$')
                    if ($hm.Success) {
                        $commaPos = $head.Length - $hm.Length
                        $head = $head.Remove($commaPos, 1)
                    }
                }
                $inner2 = $head + $tail
            } else {
                # inline element: drop it together with one adjacent comma
                $after = Skip-Trivia $inner ($idx + $lit.Length)
                if ($after -lt $inner.Length -and $inner[$after] -eq ',') {
                    $end = $after + 1
                    if ($end -lt $inner.Length -and $inner[$end] -eq ' ') { $end++ }
                    $inner2 = $inner.Substring(0, $idx) + $inner.Substring($end)
                } else {
                    $head = $inner.Substring(0, $idx)
                    $hm = [regex]::Match($head, ',\s*$')
                    if ($hm.Success) { $head = $head.Substring(0, $hm.Index) }
                    $inner2 = $head + $inner.Substring($idx + $lit.Length)
                }
            }
        }
    }
    $next = $raw.Substring(0, $open + 1) + $inner2 + $raw.Substring($close)
}

if ($next -eq $raw) {
    if ($Off) { Write-Host 'Plugin is already disabled.' -ForegroundColor Yellow } else { Write-Host 'Plugin is already enabled.' -ForegroundColor Green }
    exit 0
}
try { $null = $next | ConvertFrom-Json } catch {
    try { $null = (Strip-JsonComments $next) | ConvertFrom-Json } catch {
        Write-Host 'Could not edit opencode.json safely. Add or remove "-opencode-free-limit" in plugins manually.' -ForegroundColor Red
        exit 1
    }
}
$backup = "$config.bak-toggle-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
Copy-Item $config $backup -Force
[IO.File]::WriteAllText($config, $next, (New-Object System.Text.UTF8Encoding($false)))
if ($Off) { Write-Host "Plugin disabled. Backup: $backup" -ForegroundColor Yellow }
else { Write-Host "Plugin enabled. Backup: $backup" -ForegroundColor Green }
Write-Host 'OpenCode picks up the config change automatically in a couple of seconds.'
