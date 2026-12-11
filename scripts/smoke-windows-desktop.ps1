param(
  [Parameter(Mandatory = $true)][string]$Installer,
  [Parameter(Mandatory = $true)][string]$PortableZip,
  [Parameter(Mandatory = $true)][string]$Version,
  [Parameter(Mandatory = $true)][string]$OutputDir
)
$ErrorActionPreference = 'Stop'
Import-Module Microsoft.PowerShell.Utility
New-Item -ItemType Directory -Force -Path $OutputDir | Out-Null
$expectedLauncher = (Get-FileHash 'scripts/ghidra-analyze-headless.mjs' -Algorithm SHA256).Hash

function Assert-LauncherLayout([string]$Root) {
  $launchers = @(Get-ChildItem $Root -Filter 'ghidra-analyze-headless.mjs' -Recurse -File)
  foreach ($pattern in @('\\resources\\scripts\\ghidra-analyze-headless\.mjs$', '\\resources\\node_modules\\scripts\\ghidra-analyze-headless\.mjs$')) {
    $launcher = $launchers | Where-Object { $_.FullName -match $pattern } | Select-Object -First 1
    if (-not $launcher) { throw "Desktop Ghidra launcher layout missing: $pattern" }
    if ((Get-FileHash $launcher.FullName -Algorithm SHA256).Hash -ne $expectedLauncher) { throw "Desktop Ghidra launcher mismatch: $($launcher.FullName)" }
  }
}

function Invoke-DesktopSmoke([string]$Exe, [string]$DataDir, [string]$Output) {
  $env:RE_DATA_DIR = $DataDir
  $env:RE_SMOKE_OUTPUT = $Output
  Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
  Remove-Item Env:NODE_OPTIONS -ErrorAction SilentlyContinue
  $process = Start-Process -FilePath $Exe -ArgumentList '--smoke-test' -PassThru -Wait
  if ($process.ExitCode -ne 0) { throw "Desktop smoke exited $($process.ExitCode)" }
  $result = Get-Content $Output -Raw | ConvertFrom-Json
  if (-not $result.ok -or $result.version -ne $Version) { throw 'Desktop smoke result mismatch' }
  if ($result.gameRevival.genre -ne 'fps' -or -not $result.gameRevival.valid -or $result.gameRevival.errors.Count -ne 0) { throw 'Installed Game Revival rebuild smoke failed' }
  if ($result.gameRevival.nodeRuntime -ne 'packaged Electron node.cmd shim' -or $result.gameRevival.npmCli -notlike '*\resources\node_modules\npm\bin\npm-cli.js') { throw 'Installed Game Revival smoke did not use packaged npm/Electron' }
  foreach ($check in @('install', 'build', 'unit-tests', 'independent-start')) {
    if (-not ($result.gameRevival.checks | Where-Object { $_.id -eq $check -and $_.passed })) { throw "Installed Game Revival smoke missing passing check: $check" }
  }
  if (-not $result.legacyRevival.valid -or $result.legacyRevival.errors.Count -ne 0) { throw 'Installed Legacy Revival smoke failed' }
}

$installDest = Join-Path $env:RUNNER_TEMP 're-v010-install'
$installerExit = $null
for ($attempt = 1; $attempt -le 3; $attempt += 1) {
  if (Test-Path -LiteralPath $installDest) { Remove-Item -LiteralPath $installDest -Recurse -Force }
  $process = Start-Process -FilePath $Installer -ArgumentList '/S',"/D=$installDest" -PassThru -Wait
  $installerExit = $process.ExitCode
  if ($installerExit -eq 0) { break }
  if ($attempt -lt 3) { Start-Sleep -Seconds 2 }
}
if ($installerExit -ne 0) { throw "Installer exited $installerExit after 3 attempts" }
$installedExe = Get-ChildItem $installDest -Filter *.exe -Recurse | Where-Object { $_.Name -like '*Reverse Everything*' } | Select-Object -First 1
if (-not $installedExe) { throw 'Installed executable not found' }
Assert-LauncherLayout $installDest
Invoke-DesktopSmoke $installedExe.FullName (Join-Path $env:RUNNER_TEMP 're-v010-install-data') (Join-Path $OutputDir 'windows-install-smoke.json')

$portableDest = Join-Path $env:RUNNER_TEMP 're-v010-portable'
if (Test-Path -LiteralPath $portableDest) { Remove-Item -LiteralPath $portableDest -Recurse -Force }
Expand-Archive $PortableZip -DestinationPath $portableDest
$portableExe = Get-ChildItem $portableDest -Filter *.exe -Recurse | Where-Object { $_.Name -like '*Reverse Everything*' } | Select-Object -First 1
if (-not $portableExe) { throw 'Portable executable not found' }
Assert-LauncherLayout $portableDest
Invoke-DesktopSmoke $portableExe.FullName (Join-Path $env:RUNNER_TEMP 're-v010-portable-data') (Join-Path $OutputDir 'windows-portable-smoke.json')
