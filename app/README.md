# LocalPhone App (Flutter: Windows / Linux / Android)

> **Status:** written but **not compiled yet**, because Flutter wasn't installed on the machine where it was written. Run `flutter analyze` first and fix anything it reports, especially in `sip.dart`, since the `sip_ua` API changes between versions.

## First-time setup
```sh
cd app
flutter create . --platforms=windows,linux,android --project-name localphone   # generates platform folders, keeps lib/
flutter pub get
flutter analyze
flutter run -d windows     # or: -d linux, or an Android device
```

### Android permissions
Add these to `android/app/src/main/AndroidManifest.xml` (inside `<manifest>`):
```xml
<uses-permission android:name="android.permission.INTERNET"/>
<uses-permission android:name="android.permission.RECORD_AUDIO"/>
<uses-permission android:name="android.permission.MODIFY_AUDIO_SETTINGS"/>
<uses-permission android:name="android.permission.BLUETOOTH_CONNECT"/>
<uses-permission android:name="android.permission.POST_NOTIFICATIONS"/>
<uses-permission android:name="android.permission.ACCESS_FINE_LOCATION"/>  <!-- share location (RCS-style) -->
<queries><intent><action android:name="android.intent.action.DIAL"/></intent></queries>
```
For a dev server over plain `http://`, also add `android:usesCleartextTraffic="true"` to `<application>`. Don't do this for production.

### Linux
WebRTC needs `libgtk-3-dev libpulse-dev` (see the flutter_webrtc docs).

## What's in it
- Login / register: you get a random +1 or +44 number, and a first-launch "not a real phone" notice
- Dialer: emergency numbers show a warning, and Android gets an **Open phone dialer** button (it doesn't auto-call)
- Messages: threads, send texts, live updates through `/api/events`
- Settings:
  - your numbers and adding another one
  - **Set up calling** (SIP login for FreeSWITCH)
  - **Link Discord/Matrix/Stoat** (6-digit code)
- Calls: `sip_ua` over WSS to FreeSWITCH (mute, DTMF, hang up)

## Push notifications (Android)
1. Create a Firebase project, add an Android app with package `com.example.localphone` (or yours), and download `google-services.json` to `android/app/`.
2. Add the Google Services Gradle plugin (FlutterFire docs), or run `flutterfire configure`.
3. Server: create a service-account key (Firebase console > Project settings > Service accounts) and set `LOCALPHONE_FCM_SERVICE_ACCOUNT=/path/to/key.json`.
Without these, the app still works while it's open (live event stream); it just won't ring while closed.

## Sounds and icons
`node ../tools/gen-sounds.ts` and `node ../tools/gen-icons.ts` regenerate `assets/` (they're already generated).

## Building installers
- Windows (installer + APK): `powershell -File ..\tools\build-app.ps1`
- Linux (tar.gz + AppImage + APK): `../tools/build-app.sh`

## Screens
Phone (dialer, speed dial on long-press 2-9, video call), Contacts + Recents (Support pinned with a verified badge), Messages (groups, attachments, reactions, edit/delete, reply, typing, search, scheduled, pin/mute), Voicemail (playback speed, transcript, call back), Settings (DND + quiet hours, forwarding, ring time, recording, auto-reply, ringtone/volume/keypad tones, notify platforms, directory, number format, Home Assistant webhook, API tokens).
