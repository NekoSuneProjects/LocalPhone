// A real call between two copies of the calling engine on this PC, with screen sharing.
//   node integration_test/sip_relay.mjs     (in another window)
//   flutter test integration_test/video_call_test.dart -d windows     (or -d linux)
// With a real LocalPhone server and FreeSWITCH instead of the relay, add: --dart-define=LOCALPHONE_TEST_URL=http://127.0.0.1:8787
// (it creates two throwaway accounts there, so use a test server).
// Needs a microphone (both ends are muted at once). The camera is never opened; the shared picture stays on this PC.
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:flutter_webrtc/flutter_webrtc.dart';
import 'package:integration_test/integration_test.dart';
import 'package:localphone/api.dart';
import 'package:localphone/sip.dart';
import 'package:shared_preferences/shared_preferences.dart';

const server = String.fromEnvironment('LOCALPHONE_TEST_URL');

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  SharedPreferences.setMockInitialValues({}); // leave the real login on this PC alone

  testWidgets('voice call, then screen share on and off, hold, camera stays off', (t) async {
    await t.pumpWidget(const MaterialApp(home: Scaffold(body: Text('LocalPhone test window'))));
    Future<void> until(String what, bool Function() ok) async {
      for (var i = 0; i < 150 && !ok(); i++) {
        await t.pump(const Duration(milliseconds: 100));
        await Future.delayed(const Duration(milliseconds: 100));
      }
      expect(ok(), isTrue, reason: what);
    }

    final numbers = <String>[];
    final apis = <Api>[];
    Future<SipService> phone(String user) async {
      var login = <String, dynamic>{'username': user, 'password': 'x', 'domain': 'lp.test', 'wssUrl': 'ws://127.0.0.1:8798', 'iceServers': []};
      if (server.isNotEmpty) {
        final api = Api(server, null);
        await api.register('t${DateTime.now().microsecondsSinceEpoch}', 'password123', 'US');
        login = await api.sipCredentials();
        apis.add(api);
      }
      numbers.add(user = login['username']);
      await SipService.saveCredentials(login);
      final s = SipService();
      await s.connect(user);
      return s;
    }

    final a = await phone('12025550142'), b = await phone('12025550143');
    final told = <String>[];
    a.onVideo = (number, v) { told.add(v.name); b.remoteVideo(numbers[0], v != VideoSource.off); };
    await until('both registered', () => a.registered && b.registered);

    expect(await a.call(numbers[1]), isTrue);
    await until('b rings', () => b.current?.ringing == true);
    expect(b.current!.video, isFalse, reason: 'a voice call must not look like a video call');
    b.answer();
    await until('connected', () => a.current?.connectedAt != null && b.current?.connectedAt != null);
    a.toggleMute();
    b.toggleMute();
    await until('video line ready on both ends', () => a.current!.canVideo && b.current!.canVideo);
    expect(a.current!.sending, VideoSource.off);

    final view = RTCVideoRenderer();
    await view.initialize();
    await until('remote stream', () => b.current!.remote != null);
    view.srcObject = b.current!.remote;

    Future<void> share() async {
      final sources = await desktopCapturer.getSources(types: [SourceType.Screen]);
      await a.shareScreen(sources.first.id);
    }

    await share();
    expect(a.current!.sharing, isTrue);
    expect(b.current!.remoteVideo, isTrue);
    await until('b sees the picture', () => view.videoWidth > 0);
    debugPrint('PICTURE ${view.videoWidth} x ${view.videoHeight}');

    await a.stopVideo();
    expect(a.current!.sending, VideoSource.off);
    expect(b.current!.remoteVideo, isFalse);
    await share(); // and on again
    expect(a.current!.sharing, isTrue);

    // Hold and resume send the other phone a re-INVITE with a video line: its camera must stay off.
    a.hold(true);
    await t.pump(const Duration(seconds: 1));
    await Future.delayed(const Duration(seconds: 2));
    a.hold(false);
    await Future.delayed(const Duration(seconds: 2));
    final sender = await b.current!.call.peerConnection!.getSenders();
    expect(sender.where((s) => s.track?.kind == 'video'), isEmpty, reason: 'the camera must never start by itself');
    expect(a.current!.canVideo && b.current!.canVideo, isTrue);
    expect(told, ['screen', 'off', 'screen', 'off', 'screen']);

    // The call still works after that: a picture sent the other way arrives too.
    final back = RTCVideoRenderer();
    await back.initialize();
    back.srcObject = a.current!.remote;
    await b.shareScreen((await desktopCapturer.getSources(types: [SourceType.Screen])).first.id);
    await until('a sees the picture', () => back.videoWidth > 0);
    back.srcObject = null;
    await back.dispose();

    view.srcObject = null;
    await view.dispose();
    a.hangup();
    await until('call ended on both ends', () => a.current == null && b.current == null);

    // The other direction, declined.
    expect(await b.call(numbers[0]), isTrue);
    await until('a rings', () => a.current?.ringing == true);
    a.hangup();
    if (server.isEmpty) return until('declined', () => a.current == null && b.current == null);

    // Real server: a declined caller gets voicemail, the echo test answers, and 911 is warned about and hung up.
    await until('voicemail answers', () => a.current == null && b.current?.connectedAt != null);
    b.toggleMute();
    await Future.delayed(const Duration(seconds: 25)); // greeting, beep, a few seconds of silence as the message
    b.hangup();
    await until('voicemail ended', () => b.current == null);
    expect(await a.call('12025550101'), isTrue);
    await until('echo test answers', () => a.current?.connectedAt != null);
    a.toggleMute();
    a.hangup();
    await until('echo test ended', () => a.current == null);
    final message = await apis[0].voicemails();
    expect(message, hasLength(1), reason: 'the message reached the voicemail box');

    expect(await a.call('911'), isTrue);
    await until('911 is answered with a warning', () => a.current?.connectedAt != null);
    a.toggleMute();
    await until('911 is hung up by the server', () => a.current == null);
  });
}
