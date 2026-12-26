<#
.SYNOPSIS
  Installs or updates the Hybrid Search plugin from its GitHub releases.

.DESCRIPTION
  Rune does not update plugins; it only updates the app. This script downloads the latest release asset
  (hybrid-search-<version>.zip), backs up both installed halves, and replaces them: the Rune plugin folder
  and the server component (hybrid-search/server/index.ts, core.js and package.json) under
  %USERPROFILE%\.config\opencode\plugins\hybrid-search. Your settings, keys and last-search summary live in
  %USERPROFILE%\.config\opencode\hybrid-search, outside both targets, so they are never touched.

  It refuses to replace a junction (the development setup); update that checkout with git instead.

.PARAMETER PluginsDir
  The Rune plugins folder. Default: %APPDATA%\rune-opencode\plugins

.PARAMETER ServerDir
  The server component folder. Default: %USERPROFILE%\.config\opencode\plugins\hybrid-search

.PARAMETER Repo
  GitHub repository. Default: anak1n-twelf/Rune-Hybrid-Search

.PARAMETER Check
  Only print the installed and latest versions.

.PARAMETER Force
  Replace even when the installed version looks current.

.EXAMPLE
  pwsh dev/update.ps1 -Check

.EXAMPLE
  pwsh dev/update.ps1
#>
param(
  [string]$PluginsDir = "$env:APPDATA\rune-opencode\plugins",
  [string]$ServerDir = "$env:USERPROFILE\.config\opencode\plugins\hybrid-search",
  [string]$Repo = "anak1n-twelf/Rune-Hybrid-Search",
  [switch]$Check,
  [switch]$Force
)

$ErrorActionPreference = "Stop"
$target = Join-Path $PluginsDir "hybrid-search"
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
  foreach ($hit in [regex]::Matches($clean, '"plugins"\s*:\s*\[')) {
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

$packageConfig = Find-HybridSearchPackage (Join-Path $env:USERPROFILE ".config\opencode")
if ($packageConfig) {
  throw "Hybrid Search is installed as a package in $packageConfig. dev/update.ps1 is for zip installs only and would add a second server copy with the same plugin id; use 'opencode plugin update' for the package install, or remove the package before updating a zip copy."
}
$headers = @{ "User-Agent" = "rune-hybrid-search-updater"; "Accept" = "application/vnd.github+json" }

function Get-InstalledVersion {
  $manifest = Join-Path $target "plugin.toml"
  if (-not (Test-Path $manifest)) { return $null }
  $m = Select-String -Path $manifest -Pattern '^\s*version\s*=\s*"([^"]+)"' | Select-Object -First 1
  if ($m) { return $m.Matches[0].Groups[1].Value }
  return "unknown"
}

function Install-StagedDirectory {
  param($Part)
  [IO.Directory]::Move($Part.Stage, $Part.Path)
}

function Assert-NotJunction {
  param([string]$Path, [string]$Label)
  if (Test-Path $Path) {
    $item = Get-Item $Path -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
      throw "$Path ($Label) is a junction (development setup). Update that checkout with git."
    }
  }
}

Write-Host "Querying https://github.com/$Repo/releases/latest ..."
$release = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest" -Headers $headers
$asset = $release.assets | Where-Object { $_.name -match '^hybrid-search-.*\.zip$' } | Select-Object -First 1
if (-not $asset) { throw "The latest release ($($release.tag_name)) has no hybrid-search-*.zip asset." }

$installed = Get-InstalledVersion
Write-Host "Installed: $(if ($installed) { $installed } else { 'none' })"
Write-Host "Latest:    $($release.tag_name)  ($($asset.name), $([math]::Round($asset.size / 1KB)) KB)"

if ($Check) { return }

if ($installed -eq $release.tag_name.TrimStart("v") -and -not $Force) {
  Write-Host "Already up to date. Use -Force to reinstall."
  return
}

Assert-NotJunction $target "Rune plugin"
Assert-NotJunction $ServerDir "server component"

