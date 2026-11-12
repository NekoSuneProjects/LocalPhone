import 'dart:async';
import 'dart:convert';
import 'package:http/http.dart' as http;
import 'package:shared_preferences/shared_preferences.dart';

class ApiException implements Exception {
  final int status;
  final String message;
  final Map<String, dynamic> data;
  ApiException(this.status, this.message, this.data);
  bool get isEmergency => data['kind'] == 'emergency';
  @override
  String toString() => message;
}

class LpNumber {
  final String e164;
  final String display;
  final String local;
  final String flag;
  final bool primary;
  LpNumber(this.e164, this.display, this.local, this.flag, this.primary);
  factory LpNumber.fromJson(Map<String, dynamic> j) =>
      LpNumber(j['e164'], j['display'], j['local'] ?? j['display'], j['flag'] ?? '', j['primary'] == true);
}

class LpUser {
  final int id;
  final String username;
  final String displayName;
  final String country;
  final String role;
  final List<LpNumber> numbers;
  LpUser(this.id, this.username, this.displayName, this.country, this.role, this.numbers);
  factory LpUser.fromJson(Map<String, dynamic> j) => LpUser(j['id'], j['username'], j['displayName'], j['country'], j['role'],
      (j['numbers'] as List).map((n) => LpNumber.fromJson(n)).toList());
  LpNumber? get primary => numbers.isEmpty ? null : numbers.first;
}

/// What the server decided about a dialed number (see server /api/dial/check).
class DialResult {
  final String kind; // internal | support | echo | voicemail | emergency | invalid
  final String? e164;
  final String? display;
  final String? name;
  final String? message;
  DialResult(this.kind, this.e164, this.display, this.name, this.message);
  factory DialResult.fromJson(Map<String, dynamic> j) => DialResult(j['kind'], j['e164'], j['display'], j['name'], j['message']);
  bool get canCall => kind == 'internal' || kind == 'support' || kind == 'echo' || kind == 'voicemail';
}

class Api {
  String baseUrl;
  String? token;
  LpUser? me;

  Api(this.baseUrl, this.token);

  static Future<Api> load() async {
    final p = await SharedPreferences.getInstance();
    return Api(p.getString('baseUrl') ?? 'http://localhost:8787', p.getString('token'));
  }

  Future<void> _save() async {
    final p = await SharedPreferences.getInstance();
    await p.setString('baseUrl', baseUrl);
    if (token == null) {
      await p.remove('token');
    } else {
      await p.setString('token', token!);
    }
  }

  Map<String, String> get _headers => {
        'content-type': 'application/json',
        if (token != null) 'authorization': 'Bearer $token',
      };

  Future<Map<String, dynamic>> _req(String method, String path, [Object? body]) async {
    final uri = Uri.parse('$baseUrl$path');
    final res = switch (method) {
      'GET' => await http.get(uri, headers: _headers),
      _ => await http.post(uri, headers: _headers, body: jsonEncode(body ?? {})),
    };
    final data = res.body.isEmpty ? <String, dynamic>{} : jsonDecode(res.body) as Map<String, dynamic>;
    if (res.statusCode >= 400) throw ApiException(res.statusCode, data['error'] ?? 'Error ${res.statusCode}', data);
    return data;
  }

  Future<LpUser> register(String username, String password, String country) async {
    final r = await _req('POST', '/api/register', {'username': username, 'password': password, 'country': country});
    token = r['token'];
    await _save();
    return me = LpUser.fromJson(r['user']);
  }

  Future<LpUser> login(String username, String password) async {
    final r = await _req('POST', '/api/login', {'username': username, 'password': password});
    token = r['token'];
    await _save();
    return me = LpUser.fromJson(r['user']);
  }

  Future<void> logout() async {
    token = null;
    me = null;
    await _save();
  }

  Future<void> setServer(String url) async {
    baseUrl = url.replaceAll(RegExp(r'/$'), '');
    await _save();
  }

