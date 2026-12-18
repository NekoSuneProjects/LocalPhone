// Push notifications (Android, Firebase Cloud Messaging) so calls ring and texts arrive while the app is closed.
// Needs android/app/google-services.json from your Firebase project (see app/README.md). Without it, push is skipped.
import 'dart:io' show Platform;
import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_messaging/firebase_messaging.dart';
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
  static bool _started = false;
  static String? _token;
  static void Function()? _onAnswer;
  static void Function()? _onDecline;

  /// `onAnswer` / `onDecline`: the buttons on the lock-screen call UI.
  static Future<void> start(Api api, {required void Function() onAnswer, required void Function() onDecline}) async {
    if (!Platform.isAndroid) return;
    _onAnswer = onAnswer;
    _onDecline = onDecline;
    if (!_started) {
      try {
        await Firebase.initializeApp();
      } catch (_) {
        return; // no google-services.json -> push disabled, the live event stream still works while open
      }
      _started = true;
      FirebaseMessaging.onBackgroundMessage(firebaseBackgroundHandler);
      FlutterCallkitIncoming.onEvent.listen((e) {
        if (e?.event == Event.actionCallAccept) _answered();
        if (e?.event == Event.actionCallDecline || e?.event == Event.actionCallEnded) _onDecline?.call();
      });
      FirebaseMessaging.instance.onTokenRefresh.listen((t) {
        _token = t;
        if (api.token != null) api.registerPush(t, 'android').catchError((_) {});
      });
      // Answer was tapped while the app was closed: that tap is what started us.
      final calls = await FlutterCallkitIncoming.activeCalls();
      if (calls is List && calls.any((c) => c is Map && (c['isAccepted'] == true || c['accepted'] == true))) _answered();
    }
    await FirebaseMessaging.instance.requestPermission();
    // Android 14+: ringing over the lock screen needs a settings switch. Ask once, not on every start.
    final p = await SharedPreferences.getInstance();
    if (p.getBool('fullScreenAsked') != true && await FlutterCallkitIncoming.canUseFullScreenIntent() == false) {
      await p.setBool('fullScreenAsked', true);
      await FlutterCallkitIncoming.requestFullIntentPermission();
    }
    _token = await FirebaseMessaging.instance.getToken();
    if (_token != null) await api.registerPush(_token!, 'android');
  }

  static void _answered() => _onAnswer?.call();

  /// The call is over: remove the ongoing-call notification (it keeps the microphone alive in the background until then).
  static Future<void> callEnded() async {
    if (_started) await FlutterCallkitIncoming.endAllCalls();
  }

  /// Stop pushing this account's calls and texts to this phone.
  static Future<void> stop(Api api) async {
    if (_token != null) await api.unregisterPush(_token!).catchError((_) {});
  }
}
