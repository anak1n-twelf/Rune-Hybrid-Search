# Offline update test. All install paths and the release archive are temporary.
$ErrorActionPreference = 'Stop'
$root = Join-Path ([IO.Path]::GetTempPath()) ("hybrid-test-" + [guid]::NewGuid())
$plugins = Join-Path $root "plugins"
$target = Join-Path $plugins "hybrid-search"
$server = Join-Path $root "server"
$archive = Join-Path $root "fixture.zip"
$update = Join-Path $PSScriptRoot "update.ps1"
$oldUserProfile = $env:USERPROFILE
$env:USERPROFILE = Join-Path $root "home"
function Invoke-RestMethod {
  param($Uri,$Headers)
  return @{tag_name="v0.2.0"; assets=@(@{name="hybrid-search-0.2.0.zip"; size=100; digest=$digest; browser_download_url="fixture"})}
}
function Invoke-WebRequest {
  param($Uri,$Headers,$OutFile)
  [IO.File]::Copy($archive,$OutFile)
}
# Simulate a failed directory swap in a temporary copy of the updater.
try {
  foreach ($dir in @($target,$server)) {
    New-Item -ItemType Directory -Force $dir | Out-Null
    Set-Content (Join-Path $dir "original") "preserve"
  }
  Compress-Archive -Path (Join-Path $PSScriptRoot "../hybrid-search") -DestinationPath $archive
  $valid = "sha256:" + (Get-FileHash $archive -Algorithm SHA256).Hash
  foreach ($case in "missing","mismatch","rollback","success") {
    $failSecond = $case -eq "rollback"
    $digest = $valid
    if ($case -eq "missing") { $digest = $null }
    if ($case -eq "mismatch") { $digest = "sha256:" + ("0" * 64) }
    $failure = ""
    $scriptPath = $update
    if ($failSecond) {
      $scriptPath = Join-Path $root "simulate.ps1"
      $source = Get-Content -Raw -LiteralPath $update
      $source.Replace('Install-StagedDirectory $part', 'if ($part.Path -eq $ServerDir) { throw "Simulated second swap failure" }; Install-StagedDirectory $part') | Set-Content $scriptPath
    }
    try { & $scriptPath -PluginsDir $plugins -ServerDir $server }
    catch { $failure = $_.Exception.Message }
    if ($case -eq "success") {
      if ($failure -or !(Test-Path "$target/init.js") -or !(Test-Path "$server/index.ts")) { throw "Install failed $failure" }
    } else {
      $expected = @{missing="Missing or invalid"; mismatch="SHA-256 mismatch"; rollback="Simulated second"}
      if ($failure -notmatch $expected[$case]) { throw "Unexpected $case result $failure" }
      foreach ($dir in @($target,$server)) {
        if ((Get-Content "$dir/original") -ne "preserve") { throw "Lost original in $case" }
      }
    }
    Write-Host "PASS $case"
  }

  # Guard: an active package entry stops the updater before downloading; comments and unrelated entries do not.
  $configDir = Join-Path $env:USERPROFILE ".config\opencode"
  New-Item -ItemType Directory -Force $configDir | Out-Null
  $config = Join-Path $configDir "opencode.jsonc"
  $commentedJson = @'
{
  // "plugins": ["github:anak1n-twelf/Rune-Hybrid-Search#main"]
  "plugins": ["other-plugin"]
}
'@
  foreach ($case in "package","commented","none") {
    foreach ($dir in @($target,$server)) { Remove-Item -Recurse -Force $dir -ErrorAction SilentlyContinue; New-Item -ItemType Directory -Force $dir | Out-Null; Set-Content (Join-Path $dir "original") "preserve" }
    if ($case -eq "package") { Set-Content -Path $config -Value '{"plugins":["github:anak1n-twelf/Rune-Hybrid-Search#main"]}' }
    elseif ($case -eq "commented") { Set-Content -Path $config -Value $commentedJson }
    else { Set-Content -Path $config -Value '{"plugins":["other-plugin"]}' }
    $failure = ""
    try { & $update -PluginsDir $plugins -ServerDir $server } catch { $failure = $_.Exception.Message }
    if ($case -eq "package") {
      if ($failure -notmatch "installed as a package") { throw "Package guard did not stop update: $failure" }
      foreach ($dir in @($target,$server)) { if ((Get-Content "$dir/original") -ne "preserve") { throw "Package guard changed $dir" } }
    } else {
      if ($failure -or !(Test-Path "$target/init.js") -or !(Test-Path "$server/index.ts")) { throw "Update blocked in $case case: $failure" }
    }
    Write-Host "PASS guard-$case"
  }
} finally {
  $env:USERPROFILE = $oldUserProfile
  if ((Split-Path $root -Leaf) -match '^hybrid-test-[a-f0-9-]{36}$') {
    Remove-Item -LiteralPath $root -Recurse -Force
  }
}
