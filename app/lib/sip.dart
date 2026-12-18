// SIP/WebRTC calling through FreeSWITCH (sip_ua). Needs the FreeSWITCH server from /freeswitch.
import 'dart:async';
import 'dart:convert';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_webrtc/flutter_webrtc.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:sip_ua/sip_ua.dart';

/// What we are sending as video. Every call has a video line from the start, so this can change at any moment.
enum VideoSource { off, camera, screen }

/// One call and everything the UI shows about it.
class CallInfo {
  final Call call;
  final bool incoming;
  final String number;
  String title;

  /// It was started (or answered) as a video call.
  bool video;
  DateTime? connectedAt;
  bool held = false;
  bool muted = false;
  VideoSource sending = VideoSource.off;

  /// Where our camera or screen goes. Null = the other side can't do video (e.g. a desk phone).
  RTCRtpSender? videoSender;
  MediaStream? videoStream;

  /// The other side's camera or screen: true/false once their app told us, null = unknown.
  bool? remoteVideo;
  MediaStream? local;
  MediaStream? remote;
  CallInfo(this.call, {required this.incoming, required this.number, required this.title, required this.video});

  bool get ringing => incoming && connectedAt == null;
  bool get sharing => sending == VideoSource.screen;
  bool get canVideo => videoSender != null && connectedAt != null;
}

/// What sip_ua needs to ask the server to join two existing calls (attended transfer).
class _Replaces {
  // Field names are fixed by sip_ua.
  // ignore: non_constant_identifier_names
  final String call_id, to_tag, from_tag;
  _Replaces(this.call_id, this.to_tag, this.from_tag);
}

class SipService extends ChangeNotifier implements SipUaHelperListener {
  final SIPUAHelper helper = SIPUAHelper();
  RegistrationState registration = RegistrationState(state: RegistrationStateEnum.NONE);

  /// The call on screen, and a second one that is ringing (call waiting) or on hold.
  CallInfo? current;
  CallInfo? other;

  /// Why the last call failed (a SIP status code), for the busy / not-in-service sounds.
  int? lastFailure;
  bool _speaker = false;
  bool get speakerOn => _speaker;

  String? _nextTitle;
  DateTime? _autoAnswerUntil;
  MediaStream? _nextLocal;
  bool _nextVideo = false;
  bool _videoBusy = false;

  /// Called when our camera or screen goes on or off, to tell the other side's app.
  void Function(String number, VideoSource video)? onVideo;

  /// Called with a message when the camera of a video call could not start (the call goes on with sound).
  void Function(String message)? onNotice;

  /// Android: the "ongoing call" notification that keeps microphone, camera and screen working in the background.
  static const _android = MethodChannel('localphone/call');
  bool _service = false;

  SipService() {
    helper.addSipUaHelperListener(this);
  }

  bool get registered => registration.state == RegistrationStateEnum.REGISTERED;

  /// Save credentials from POST /api/sip/credentials.
  static Future<void> saveCredentials(Map<String, dynamic> c) async {
    final p = await SharedPreferences.getInstance();
    await p.setString('sip.username', c['username']);
    await p.setString('sip.password', c['password']);
    await p.setString('sip.domain', c['domain']);
    await p.setString('sip.wss', c['wssUrl']);
    await p.setString('sip.ice', jsonEncode(c['iceServers'] ?? []));
  }

  Future<bool> connect(String displayName) async {
    final p = await SharedPreferences.getInstance();
    final user = p.getString('sip.username');
    final pass = p.getString('sip.password');
    final domain = p.getString('sip.domain');
    final wss = p.getString('sip.wss');
    if (user == null || pass == null || domain == null || wss == null) return false;
    _name = displayName;
    final s = UaSettings()
      ..transportType = TransportType.WS
      ..webSocketUrl = wss
      ..uri = 'sip:$user@$domain'
      ..authorizationUser = user
      ..password = pass
      ..displayName = displayName
      ..userAgent = 'LocalPhone'
      ..dtmfMode = DtmfMode.RFC2833
      ..register = true
      ..iceServers = (jsonDecode(p.getString('sip.ice') ?? '[]') as List).map((e) => Map<String, String>.from(e as Map)).toList();
    await helper.start(s);
    return true;
  }