if ($asset.digest -notmatch '^sha256:([0-9a-fA-F]{64})$') { throw "Missing or invalid SHA-256 digest." }
$expected = $Matches[1].ToLowerInvariant()
$parts = @()
$tmp = Join-Path $env:TEMP ("rune-hybrid-search-update-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force $tmp | Out-Null
try {
  $zip = Join-Path $tmp "release.zip"
  Write-Host "Downloading $($release.tag_name) ..."
  Invoke-WebRequest -Uri $asset.browser_download_url -Headers @{ "User-Agent" = "rune-hybrid-search-updater" } -OutFile $zip
  $actual = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actual -ne $expected) { throw "SHA-256 mismatch for $($asset.name)." }
  Write-Host "Verified SHA-256: $actual"
  Expand-Archive -Path $zip -DestinationPath $tmp -Force

  $staged = Join-Path $tmp "hybrid-search"
  foreach ($needed in @("plugin.toml", "init.js", "server\index.ts", "server\core.js", "server\package.json")) {
    if (-not (Test-Path (Join-Path $staged $needed))) { throw "The release does not contain hybrid-search/$needed." }
  }

  $stamp = (Get-Date -Format "yyyyMMdd-HHmmss") + "-" + [guid]::NewGuid().ToString("N")
  $backups = Join-Path (Split-Path $PluginsDir -Parent) "plugin-backups"
  New-Item -ItemType Directory -Force $backups | Out-Null
  $parts = @(
    @{ Path = $target; Source = $staged; Backup = (Join-Path $backups "hybrid-search-$stamp") },
    @{ Path = $ServerDir; Source = (Join-Path $staged "server"); Backup = (Join-Path $backups "hybrid-search-server-$stamp") }
  )
  # Stage both trees outside the watched plugin directories. Keep originals until both verify.
  foreach ($part in $parts) {
    $part.Stage = $part.Backup + ".staged"
    $parent = Split-Path $part.Path -Parent
    New-Item -ItemType Directory -Force $parent | Out-Null
    Copy-Item -LiteralPath $part.Source -Destination $part.Stage -Recurse
    foreach ($file in Get-ChildItem -LiteralPath $part.Source -File -Recurse -Force) {
      # Windows may expand an 8.3 TEMP alias when enumerating files.
      $relative = $file.Name
      $dir = $file.Directory
      while ($dir -and $dir.Name -ne (Split-Path $part.Source -Leaf)) {
        $relative = Join-Path $dir.Name $relative
        $dir = $dir.Parent
      }
      if (-not $dir) { throw "Cannot resolve staged path for $relative" }
      $copy = Join-Path $part.Stage $relative
      if ((Get-FileHash -LiteralPath $file.FullName).Hash -ne (Get-FileHash -LiteralPath $copy).Hash) {
        throw "Staged file mismatch: $relative"
      }
    }
  }
  try {
    foreach ($part in $parts) {
      if (Test-Path -LiteralPath $part.Path) {
        [IO.Directory]::Move($part.Path, $part.Backup)
        $part.Saved = $true
      }
      Install-StagedDirectory $part
      $part.Installed = $true
    }
  } catch {
    foreach ($part in $parts) {
      try {
        if ($part.Installed) { [IO.Directory]::Move($part.Path, $part.Stage) }
        if ($part.Saved) { [IO.Directory]::Move($part.Backup, $part.Path) }
      } catch { Write-Warning "Restore failed for $($part.Path). Original backup: $($part.Backup). $_" }
    }
    throw
  }
  Write-Host "Backup location: $backups"
} finally {
  foreach ($part in $parts) {
    if ($part.Stage -and $part.Stage.StartsWith($backups + [IO.Path]::DirectorySeparatorChar) -and $part.Stage.EndsWith(".staged")) {
      Remove-Item -LiteralPath $part.Stage -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
  Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host ""
Write-Host "Installed $($release.tag_name) at $target"
Write-Host "Server component copied to $ServerDir"
Write-Host "Reload it in Rune: Settings > Extensions > Plugins > Hybrid Search > Reload, or restart Rune."
Write-Host "If the page says the server component was not detected, restart OpenCode."
Write-Host "Settings, keys and the last-search summary in $env:USERPROFILE\.config\opencode\hybrid-search were not touched."
