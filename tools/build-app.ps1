# Build LocalPhone for Windows (zip + installer) and Android on a Windows machine.
#   powershell -ExecutionPolicy Bypass -File tools\build-app.ps1 -Url https://phone.example.org
#   -Url        server address the app starts with (users can still change it)
#   -Version    e.g. 1.2.0 (default: the one in app\pubspec.yaml)
#   -Skip       android or windows
# Needs: Flutter SDK, Visual Studio (Desktop C++), Android SDK, and Inno Setup 6 for the installer.
param([string]$Url = $env:LOCALPHONE_URL, [string]$Version = '', [string]$Build = '1', [string]$Skip = '')
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$dist = Join-Path $root 'dist'
Set-Location (Join-Path $root 'app')
New-Item -ItemType Directory -Force $dist | Out-Null

# Stop at the first failing step: never package a broken build.
function Invoke-Step { param([string]$exe, [string[]]$a) & $exe @a; if ($LASTEXITCODE -ne 0) { throw "$exe $($a -join ' ') failed" } }

if (-not $Version) { $Version = ((Select-String -Path pubspec.yaml -Pattern '^version:\s*([\d.]+)').Matches[0].Groups[1].Value) }
$flags = @('--release', "--build-name=$Version", "--build-number=$Build")
if ($Url) { $flags += "--dart-define=LOCALPHONE_URL=$Url" } else { Write-Warning 'No -Url given: the app starts with http://localhost:8787' }

Invoke-Step flutter @('pub', 'get')
Invoke-Step flutter @('analyze')
Invoke-Step flutter @('test')

if ($Skip -ne 'windows') {
  Invoke-Step flutter (@('build', 'windows') + $flags)
  $out = 'build\windows\x64\runner\Release'
  # The Visual C++ runtime, so the app also starts on a PC that doesn't have it.
  $vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
  $vs = & $vswhere -latest -products * -property installationPath
  $crt = Get-ChildItem "$vs\VC\Redist\MSVC\*\x64\Microsoft.VC*.CRT" -Directory | Select-Object -Last 1
  if (-not $crt) { throw 'Visual C++ runtime files not found' }
  Copy-Item (Join-Path $crt.FullName '*.dll') $out
  Compress-Archive "$out\*" (Join-Path $dist 'LocalPhone-windows-x64.zip') -Force
  $iscc = @("${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe", "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
  if ($iscc) { Invoke-Step $iscc @("/DAppVersion=$Version", (Join-Path $root 'tools\localphone.iss')) }
  else { Write-Warning 'Inno Setup 6 not found - skipping the Windows installer (get it from jrsoftware.org)' }
}
if ($Skip -ne 'android') {
  if (-not (Test-Path 'android\key.properties')) { Write-Warning 'No android\key.properties: the APK is signed with a debug key. Fine for testing, do not publish it.' }
  Invoke-Step flutter (@('build', 'apk') + $flags)
  Copy-Item 'build\app\outputs\flutter-apk\app-release.apk' (Join-Path $dist 'LocalPhone.apk') -Force
}
Get-ChildItem $dist | Format-Table Name, Length