  /// Log this device out of calling (used on log out, so the next user doesn't get these calls).
  Future<void> disconnect() async {
    _name = null;
    _retry?.cancel();
    current?.call.hangup();
    other?.call.hangup();
    if (registration.state != RegistrationStateEnum.NONE) helper.stop();
    registration = RegistrationState(state: RegistrationStateEnum.NONE);
    final p = await SharedPreferences.getInstance();
    for (final k in ['username', 'password', 'domain', 'wss', 'ice']) {
      await p.remove('sip.$k');
    }
    notifyListeners();
  }

  DateTime _loginAt = DateTime.now();
  String? _name;

  /// Called while the phone sleeps, when timers don't run: renew the calling login before the server forgets it (10 minutes).
  void stayRegistered() {
    final age = DateTime.now().difference(_loginAt);
    if (_name == null || current != null || age < Duration(minutes: registered ? 4 : 1)) return;
    _loginAt = DateTime.now();
    if (registered) {
      helper.register();
    } else {
      unawaited(connect(_name!).catchError((_) => false));
    }
  }

  /// Before a call: are we logged in for calls? If not, log in again now and wait a moment.
  Future<bool> ready() async {
    if (registered) return true;
    if (_name == null || current != null) return registered;
    if (registration.state != RegistrationStateEnum.NONE || DateTime.now().difference(_loginAt) > const Duration(seconds: 5)) await _again();
    return waitRegistered(const Duration(seconds: 8));
  }

  Timer? _retry;
  Future<void> _again() async {
    _loginAt = DateTime.now();
    try {
      await connect(_name!);
    } catch (e) {
      debugPrint('SIP login: $e');
    }
  }

  Future<bool> waitRegistered([Duration max = const Duration(seconds: 12)]) async {
    final end = DateTime.now().add(max);
    while (!registered && DateTime.now().isBefore(end)) {
      await Future.delayed(const Duration(milliseconds: 200));
    }
    return registered;
  }

  /// Start a call. While on a call this adds a second one: the first is put on hold.
  Future<bool> call(String target, {bool video = false, String? title}) async {
    if (other != null) return false;
    final c = current;
    if (c != null) {
      if (c.connectedAt == null) return false;
      hold(true);
    }
    lastFailure = null;
    _nextTitle = title;
    _nextVideo = video;
    var ok = false;
    try {
      final mic = _nextLocal = await _microphone();
      ok = await helper.call(target, voiceOnly: true, mediaStream: mic, headers: [if (video) 'X-LP-Video: 1'], customOptions: {
        'rtcOfferConstraints': _withVideoLine(mic),
      });
      if (!ok) _free(mic);
    } finally {
      if (!ok && c != null) hold(false);
    }
    return ok;
  }

  static Future<MediaStream> _microphone() async {
    try {
      return await navigator.mediaDevices.getUserMedia({'audio': true, 'video': false});
    } catch (_) {
      throw 'LocalPhone needs a microphone. Connect one, or allow access in your system settings.';
    }
  }

  static void _free(MediaStream? m) {
    for (final t in m?.getTracks() ?? const <MediaStreamTrack>[]) {
      t.stop();
    }
    m?.dispose();
  }

