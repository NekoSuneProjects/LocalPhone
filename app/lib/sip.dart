// SIP/WebRTC calling through FreeSWITCH (sip_ua). Experimental: needs the FreeSWITCH server from /freeswitch.
import 'dart:convert';
import 'package:flutter/foundation.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:sip_ua/sip_ua.dart';
import 'package:flutter_webrtc/flutter_webrtc.dart' show Helper;

class SipService extends ChangeNotifier implements SipUaHelperListener {
  final SIPUAHelper helper = SIPUAHelper();
  RegistrationState registration = RegistrationState(state: RegistrationStateEnum.NONE);
  Call? current;
  CallStateEnum callState = CallStateEnum.NONE;
  String? lastError;

  SipService() {
    helper.addSipUaHelperListener(this);
  }

  bool get registered => registration.state == RegistrationStateEnum.REGISTERED;

  /// Save credentials from POST /api/sip/credentials (password is shown only once by the server).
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
    final s = UaSettings()
      ..transportType = TransportType.WS
      ..webSocketUrl = wss
      ..uri = 'sip:$user@$domain'
      ..authorizationUser = user
      ..password = pass
      ..displayName = displayName
      ..userAgent = 'LocalPhone/0.1'
      ..register = true
      ..iceServers = (jsonDecode(p.getString('sip.ice') ?? '[]') as List).map((e) => Map<String, String>.from(e as Map)).toList();
    await helper.start(s);
    return true;
  }

  Future<void> call(String e164Digits, {bool video = false}) async {
    await helper.call(e164Digits, voiceOnly: !video);
  }

  /// Second call that arrived while we were already on a call (call waiting).
  Call? waiting;
  /// Called when a new incoming call starts ringing (the UI opens the call screen).
  void Function(Call call, bool waiting)? onIncoming;

  static bool isIncoming(Call c) => c.direction.toString().toUpperCase().contains('INCOMING');
  String remoteOf(Call c) => c.remote_display_name?.isNotEmpty == true ? c.remote_display_name! : (c.remote_identity ?? 'Unknown');

  void answer({bool video = false}) => current?.answer(helper.buildCallOptions(!video));
  void hangup() => current?.hangup();
  void toggleMute(bool mute) => mute ? current?.mute(true, false) : current?.unmute(true, false);
  void hold(bool on) => on ? current?.hold() : current?.unhold();
  void dtmf(String tone) => current?.sendDTMF(tone);
  void speaker(bool on) => Helper.setSpeakerphoneOn(on);

  /// Blind transfer the current call to another LocalPhone number.
  void transfer(String e164Digits) => current?.refer(e164Digits);

  /// Call waiting: put the current call on hold and answer the waiting one.
  void swapToWaiting() {
    final w = waiting;
    if (w == null) return;
    current?.hold();
    final held = current;
    current = w;
    waiting = held;
    w.answer(helper.buildCallOptions(true));
    notifyListeners();
  }

  void declineWaiting() {
    waiting?.hangup();
    waiting = null;
    notifyListeners();
  }

  /// Merge (3-way): FreeSWITCH conference room unique to this pair of calls.
  void mergeToConference(String room) {
    current?.refer('*3$room');
    waiting?.refer('*3$room');
  }

  @override
  void callStateChanged(Call call, CallState state) {
    final ended = state.state == CallStateEnum.ENDED || state.state == CallStateEnum.FAILED;
    if (current != null && call.id != current!.id) {
      // Event for the other (waiting / held) call.
      if (state.state == CallStateEnum.CALL_INITIATION && isIncoming(call)) {
        waiting = call;
        onIncoming?.call(call, true);
      }
      if (ended && waiting?.id == call.id) waiting = null;
      notifyListeners();
      return;
    }
    current = call;
    callState = state.state;
    if (state.state == CallStateEnum.CALL_INITIATION && isIncoming(call)) onIncoming?.call(call, false);
    if (ended) {
      lastError = state.state == CallStateEnum.FAILED ? state.cause?.cause : null;
      current = waiting; // resume the held call, if any
      waiting = null;
      current?.unhold();
    }
    notifyListeners();
  }

  @override
  void registrationStateChanged(RegistrationState state) {
    registration = state;
    notifyListeners();
  }

  @override
  void transportStateChanged(TransportState state) => notifyListeners();
  @override
  void onNewMessage(SIPMessageRequest msg) {}
  @override
  void onNewNotify(Notify ntf) {}
  @override
  void onNewReinvite(ReInvite event) {}
}
