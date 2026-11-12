#!/usr/bin/env bash
# Build LocalPhone for Linux (tar.gz + AppImage) and Android on a Linux machine.
# Needs: Flutter SDK, clang cmake ninja-build pkg-config libgtk-3-dev libpulse-dev, Android SDK,
#        and appimagetool (optional) for the AppImage.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT/app"
[ -d linux ] || flutter create . --platforms=windows,linux,android --project-name localphone
flutter pub get
flutter analyze || echo "WARNING: flutter analyze reported problems"
flutter build linux --release
flutter build apk --release

mkdir -p "$ROOT/dist"
BUNDLE="build/linux/x64/release/bundle"
tar -czf "$ROOT/dist/LocalPhone-linux-x64.tar.gz" -C "$BUNDLE" .

if command -v appimagetool >/dev/null; then
  APPDIR="$(mktemp -d)/LocalPhone.AppDir"
  mkdir -p "$APPDIR/usr/bin"
  cp -r "$BUNDLE"/. "$APPDIR/usr/bin/"
  cp assets/tray.png "$APPDIR/localphone.png"
  cat > "$APPDIR/localphone.desktop" <<EOF
[Desktop Entry]
Name=LocalPhone
Exec=localphone
Icon=localphone
Type=Application
Categories=Network;Telephony;
EOF
  cat > "$APPDIR/AppRun" <<'EOF'
#!/bin/sh
HERE="$(dirname "$(readlink -f "$0")")"
exec "$HERE/usr/bin/localphone" "$@"
EOF
  chmod +x "$APPDIR/AppRun"
  appimagetool "$APPDIR" "$ROOT/dist/LocalPhone-x86_64.AppImage"
fi
cp build/app/outputs/flutter-apk/app-release.apk "$ROOT/dist/LocalPhone.apk"
echo "Done: $ROOT/dist"