  Future<LpUser> refreshMe() async => me = LpUser.fromJson(await _req('GET', '/api/me'));
  Future<Map<String, dynamic>> plans() => _req('GET', '/api/plans');
  Future<DialResult> dialCheck(String input) async => DialResult.fromJson(await _req('POST', '/api/dial/check', {'input': input}));

  Future<Map<String, dynamic>> sendText(String to, String body) => _req('POST', '/api/messages', {'to': to, 'body': body});
  Future<List<Map<String, dynamic>>> messages({String? withNumber}) async {
    final q = withNumber == null ? '' : '?with=${Uri.encodeQueryComponent(withNumber)}';
    final r = await _req('GET', '/api/messages$q');
    return (r['messages'] as List).cast<Map<String, dynamic>>();
  }

  Future<String> linkCode() async => (await _req('POST', '/api/link/code'))['code'];
  Future<List<Map<String, dynamic>>> linked() async => ((await _req('GET', '/api/linked'))['linked'] as List).cast();
  Future<Map<String, dynamic>> sipCredentials([String? e164]) => _req('POST', '/api/sip/credentials', {if (e164 != null) 'e164': e164});
  Future<List<Map<String, dynamic>>> suggestNumbers() async => ((await _req('GET', '/api/numbers/suggest'))['numbers'] as List).cast();
  Future<void> claimNumber(String e164) => _req('POST', '/api/numbers/claim', {'e164': e164});

  // ---- voicemail / calls / contacts ----
  Future<List<Map<String, dynamic>>> voicemails() async => ((await _req('GET', '/api/voicemail'))['voicemails'] as List).cast();
  Future<void> voicemailHeard(int id) => _req('POST', '/api/voicemail/$id/heard');
  Future<void> voicemailDelete(int id) => _req('POST', '/api/voicemail/$id/delete');
  /// Streamable URL (the server accepts ?token= for media players that can't send headers).
  String voicemailAudioUrl(int id) => '$baseUrl/api/voicemail/$id/audio?token=${Uri.encodeQueryComponent(token ?? '')}';
  Future<List<Map<String, dynamic>>> calls() async => ((await _req('GET', '/api/calls'))['calls'] as List).cast();
  Future<List<Map<String, dynamic>>> contacts() async => ((await _req('GET', '/api/contacts'))['contacts'] as List).cast();
  Future<void> saveContact(String number, String name, {bool favorite = false, int? speedDial}) =>
      _req('POST', '/api/contacts', {'number': number, 'name': name, 'favorite': favorite, 'speedDial': speedDial});
  Future<void> removeContact(String e164) => _req('POST', '/api/contacts/remove', {'e164': e164});
  Future<Map<String, dynamic>> clickToCall(String to) => _req('POST', '/api/calls/click-to-call', {'to': to});

  // ---- settings / safety ----
  Future<Map<String, dynamic>> settings() => _req('GET', '/api/settings');
  Future<Map<String, dynamic>> saveSettings(Map<String, dynamic> patch) => _req('POST', '/api/settings', patch);
  Future<void> block(String number) => _req('POST', '/api/blocks', {'number': number});
  Future<void> report(String number, String reason) => _req('POST', '/api/reports', {'number': number, 'reason': reason});

