// Android: calls ring and texts arrive while the app is closed. Two ways, use either:
// - "Stay connected" (Settings): fully self-hosted, the app keeps its own connection to your server open (StayService.kt).
// - Firebase push (optional): needs android/app/google-services.json from your own Firebase project (see app/README.md).
import 'dart:io' show Platform;
import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart' show AppLifecycleState, WidgetsBinding;
import 'package:flutter_callkit_incoming/entities/entities.dart';
import 'package:flutter_callkit_incoming/flutter_callkit_incoming.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'api.dart';

/// Runs in a background isolate when a push arrives and the app is closed.
@pragma('vm:entry-point')
Future<void> firebaseBackgroundHandler(RemoteMessage msg) async {
  await Firebase.initializeApp();
  switch (msg.data['type']) {
    case 'call.incoming':
      await showIncomingCallUi(msg.data);
    case 'call.answered' || 'call.missed': // answered on another device, or the caller gave up
      await FlutterCallkitIncoming.endAllCalls();
  }
}

String _uuid(int seed) {
  final h = seed.toRadixString(16).padLeft(12, '0');
  return '00000000-0000-4000-8000-${h.substring(h.length - 12)}';
}

/// Android full-screen incoming call UI (ConnectionService-style) via flutter_callkit_incoming.
Future<void> showIncomingCallUi(Map<String, dynamic> d) async {
  final params = CallKitParams(
    id: _uuid(DateTime.now().millisecondsSinceEpoch),
    nameCaller: (d['fromName'] as String?)?.isNotEmpty == true ? d['fromName'] : (d['fromDisplay'] ?? 'LocalPhone'),
    appName: 'LocalPhone',
    handle: d['fromDisplay'] ?? d['from'] ?? '',
    type: 0, // audio
    duration: 30000,
    textAccept: 'Answer',
    textDecline: 'Decline',
    extra: Map<String, dynamic>.from(d),
    android: const AndroidParams(
      isCustomNotification: true,
      isShowLogo: false,
      ringtonePath: 'system_ringtone_default',
      backgroundColor: '#0f766e',
      actionColor: '#4CAF50',
      incomingCallNotificationChannelName: 'LocalPhone calls',
      isShowFullLockedScreen: true,
    ),
  );
  await FlutterCallkitIncoming.showCallkitIncoming(params);
}

class PushService {
  static const _android = MethodChannel('localphone/call');
  static bool _started = false;
  static bool _firebase = false;

  /// "Stay connected" is on: this phone rings without Firebase.
  static final stay = ValueNotifier(false);

  static Future<void> setStay(Api api, bool on) async {
    if (on) await _askPermissions();
    await _android.invokeMethod('staySet', {'on': on});
    stay.value = on;
    api.reconnectEvents(); // tells the server whether this phone can be woken
  }

  static bool get _inBackground => Platform.isAndroid && WidgetsBinding.instance.lifecycleState != AppLifecycleState.resumed;

  /// A call is coming in over our own connection while the app is not on screen.
  static Future<void> ring(Map<String, dynamic> data) async {
    if (!stay.value || _firebase || !_inBackground) return;
    await _android.invokeMethod('wake');
    await showIncomingCallUi(data);
  }

  /// A text, voicemail or missed call arrived over our own connection while the app is not on screen.
  static Future<void> notify(String title, String text) async {
    if (!stay.value || _firebase || !_inBackground) return;
    await _android.invokeMethod('notify', {'title': title, 'text': text});
  }
  static String? _token;
  static void Function()? _onAnswer;
  static void Function()? _onDecline;

  /// `onAnswer` / `onDecline`: the buttons on the lock-screen call UI.
  static Future<void> start(Api api, {required void Function() onAnswer, required void Function() onDecline}) async {
    if (!Platform.isAndroid) return;
    _onAnswer = onAnswer;
    _onDecline = onDecline;
    if (!_started) {
      _started = true;
      stay.value = await _android.invokeMethod<bool>('stayOn') ?? false;
      if (stay.value) api.reconnectEvents();
      try {
        await Firebase.initializeApp();
        _firebase = true;
      } catch (_) {} // no google-services.json: only "Stay connected" can ring a closed app
      // On from the start, so calls pop up while the app is closed. People can switch it off in Settings.
      final p = await SharedPreferences.getInstance();
      if (!_firebase && !stay.value && p.getBool('stayOffered') != true) {
        await p.setBool('stayOffered', true);
        await setStay(api, true).catchError((_) {});
      }
      FlutterCallkitIncoming.onEvent.listen((e) {
        if (e?.event == Event.actionCallAccept) _answered();
        if (e?.event == Event.actionCallDecline || e?.event == Event.actionCallEnded) _onDecline?.call();
      });
      if (_firebase) {
        FirebaseMessaging.onBackgroundMessage(firebaseBackgroundHandler);
        FirebaseMessaging.instance.onTokenRefresh.listen((t) {
          _token = t;
          if (api.token != null) api.registerPush(t, 'android').catchError((_) {});
        });
      }
      // Answer was tapped while the app was closed: that tap is what started us.
      final calls = await FlutterCallkitIncoming.activeCalls();
      if (calls is List && calls.any((c) => c is Map && (c['isAccepted'] == true || c['accepted'] == true))) _answered();
    }
    if (!_firebase) return;
    await _askPermissions();
    _token = await FirebaseMessaging.instance.getToken();
    if (_token != null) await api.registerPush(_token!, 'android');
  }

  static Future<void> _askPermissions() async {
    await FlutterCallkitIncoming.requestNotificationPermission({
      'title': 'Notifications',
      'rationaleMessagePermission': 'LocalPhone needs notifications to ring.',
      'postNotificationMessageRequired': 'Allow notifications for LocalPhone in your phone settings, so calls can ring.',
    });
    // Android 14+: ringing over the lock screen needs a settings switch. Ask once, not on every start.
    final p = await SharedPreferences.getInstance();
    if (p.getBool('fullScreenAsked') != true && await FlutterCallkitIncoming.canUseFullScreenIntent() == false) {
      await p.setBool('fullScreenAsked', true);
      await FlutterCallkitIncoming.requestFullIntentPermission();
    }
  }

  static void _answered() => _onAnswer?.call();

  /// The call is over: remove the ongoing-call notification (it keeps the microphone alive in the background until then).
  static Future<void> callEnded() async {
    if (_started) await FlutterCallkitIncoming.endAllCalls();
  }

  /// Stop pushing this account's calls and texts to this phone.
  static Future<void> stop(Api api) async {
    if (stay.value) {
      await setStay(api, false).catchError((_) {});
      await (await SharedPreferences.getInstance()).remove('stayOffered'); // on again at the next login
    }
    if (_token != null) await api.unregisterPush(_token!).catchError((_) {});
  }
}
