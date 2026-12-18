// The calling login (SIP over WebSocket) against a small stand-in for FreeSWITCH.
import 'dart:async';
import 'dart:io';
import 'package:flutter_test/flutter_test.dart';
import 'package:localphone/sip.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// Answers REGISTER like FreeSWITCH 1.11: a challenge first, then every phone of this number as its own Contact line.
class FakeSwitch {
  late final HttpServer http;
  int logins = 0, logouts = 0, refuse = 0;
  Duration logoutDelay = Duration.zero;
  Future<void> start() async {
    http = await HttpServer.bind('127.0.0.1', 0);
    http.listen((r) async {
      final ws = await WebSocketTransformer.upgrade(r, protocolSelector: (_) => 'sip');
      ws.listen((d) => _message(ws, d is String ? d : String.fromCharCodes(d as List<int>)));
    });
  }

  Future<void> _message(WebSocket ws, String m) async {
    if (!m.startsWith('REGISTER')) return;
    String h(String n) => RegExp('^$n: (.*?)\r?\$', multiLine: true, caseSensitive: false).firstMatch(m)?.group(1) ?? '';
    String answer(String status, List<String> extra) =>
        ['SIP/2.0 $status', 'Via: ${h('Via')};rport=1;received=127.0.0.1', 'From: ${h('From')}', 'To: ${h('To')};tag=x1', 'Call-ID: ${h('Call-ID')}', 'CSeq: ${h('CSeq')}', ...extra, 'Content-Length: 0', '', ''].join('\r\n');
    if (h('Authorization').isEmpty) {
      return ws.add(answer('401 Unauthorized', ['WWW-Authenticate: Digest realm="lp.test", nonce="abc", algorithm=MD5, qop="auth"']));
    }
    if (h('Expires') == '0') {
      logouts++;
      await Future<void>.delayed(logoutDelay);
      if (ws.readyState == WebSocket.open) ws.add(answer('200 OK', const []));
      return;
    }
    if (refuse > 0) {
      refuse--;
      return ws.add(answer('403 Forbidden', const []));
    }
    logins++;
    final uri = RegExp('<(.*?)>').firstMatch(h('Contact'))!.group(1);
    ws.add(answer('200 OK', ['Contact: <sip:oldphone@left.invalid;transport=ws>;expires=312', 'Contact: <$uri>;expires=600', 'Date: Fri, 18 Dec 2026 16:00:00 GMT']));
  }
}

void main() {
  test('logs in next to an older phone, and stays logged in after a second login', () async {
    final fs = FakeSwitch();
    await fs.start();
    SharedPreferences.setMockInitialValues({
      'sip.username': '447700900123', 'sip.password': 'pw', 'sip.domain': 'lp.test', 'sip.wss': 'ws://127.0.0.1:${fs.http.port}/sip', 'sip.ice': '[]',
    });
    final sip = SipService();
    await sip.connect('Test');
    expect(await sip.waitRegistered(const Duration(seconds: 5)), true);

    // The old connection says goodbye late: that must not mark the new one as logged out.
    fs.logoutDelay = const Duration(milliseconds: 300);
    await sip.connect('Test');
    await Future<void>.delayed(const Duration(milliseconds: 100));
    expect(await sip.waitRegistered(const Duration(seconds: 5)), true);
    await Future<void>.delayed(const Duration(seconds: 3));
    expect(fs.logins, 2);
    expect(sip.registered, true);

    // Refused once: ready() logs in again instead of giving up.
    fs.refuse = 1;
    await sip.connect('Test');
    await Future<void>.delayed(const Duration(seconds: 1));
    expect(sip.registered, false);
    expect(await sip.ready(), true);
    await sip.disconnect();
    await fs.http.close(force: true);
  });
}