  /// Offer/answer settings that keep a two-way video line in the call without sending a picture yet.
  /// Camera and screen are then switched with replaceTrack, so the server never has to renegotiate.
  Map<String, dynamic> _withVideoLine(MediaStream mic) => {
        'mandatory': <String, dynamic>{'OfferToReceiveAudio': true, 'OfferToReceiveVideo': true},
        'optional': <dynamic>[],
        'offerModifiers': <Future<RTCSessionDescription> Function(RTCSessionDescription)>[
          (desc) async {
            final c = [current, other].where((x) => x?.local == mic).firstOrNull;
            final pc = c?.call.peerConnection;
            if (c == null || pc == null) return desc;
            try {
              final line = (await pc.getTransceivers()).where((t) => t.receiver.track?.kind == 'video').firstOrNull;
              if (line == null) return desc; // the other side has no video
              await line.setDirection(TransceiverDirection.SendRecv);
              try {
                await line.sender.setStreams([mic]);
              } catch (_) {} // only groups sound and picture together
              final plain = <String, dynamic>{
                'mandatory': <String, dynamic>{'OfferToReceiveAudio': true, 'OfferToReceiveVideo': true},
                'optional': <dynamic>[],
              };
              final out = desc.type == 'offer' ? await pc.createOffer(plain) : await pc.createAnswer(plain);
              c.videoSender = line.sender;
              if (c.video) unawaited(startCamera(c).catchError((e) => onNotice?.call('$e')));
              return out;
            } catch (e) {
              debugPrint('No video line: $e');
              return desc;
            }
          }
        ],
      };

  /// The user already tapped Answer on the lock screen: accept the call as soon as it arrives.
  void autoAnswer() => _autoAnswerUntil = DateTime.now().add(const Duration(seconds: 15));

  void answer({bool video = false}) {
    final c = current;
    if (c != null) _accept(c, video);
  }

  Future<void> _accept(CallInfo c, bool video) async {
    if (c.local != null) return; // already answering
    c.video = video;
    try {
      final mic = await _microphone();
      if (c != current && c != other) return _free(mic); // the caller gave up meanwhile
      c.local = mic;
      c.call.answer({...helper.buildCallOptions(true), 'rtcAnswerConstraints': _withVideoLine(mic)}, mediaStream: mic);
    } catch (e) {
      onNotice?.call('$e');
      c.call.hangup({'status_code': 480});
    }
  }

  void hangup() => current?.call.hangup();

  void toggleMute() {
    final c = current;
    if (c == null) return;
    c.muted = !c.muted;
    c.muted ? c.call.mute(true, false) : c.call.unmute(true, false);
    notifyListeners();
  }

  void hold(bool on) {
    final c = current;
    if (c == null || c.held == on) return;
    c.held = on;
    on ? c.call.hold() : c.call.unhold();
    for (final t in c.videoStream?.getVideoTracks() ?? const <MediaStreamTrack>[]) {
      t.enabled = !on;
    }
    _tell(c);
    notifyListeners();
  }

  /// Keypad tones. Not through call.sendDTMF: on Windows and Linux its tones never reach the call (it asks for a sender without an id).
  void dtmf(String tone) {
    final pc = current?.call.peerConnection;
    if (pc == null) return;
    // One after another: a new tone would cut off the one before it.
    _tones = _tones.then((_) async {
      try {
        final mic = (await pc.getSenders()).where((s) => s.track?.kind == 'audio').firstOrNull;
        if (mic == null) return;
        await mic.dtmfSender.insertDTMF(tone, duration: 120, interToneGap: 70);
        await Future<void>.delayed(const Duration(milliseconds: 200));
      } catch (e) {
        debugPrint('Keypad tone: $e');
      }
    });
  }

  Future<void> _tones = Future<void>.value();

  void speaker(bool on) {
    _speaker = on;
    if (!kIsWeb && defaultTargetPlatform == TargetPlatform.android) Helper.setSpeakerphoneOn(on);
    notifyListeners();
  }

  /// Blind transfer: hand the current call to another LocalPhone number and leave.
  void transfer(String target) => current?.call.refer(target);

  /// Attended transfer: we talked to the second person first, now connect both and leave.
  void completeTransfer() {
    final consult = current, first = other;
    if (consult == null || first == null || consult.connectedAt == null) return;
    final s = consult.call.session;
    final callId = s.request?.call_id as String?;
    if (consult.incoming || callId == null || s.to_tag == null || s.from_tag == null) {
      first.call.refer(consult.number); // can't join dialogs: fall back to a normal transfer
      return;
    }
    first.call.session.refer(consult.number, {'replaces': _Replaces(callId, s.to_tag!, s.from_tag!)});
  }

