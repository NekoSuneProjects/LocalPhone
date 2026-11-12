// Push notifications (Android, Firebase Cloud Messaging) so calls ring and texts arrive while the app is closed.
// Needs android/app/google-services.json from your Firebase project (see app/README.md). Without it, push is skipped.
import 'dart:io' show Platform;
import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter_callkit_incoming/entities/entities.dart';
import 'package:flutter_callkit_incoming/flutter_callkit_incoming.dart';
import 'api.dart';

/// Runs in a background isolate when a push arrives and the app is closed.
@pragma('vm:entry-point')
Future<void> firebaseBackgroundHandler(RemoteMessage msg) async {
  await Firebase.initializeApp();
  if (msg.data['type'] == 'call.incoming') await showIncomingCallUi(msg.data);
}

/// Android full-screen incoming call UI (ConnectionService-style) via flutter_callkit_incoming.
Future<void> showIncomingCallUi(Map<String, dynamic> d) async {
  final params = CallKitParams(
    id: '${d['from']}-${DateTime.now().millisecondsSinceEpoch}',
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

  static Future<void> start(Api api) async {
    if (_started || !Platform.isAndroid) return;
    try {
      await Firebase.initializeApp();
    } catch (_) {
      return; // no google-services.json -> push disabled, the live event stream still works while open
    }
    _started = true;
    final fcm = FirebaseMessaging.instance;
    await fcm.requestPermission();
    FirebaseMessaging.onBackgroundMessage(firebaseBackgroundHandler);
    final token = await fcm.getToken();
    if (token != null) await api.registerPush(token, 'android');
    fcm.onTokenRefresh.listen((t) => api.registerPush(t, 'android'));
  }
}
