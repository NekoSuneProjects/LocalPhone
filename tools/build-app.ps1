# Build LocalPhone for Windows (+ installer) and Android on a Windows machine.
#   powershell -ExecutionPolicy Bypass -File tools\build-app.ps1
# Needs: Flutter SDK, Visual Studio (Desktop C++), Android SDK, and Inno Setup 6 for the installer.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location (Join-Path $root 'app')

if (-not (Test-Path 'windows')) { flutter create . --platforms=windows,linux,android --project-name localphone }
flutter pub get
flutter analyze
if ($LASTEXITCODE -ne 0) { Write-Warning 'flutter analyze reported problems - fix them before shipping' }

flutter build windows --release
flutter build apk --release

$iscc = "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe"
if (Test-Path $iscc) {
  & $iscc (Join-Path $root 'tools\localphone.iss')
  Write-Host "Installer: $root\dist\LocalPhone-Setup.exe"
} else {
  Write-Warning 'Inno Setup 6 not found - skipping the Windows installer (get it from jrsoftware.org)'
}
Write-Host "Android APK: $root\app\build\app\outputs\flutter-apk\app-release.apk"