  bool get canCompleteTransfer => current?.connectedAt != null && other?.connectedAt != null;

  /// 3-way call: move both people, then ourselves, into a private conference room.
  Future<void> merge(String room) async {
    final a = current, b = other;
    if (a == null || b == null || !canCompleteTransfer) return;
    a.call.refer('*3$room');
    b.call.refer('*3$room');
    for (var i = 0; i < 50 && (current != null || other != null); i++) {
      await Future.delayed(const Duration(milliseconds: 100));
    }
    current?.call.hangup();
    other?.call.hangup();
    await Future.delayed(const Duration(milliseconds: 300));
    await call('*3$room', title: 'Conference: ${a.title} + ${b.title}');
  }

  /// Switch between two calls, or answer the waiting one (the current call goes on hold).
  void swap() {
    final next = other;
    if (next == null) return;
    hold(true);
    other = current;
    current = next;
    if (next.ringing) {
      _accept(next, false);
    } else {
      hold(false);
    }
    notifyListeners();
  }

  void declineWaiting() => other?.call.hangup();

  // ---- video ----
  Future<void> switchCamera() async {
    final c = current;
    final t = c?.sending == VideoSource.camera ? c?.videoStream?.getVideoTracks().firstOrNull : null;
    if (t != null) await Helper.switchCamera(t);
  }

  Future<void> startCamera([CallInfo? which]) => _send(which, VideoSource.camera, () async {
        try {
          return await navigator.mediaDevices.getUserMedia({
            'audio': false,
            'video': {
              'mandatory': {'minWidth': '640', 'minHeight': '480', 'minFrameRate': '30'},
              'facingMode': 'user',
              'optional': [],
            },
          });
        } catch (_) {
          throw 'The camera could not start. Check that it is connected and that LocalPhone may use it.';
        }
      });

  /// Share a screen or window (`sourceId` from desktopCapturer; not used on Android, where the system asks).
  Future<void> shareScreen([String? sourceId]) => _send(null, VideoSource.screen, () async {
        if (_isAndroid) {
          if (!await Helper.requestCapturePermission()) return null; // the user said no
          if (!await _keepAlive(screen: true)) throw 'Android did not allow screen sharing.';
        }
        return navigator.mediaDevices.getDisplayMedia({
          'audio': false,
          'video': sourceId == null ? true : {'deviceId': {'exact': sourceId}, 'mandatory': {'frameRate': 15.0}},
        });
      });

  Future<void> stopVideo() => _send(null, VideoSource.off, () async => null);

  Future<void> _send(CallInfo? which, VideoSource what, Future<MediaStream?> Function() open) async {
    final c = which ?? current;
    if (c == null || _videoBusy) return;
    final sender = c.videoSender;
    if (sender == null) throw 'The other phone does not support video.';
    _videoBusy = true;
    MediaStream? next;
    try {
      next = await open();
      if (next == null && what != VideoSource.off) return; // cancelled
      if (c != current && c != other) return _free(next); // the call ended while the camera was starting
      await sender.replaceTrack(next?.getVideoTracks().firstOrNull);
      final old = c.videoStream;
      c.videoStream = next;
      c.sending = what;
      _free(old);
      _tell(c);
    } catch (_) {
      _free(next);
      rethrow;
    } finally {
      _videoBusy = false;
      await _keepAlive();
      notifyListeners();
    }
  }

  void _tell(CallInfo c) {
    if (c.connectedAt != null) onVideo?.call(c.number, c.held ? VideoSource.off : c.sending);
  }

  /// The other side's app says its camera or screen went on or off.
  void remoteVideo(String number, bool on) {
    for (final c in [current, other]) {
      if (c != null && c.number == number) c.remoteVideo = on;
    }
    notifyListeners();
  }

  bool get _isAndroid => !kIsWeb && defaultTargetPlatform == TargetPlatform.android;

