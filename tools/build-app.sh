#!/usr/bin/env bash
# Build LocalPhone for Linux (tar.gz + AppImage) and Android on a Linux machine.
#   LOCALPHONE_URL=https://phone.example.org VERSION=1.2.0 BUILD=12 SKIP=android tools/build-app.sh
# Needs: Flutter SDK, clang cmake ninja-build pkg-config libgtk-3-dev libpulse-dev libayatana-appindicator3-dev libnotify-dev
#        libgstreamer1.0-dev libgstreamer-plugins-base1.0-dev, Android SDK, and appimagetool (optional) for the AppImage.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT/app"
VERSION="${VERSION:-$(sed -n 's/^version: *\([0-9.]*\).*/\1/p' pubspec.yaml)}"
FLAGS=(--release "--build-name=$VERSION" "--build-number=${BUILD:-1}")
if [ -n "${LOCALPHONE_URL:-}" ]; then FLAGS+=("--dart-define=LOCALPHONE_URL=$LOCALPHONE_URL"); else echo "WARNING: LOCALPHONE_URL not set: the app starts with http://localhost:8787"; fi
flutter pub get
flutter analyze
flutter test
flutter build linux "${FLAGS[@]}"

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
if [ "${SKIP:-}" != android ]; then
  [ -f android/key.properties ] || echo "WARNING: no android/key.properties: the APK is signed with a debug key. Fine for testing, do not publish it."
  flutter build apk "${FLAGS[@]}"
  cp build/app/outputs/flutter-apk/app-release.apk "$ROOT/dist/LocalPhone.apk"
fi
echo "Done: $ROOT/dist"
