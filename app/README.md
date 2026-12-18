# LocalPhone App (Flutter: Windows / Linux / Android)

> **Status:** compiles, analyzer clean, tests pass. Calls and screen share were tested on Windows through a real FreeSWITCH. Not tested yet: real Android phones, Linux and calls between two networks (see [TODO.md](../TODO.md) section 7).

## Run it
```sh
cd app
flutter pub get
flutter run -d windows     # or: -d linux, or an Android device
```
The app uses the global server, `https://localphone.nekosunevr.co.uk`. People who host LocalPhone themselves turn on **Use my own server** on the login screen and enter their address. To build an app with another global address: `--dart-define=LOCALPHONE_URL=https://phone.example.org`.

### Android
Permissions are already in the manifest. The global server uses `https://`. Plain `http://` is allowed too, so an own server on a home network works without a certificate; use `https://` for anything reachable from the internet.

**Signing key** (make it once and keep a backup: without it, people can't update the app):
```sh
keytool -genkeypair -v -keystore release.jks -keyalg RSA -keysize 4096 -validity 10000 -alias localphone
```
Put `release.jks` in `app/android/` and create `app/android/key.properties` (both are ignored by git):
```
storeFile=release.jks
storePassword=...
keyAlias=localphone
keyPassword=...
```
For GitHub Actions, add these repository secrets: `ANDROID_KEYSTORE_BASE64` (`base64 -w0 release.jks`), `ANDROID_STORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`. Without a key, APKs are signed with a debug key: fine for testing, not for publishing.

### Linux
```sh
sudo apt install clang cmake ninja-build pkg-config libgtk-3-dev libpulse-dev libayatana-appindicator3-dev libnotify-dev libgstreamer1.0-dev libgstreamer-plugins-base1.0-dev
```

## What's in it
- Login / register: you get a random +1 or +44 number, and a first-launch "not a real phone" notice
- Dialer: emergency numbers show a warning, and Android gets an **Open phone dialer** button (it doesn't auto-call)
- Messages: threads, send texts, live updates through `/api/events`
- Settings:
  - your numbers and adding another one
  - login for a desk phone or another SIP app, change password, delete account, admin screen
  - **Link Discord/Matrix/Stoat** (6-digit code)
- Calls: `sip_ua` over WSS to FreeSWITCH (hold, transfer, merge, video, screen share on desktop); set up automatically after login

## Video and screen share
Every call has a video line from the start, so **Camera** and **Share screen** work at any moment, also in a voice call. Nothing is sent until you tap one of them.
- Windows and Linux: pick a screen or window. On Linux this needs an X11 session; Wayland is not supported by the WebRTC library yet.
- Android: the system asks first, and a notification stays visible while you share or talk.
- Calls to desk phones and Discord stay voice only.
- `packages/sip_ua` is a patched copy: the original turns the camera on without asking.

Test a real call with screen share on one PC: run `node integration_test/sip_relay.mjs`, then `flutter test integration_test/video_call_test.dart -d windows`. With a real test server and FreeSWITCH, add `--dart-define=LOCALPHONE_TEST_URL=http://your-test-server:8787`: that also checks voicemail, the echo test and that LocalPhone refuses emergency numbers (the call only goes to your own FreeSWITCH, which has no outside line).

## Ringing while the app is closed (Android)
**Self-hosted (no Google):** turn on Settings > **Stay connected**. The app keeps its own connection to your server open, also after a restart of the phone. Android shows a permanent notification for this, and asks you to exclude LocalPhone from battery saving: allow it, or calls may come late. Some brands (Samsung, Xiaomi, Huawei...) have an extra battery list; see https://dontkillmyapp.com.

**Firebase (optional):** uses Google's push service instead, without the permanent notification.
1. Create a Firebase project, add an Android app with package `com.nekosunevr.localphone`, and download `google-services.json` to `android/app/`.
2. That's all for the app: the build picks the file up by itself. For GitHub Actions, put its contents in the secret `GOOGLE_SERVICES_JSON`.
3. Server: create a service-account key (Firebase console > Project settings > Service accounts) and set `LOCALPHONE_FCM_SERVICE_ACCOUNT=/path/to/key.json`.

With neither of them, the app only rings while it is open.

## Sounds and icons
`node ../tools/gen-sounds.ts` and `node ../tools/gen-icons.ts` regenerate `assets/` (they're already generated).

## Building installers
- Windows (installer + zip + APK): `powershell -ExecutionPolicy Bypass -File ..\tools\build-app.ps1 -Url https://phone.example.org`
- Linux (tar.gz + AppImage + APK): `LOCALPHONE_URL=https://phone.example.org ../tools/build-app.sh`
- All of them on GitHub: push a tag like `v1.0.0`

The files end up in `dist/`.

## Screens
Phone (dialer, speed dial on long-press 2-9, video call), Contacts + Recents (Support pinned with a verified badge), Messages (groups, attachments, reactions, edit/delete, reply, typing, search, scheduled, pin/mute), Voicemail (playback speed, transcript, call back), Settings (DND + quiet hours, forwarding, ring time, recording, auto-reply, ringtone/volume/keypad tones, notify platforms, directory, number format, Home Assistant webhook, API tokens).

## Ads and credits (Android)

People earn credits by watching an ad on **Settings > Credits**. There are no other ads in the app.

**Try it first with practice ads:** put `LOCALPHONE_ADMOB_REWARDED_UNIT=test` in the server's `.env` and restart the server. These ads earn no money. Credits from them are removed when you switch to real ads.

**Real ads:**
1. Create an account at [admob.google.com](https://admob.google.com) and add an Android app. You get an **app id** like `ca-app-pub-123~456`.
2. Add an ad unit of the type **Rewarded**. You get an **ad unit id** like `ca-app-pub-123/789`.
3. In that ad unit, switch on **server-side verification** with this address: `https://YOUR-SERVER/api/ads/admob`
4. Under **Privacy & messaging**, create the message for European users (also needed for the UK).
5. On GitHub: Settings > Secrets and variables > Actions > **Variables**: add `ADMOB_APP_ID` with the app id. Build the app again.
6. In the server's `.env`: `LOCALPHONE_ADMOB_REWARDED_UNIT=` with the ad unit id. Restart the server.

**Never watch or tap your own real ads:** Google can close your account. Add your phone as a test device in AdMob, or use the practice ads.