  /// Keep the Android notification in step with what the call uses. Returns false if Android refused.
  Future<bool> _keepAlive({bool screen = false}) async {
    if (!_isAndroid) return true;
    final calls = [current, other].nonNulls.where((c) => c.connectedAt != null);
    try {
      if (calls.isEmpty && !screen) {
        if (_service) await _android.invokeMethod('stop');
        _service = false;
        return true;
      }
      return _service = await _android.invokeMethod<bool>('update', {
            'camera': calls.any((c) => c.sending == VideoSource.camera),
            'screen': screen || calls.any((c) => c.sharing),
          }) ?? false;
    } catch (e) {
      debugPrint('Call notification: $e');
      return false;
    }
  }

  @override
  void callStateChanged(Call call, CallState state) {
    if (state.state == CallStateEnum.CALL_INITIATION) return _added(call);
    final c = current?.call.id == call.id ? current : (other?.call.id == call.id ? other : null);
    if (c == null) return;
    switch (state.state) {
      case CallStateEnum.ACCEPTED || CallStateEnum.CONFIRMED:
        if (c.connectedAt == null) {
          c.connectedAt = DateTime.now();
          unawaited(_keepAlive());
          if (c.sending != VideoSource.off) _tell(c);
        }
      case CallStateEnum.STREAM:
        if (state.originator == 'remote') c.remote = state.stream;
      case CallStateEnum.ENDED || CallStateEnum.FAILED:
        _removed(c, state);
      default:
    }
    notifyListeners();
  }

  void _added(Call call) {
    final incoming = call.direction == 'INCOMING';
    if (incoming && current != null && other != null) {
      call.hangup({'status_code': 486}); // already two calls
      return;
    }
    final number = (call.remote_identity ?? '').replaceFirst('+', ''); // FreeSWITCH sends callers as +1202...
    final name = call.remote_display_name ?? '';
    final info = CallInfo(call, incoming: incoming, number: number, video: incoming ? call.session.request?.getHeader('X-LP-Video') == '1' : _nextVideo,
        title: (incoming ? null : _nextTitle) ?? (name.isNotEmpty ? name : (number.isEmpty ? 'Unknown' : number)));
    if (!incoming) {
      info.local = _nextLocal;
      _nextLocal = null;
    }
    if (current == null) {
      current = info;
    } else if (incoming) {
      other = info; // call waiting
    } else {
      other = current;
      current = info; // second outgoing call
    }
    final auto = _autoAnswerUntil;
    if (incoming && current == info && auto != null && DateTime.now().isBefore(auto)) {
      _autoAnswerUntil = null;
      answer();
    }
    notifyListeners();
  }

  void _removed(CallInfo c, CallState state) {
    _free(c.videoStream);
    _free(c.local);
    c.videoStream = c.local = null;
    c.sending = VideoSource.off;
    if (c == other) {
      other = null;
      unawaited(_keepAlive());
      return;
    }
    lastFailure = c.connectedAt == null && !c.incoming ? state.cause?.status_code : null;
    current = other;
    other = null;
    if (current != null && current!.held) hold(false); // back to the first call
    if (current == null) _speaker = false;
    unawaited(_keepAlive());
  }

  @override
  void registrationStateChanged(RegistrationState state) {
    registration = state;
    if (registered) _loginAt = DateTime.now();
    // A refused or unanswered login is not repeated by the SIP stack (a lost connection is).
    _retry?.cancel();
    if (state.state == RegistrationStateEnum.REGISTRATION_FAILED) {
      _retry = Timer(const Duration(seconds: 20), () {
        if (!registered && _name != null && current == null) unawaited(_again());
      });
    }
    notifyListeners();
  }

  @override
  void transportStateChanged(TransportState state) => notifyListeners();
  @override
  void onNewMessage(SIPMessageRequest msg) {}
  @override
  void onNewNotify(Notify ntf) {}

  /// The other side turned video on or changed media: accept, keeping our own current mode.
  @override
  void onNewReinvite(ReInvite event) => event.accept?.call({});
}