  // ---- groups / MMS / message extras ----
  Future<List<Map<String, dynamic>>> groups() async => ((await _req('GET', '/api/groups'))['groups'] as List).cast();
  Future<Map<String, dynamic>> createGroup(String name, List<String> members) => _req('POST', '/api/groups', {'name': name, 'members': members});
  Future<List<Map<String, dynamic>>> groupMessages(int id) async => ((await _req('GET', '/api/messages?group=$id'))['messages'] as List).cast();
  Future<Map<String, dynamic>> sendGroupText(int group, String body, {List<String>? media}) =>
      _req('POST', '/api/messages', {'group': group, 'body': body, if (media != null) 'media': media});
  Future<Map<String, dynamic>> sendTextWith(String to, String body, {List<String>? media, int? replyTo, Map<String, dynamic>? rich}) =>
      _req('POST', '/api/messages', {'to': to, 'body': body, if (media != null) 'media': media, if (replyTo != null) 'replyTo': replyTo, if (rich != null) 'rich': rich});
  Future<Map<String, dynamic>> sendGroupRich(int group, String body, {List<String>? media, Map<String, dynamic>? rich}) =>
      _req('POST', '/api/messages', {'group': group, 'body': body, if (media != null) 'media': media, if (rich != null) 'rich': rich});
  Future<void> markRead(int id) => _req('POST', '/api/messages/$id/read');
  Future<void> react(int id, String emoji) => _req('POST', '/api/messages/$id/react', {'emoji': emoji});
  Future<void> deleteMessage(int id) => _req('POST', '/api/messages/$id/delete');
  Future<void> editMessage(int id, String body) => _req('POST', '/api/messages/$id/edit', {'body': body});
  Future<void> typing(String to) => _req('POST', '/api/typing', {'to': to});
  Future<List<Map<String, dynamic>>> search(String q) async =>
      ((await _req('GET', '/api/messages/search?q=${Uri.encodeQueryComponent(q)}'))['messages'] as List).cast();
  Future<void> schedule(String to, String body, DateTime at) => _req('POST', '/api/messages/schedule', {'to': to, 'body': body, 'sendAt': at.millisecondsSinceEpoch});
  Future<void> threadSettings(String peer, {bool? pinned, bool? archived, int? mutedUntil}) =>
      _req('POST', '/api/threads', {'peer': peer, if (pinned != null) 'pinned': pinned, if (archived != null) 'archived': archived, if (mutedUntil != null) 'mutedUntil': mutedUntil});
  String mediaUrl(String id) => '$baseUrl/api/media/$id?token=${Uri.encodeQueryComponent(token ?? '')}';

  /// Upload a photo/video/file for MMS. Returns the media id.
  Future<String> uploadMedia(List<int> bytes, String mime, String name) async {
    final res = await http.post(Uri.parse('$baseUrl/api/media?name=${Uri.encodeQueryComponent(name)}'),
        headers: {'content-type': mime, if (token != null) 'authorization': 'Bearer $token'}, body: bytes);
    final data = jsonDecode(res.body) as Map<String, dynamic>;
    if (res.statusCode >= 400) throw ApiException(res.statusCode, data['error'] ?? 'Upload failed', data);
    return data['id'] as String;
  }

  Future<Map<String, dynamic>> createApiToken(String name) => _req('POST', '/api/tokens', {'name': name});
  Future<void> registerPush(String pushToken, String platform) => _req('POST', '/api/push/register', {'token': pushToken, 'platform': platform});

  /// Live events (new texts, voicemail, missed calls). Reconnects automatically.
  Stream<Map<String, dynamic>> events() async* {
    while (token != null) {
      final client = http.Client();
      try {
        final req = http.Request('GET', Uri.parse('$baseUrl/api/events?token=${Uri.encodeQueryComponent(token!)}'));
        final res = await client.send(req);
        if (res.statusCode != 200) throw Exception('events ${res.statusCode}');
        var buf = '';
        await for (final chunk in res.stream.transform(utf8.decoder)) {
          buf += chunk;
          int i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            final block = buf.substring(0, i);
            buf = buf.substring(i + 2);
            final data = block.split('\n').where((l) => l.startsWith('data: ')).map((l) => l.substring(6)).join('\n');
            if (data.isNotEmpty) yield jsonDecode(data) as Map<String, dynamic>;
          }
        }
      } catch (_) {
        // fall through to retry
      } finally {
        client.close();
      }
      await Future.delayed(const Duration(seconds: 5));
    }
  }
}
