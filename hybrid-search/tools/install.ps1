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

$target = Join-Path $PluginsDir "hybrid-search"
if (Test-Path $target) {
  $item = Get-Item -LiteralPath $target -Force
  if ($item.FullName -eq (Get-Item -LiteralPath $pluginFolder).FullName) {
    throw "Run the installer from a separate checkout or extracted zip."
  }
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw "$target is a junction (development setup). Update that checkout instead of overwriting it."
  }
}
if (Test-Path $ServerDir) {
  $serverItem = Get-Item $ServerDir -Force
  if ($serverItem.Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw "$ServerDir is a junction (development setup). Update that checkout instead of overwriting it."
  }
}

# Replace, not merge, so files removed in a new version do not linger.
if (Test-Path $target) { Remove-Item -LiteralPath $target -Recurse -Force }
New-Item -ItemType Directory -Force $target | Out-Null
Copy-Item (Join-Path $pluginFolder "*") $target -Recurse -Force
Write-Host "Installed the Rune plugin at $target"

New-Item -ItemType Directory -Force $ServerDir | Out-Null
foreach ($file in @("index.ts", "core.js", "package.json")) {
  Copy-Item (Join-Path $pluginFolder "server\$file") $ServerDir -Force
}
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
