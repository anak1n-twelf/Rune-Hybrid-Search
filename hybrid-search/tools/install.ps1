<#
.SYNOPSIS
  Installs Hybrid Search from a checkout of the repository or an extracted release zip. Offline: it downloads
  nothing, asks for no keys and never edits opencode.json / opencode.jsonc.

.DESCRIPTION
  Copies two halves:
    * this plugin folder to %APPDATA%\rune-opencode\plugins\hybrid-search (the Rune half)
    * server/* to %USERPROFILE%\.config\opencode\plugins\hybrid-search (the OpenCode server component)

  If %USERPROFILE%\.config\opencode\opencode.json or opencode.jsonc sets websearch.provider to something other
  than "hybrid" (or turns websearch off), it warns you. It never edits the file.

.PARAMETER Source
  Folder containing hybrid-search/plugin.toml (a checkout root or an extracted zip), or the hybrid-search
  folder itself. Default: the folder this script lives in, one level up (hybrid-search/tools -> hybrid-search).

.PARAMETER PluginsDir
  The Rune plugins folder. Default: %APPDATA%\rune-opencode\plugins

.PARAMETER ServerDir
  The server component folder. Default: %USERPROFILE%\.config\opencode\plugins\hybrid-search

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File hybrid-search/tools/install.ps1

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File C:\path\to\extracted\hybrid-search\tools\install.ps1 -Source C:\path\to\extracted
#>
param(
  [string]$Source,
  [string]$PluginsDir = "$env:APPDATA\rune-opencode\plugins",
  [string]$ServerDir = "$env:USERPROFILE\.config\opencode\plugins\hybrid-search"
)

$ErrorActionPreference = "Stop"

function Get-PluginEntries {
  # Active entries of the "plugins" array in an opencode.json(c) text. JSONC comments outside strings are ignored.
  param([string]$Text)
  $s = [string]$Text
  $out = New-Object System.Text.StringBuilder
  $i = 0; $inStr = $false
  while ($i -lt $s.Length) {
    $c = $s[$i]
    $d = if ($i + 1 -lt $s.Length) { $s[$i + 1] } else { [char]0 }
    if ($inStr) {
      [void]$out.Append($c)
      if ($c -eq '\' -and $i + 1 -lt $s.Length) { [void]$out.Append($d); $i += 2; continue }
      if ($c -eq '"') { $inStr = $false }
      $i++; continue
    }
    if ($c -eq '"') { $inStr = $true; [void]$out.Append($c); $i++; continue }
    if ($c -eq '/' -and $d -eq '/') { $i += 2; while ($i -lt $s.Length -and $s[$i] -ne "`n") { $i++ }; continue }
    if ($c -eq '/' -and $d -eq '*') {
      $i += 2
      while ($i + 1 -lt $s.Length -and -not ($s[$i] -eq '*' -and $s[$i + 1] -eq '/')) { $i++ }
      $i += 2; continue
    }
    [void]$out.Append($c); $i++
  }
  $clean = $out.ToString()
  $entries = @()
  foreach ($hit in [regex]::Matches($clean, '"plugins?"\s*:\s*\[')) {
    $start = $hit.Index + $hit.Length
    $depth = 1; $j = $start; $inStr = $false; $buf = New-Object System.Text.StringBuilder
    while ($j -lt $clean.Length -and $depth -gt 0) {
      $c = $clean[$j]
      if ($inStr) {
        [void]$buf.Append($c)
        if ($c -eq '\' -and $j + 1 -lt $clean.Length) { [void]$buf.Append($clean[$j + 1]); $j += 2; continue }
        if ($c -eq '"') { $inStr = $false }
        $j++; continue
      }
      if ($c -eq '"') { $inStr = $true; [void]$buf.Append($c); $j++; continue }
      if ($c -eq '[') { $depth++ }
      elseif ($c -eq ']') { $depth--; if ($depth -eq 0) { break } }
      [void]$buf.Append($c); $j++
    }
    foreach ($lit in [regex]::Matches($buf.ToString(), '"((?:[^"\\]|\\.)*)"')) {
      $value = [regex]::Unescape($lit.Groups[1].Value)
      if (-not $value.StartsWith('-')) { $entries += $value }
    }
  }
  return $entries
}

function Find-HybridSearchPackage {
  # Returns the global config path when it has an active package entry for this plugin, else $null.
  param([string]$Dir)
  foreach ($name in @("opencode.json", "opencode.jsonc")) {
    $path = Join-Path $Dir $name
    if (-not (Test-Path -LiteralPath $path)) { continue }
    $text = Get-Content -Raw -LiteralPath $path -ErrorAction SilentlyContinue
    if (-not $text) { continue }
    foreach ($entry in (Get-PluginEntries $text)) {
      $e = $entry.Trim()
      if (-not $e -or $e.StartsWith('-')) { continue }
      $base = ($e -replace '#.*$', '').ToLowerInvariant()
      if ($base -eq 'rune-hybrid-search' -or $base.StartsWith('rune-hybrid-search@')) { return $path }
      if ($base.EndsWith('.git')) { $base = $base.Substring(0, $base.Length - 4) }
      $tail = ($base -split '[/\\:]')[-1]
      if ($tail -eq 'rune-hybrid-search') { return $path }
    }
  }
  return $null
}

$opencodeDir = Join-Path $env:USERPROFILE ".config\opencode"
$packageConfig = Find-HybridSearchPackage $opencodeDir
if ($packageConfig) {
  throw "Hybrid Search is installed as a package in $packageConfig. This zip/manual installer would add a second server copy with the same plugin id. Remove the package first with 'opencode plugin remove <target>', or keep the package install and do not run this installer."
}

function Resolve-PluginFolder {
  param([string]$Candidate)
  if (-not $Candidate) { return $null }
  if (Test-Path (Join-Path $Candidate "plugin.toml")) { return (Resolve-Path $Candidate).Path }
  $nested = Join-Path $Candidate "hybrid-search"
  if (Test-Path (Join-Path $nested "plugin.toml")) { return (Resolve-Path $nested).Path }
  return $null
}

$pluginFolder = Resolve-PluginFolder $Source
if (-not $pluginFolder) { $pluginFolder = Resolve-PluginFolder (Split-Path $PSScriptRoot -Parent) }
if (-not $pluginFolder) {
  throw "Could not find hybrid-search/plugin.toml. Run this script from an extracted zip or a checkout, or pass -Source <folder containing hybrid-search/>."
}
foreach ($needed in @("init.js", "server\index.ts", "server\core.js", "server\package.json")) {
  if (-not (Test-Path (Join-Path $pluginFolder $needed))) {
    throw "The source folder is missing hybrid-search/$needed; refusing to install a partial plugin."
  }
}

# The folder a path really leads to, with the junctions and symlinks of every ancestor followed. Parts that do
# not exist yet are kept as given.
function Get-RealPath {
  param([string]$Path)
  $full = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path)
  for ($hop = 0; $hop -lt 32; $hop++) {
    $followed = $false
    for ($dir = $full; $dir; $dir = [IO.Path]::GetDirectoryName($dir)) {
      $entry = Get-Item -LiteralPath $dir -Force -ErrorAction SilentlyContinue
      if (-not $entry -or -not ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $entry.Target) { continue }
      $to = [string]@($entry.Target)[0]
      if (-not [IO.Path]::IsPathRooted($to)) { $to = Join-Path ([IO.Path]::GetDirectoryName($dir)) $to }
      $full = [IO.Path]::GetFullPath($to.TrimEnd('\') + $full.Substring($dir.Length))
      $followed = $true
      break
    }
    if (-not $followed) { return $full.TrimEnd('\') }
  }
  throw "$Path goes through too many links."
}

function Test-Overlap {
  param([string]$One, [string]$Other)
  $a = $One + '\'
  $b = $Other + '\'
  return $a.StartsWith($b, [StringComparison]::OrdinalIgnoreCase) -or $b.StartsWith($a, [StringComparison]::OrdinalIgnoreCase)
}

$target = Join-Path $PluginsDir "hybrid-search"
if (Test-Path -LiteralPath $target) {
  $item = Get-Item -LiteralPath $target -Force
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw "$target is a junction (development setup). Update that checkout instead of overwriting it."
  }
}
if (Test-Path -LiteralPath $ServerDir) {
  $serverItem = Get-Item -LiteralPath $ServerDir -Force
  if ($serverItem.Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw "$ServerDir is a junction (development setup). Update that checkout instead of overwriting it."
  }
}

$realSource = Get-RealPath $pluginFolder
if ((Test-Overlap $realSource (Get-RealPath $target)) -or (Test-Overlap $realSource (Get-RealPath $ServerDir))) {
  throw "Run the installer from a separate checkout or extracted zip."
}

function Get-Sha256Hex {
  param([string]$Path)
  $sha = [System.Security.Cryptography.SHA256]::Create()
  $stream = [System.IO.File]::OpenRead($Path)
  try { return ([BitConverter]::ToString($sha.ComputeHash($stream))).Replace("-", "") }
  finally { $stream.Dispose(); $sha.Dispose() }
}

function Copy-Checked {
  param([string]$From, [string]$To)
  Copy-Item -LiteralPath $From -Destination $To -Force
  if ((Get-Sha256Hex -Path $From) -ne (Get-Sha256Hex -Path $To)) { throw "$To was not copied correctly." }
}

# Copy by names relative to each folder, so 8.3 and long forms of the same path never disagree.
function Copy-Tree {
  param([string]$From, [string]$To)
  New-Item -ItemType Directory -Force -Path $To | Out-Null
  foreach ($entry in Get-ChildItem -LiteralPath $From -Force) {
    $next = Join-Path $To $entry.Name
    if ($entry.PSIsContainer) { Copy-Tree -From $entry.FullName -To $next } else { Copy-Checked $entry.FullName $next }
  }
}

# Everything is copied and checked before anything installed is touched; then it is only renames, undone if one
# fails. The new and old folders wait beside the plugins folder, not in it, where Rune would load them.
$id = [Guid]::NewGuid().ToString("N").Substring(0, 8)
New-Item -ItemType Directory -Force -Path $PluginsDir, $ServerDir | Out-Null
$realPlugins = Get-RealPath $PluginsDir
$beside = [IO.Path]::GetDirectoryName($realPlugins)
if (-not $beside) { throw "$PluginsDir must be a folder, not a drive." }
$staged = Join-Path $beside "hybrid-search-new-$id"
$previous = Join-Path $beside "hybrid-search-old-$id"
$serverFiles = @("index.ts", "core.js", "package.json")
$undo = New-Object System.Collections.Stack
try {
  Copy-Tree -From $pluginFolder -To $staged
  foreach ($file in $serverFiles) { Copy-Checked (Join-Path $pluginFolder "server\$file") (Join-Path $ServerDir "$file.new-$id") }

  # Replace, not merge, so files removed in a new version do not linger.
  if (Test-Path -LiteralPath $target) {
    [IO.Directory]::Move($target, $previous)
    $undo.Push(@($previous, $target))
  }
  [IO.Directory]::Move($staged, $target)
  $undo.Push(@($target, $staged))
  foreach ($file in $serverFiles) {
    $to = Join-Path $ServerDir $file
    if (Test-Path -LiteralPath $to) {
      [IO.File]::Move($to, "$to.old-$id")
      $undo.Push(@("$to.old-$id", $to))
    }
    [IO.File]::Move("$to.new-$id", $to)
    $undo.Push(@($to, "$to.new-$id"))
  }
  $undo.Clear()
} finally {
  # Holds something only when a step failed: put every rename back, last one first.
  while ($undo.Count -gt 0) {
    $step = $undo.Pop()
    try { [IO.Directory]::Move($step[0], $step[1]) } catch { Write-Warning "Could not move $($step[0]) back to $($step[1]): $($_.Exception.Message)" }
  }
  $leftovers = @($staged) + @($serverFiles | ForEach-Object { Join-Path $ServerDir "$_.new-$id" })
  # The previous version is deleted only once the new one is in its place.
  if (Test-Path -LiteralPath (Join-Path $target "plugin.toml")) { $leftovers += $previous }
  foreach ($file in $serverFiles) {
    if (Test-Path -LiteralPath (Join-Path $ServerDir $file)) { $leftovers += Join-Path $ServerDir "$file.old-$id" }
  }
  foreach ($path in $leftovers) {
    if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Recurse -Force -ErrorAction Continue }
  }
}
Write-Host "Installed the Rune plugin at $target"
Write-Host "Installed the server component at $ServerDir"

# opencode.json(c) is yours: warn about a "websearch" key that points elsewhere, never edit it.
$opencodeDir = Join-Path $env:USERPROFILE ".config\opencode"
foreach ($configName in @("opencode.json", "opencode.jsonc")) {
  $configPath = Join-Path $opencodeDir $configName
  if (-not (Test-Path $configPath)) { continue }
  $raw = Get-Content -Raw -LiteralPath $configPath -ErrorAction SilentlyContinue
  # The key spans lines: "websearch": { "provider": "x" }, or "websearch": false.
  if ($raw -match '"websearch"\s*:\s*false') {
    Write-Warning ('{0} turns websearch off. Remove that key so OpenCode can use the Hybrid Search router; the file was not edited.' -f $configPath)
  } elseif ($raw -match '(?s)"websearch"\s*:\s*(?:\{[^}]*?"provider"\s*:\s*)?"([^"]*)"') {
    $provider = $Matches[1]
    if ($provider -ne "hybrid") {
      Write-Warning ('{0} sets websearch.provider to "{1}". Change it to "hybrid" or remove the websearch key; the file was not edited.' -f $configPath, $provider)
    }
  }
}

Write-Host ""
Write-Host "Next steps:"
Write-Host "  1. Reload in Rune: Settings > Extensions > Plugins > Hybrid Search > Reload, or restart Rune."
Write-Host "  2. If the page says the server component was not detected, restart OpenCode."
Write-Host "  3. Open Settings > Hybrid Search, pick a mode and order, add keys only where needed, and run a test search."
Write-Host "No API keys were asked for or written. Settings, keys and last.json live in $env:USERPROFILE\.config\opencode\hybrid-search and were not touched."
