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
  final int newNumberAfter; // when the number can be swapped for a new one
  LpUser(this.id, this.username, this.displayName, this.country, this.role, this.numbers, [this.newNumberAfter = 0, this.canChooseNumber = false]);
  final bool canChooseNumber;
  bool get isStaff => role == 'staff' || role == 'admin';
  factory LpUser.fromJson(Map<String, dynamic> j) => LpUser(j['id'], j['username'], j['displayName'], j['country'], j['role'],
      (j['numbers'] as List).map((n) => LpNumber.fromJson(n)).toList(), (j['newNumberAfter'] as num?)?.toInt() ?? 0, j['canChooseNumber'] == true);
  LpNumber? get primary => numbers.isEmpty ? null : numbers.first;
}

/// What the server decided about a dialed number (see server /api/dial/check).
class DialResult {
  final String kind; // internal | support | echo | voicemail | conference | emergency | invalid
  final String? e164;
  final String? display;
  final String? name;
  final String? message;
  final bool verified; // a business whose name was checked
  final String? warning; // scam | fraud | abuse (by staff) | suspected (automatic)
  final bool inCall; // they are talking to someone else right now
  DialResult(this.kind, this.e164, this.display, this.name, this.message, {this.inCall = false, this.verified = false, this.warning});
  static const inCallText = 'is already in another call. Wait, or leave a message.';
  factory DialResult.fromJson(Map<String, dynamic> j) => DialResult(j['kind'], j['e164'], j['display'], j['name'], j['message'],
      inCall: j['inCall'] == true, verified: j['verified'] == true, warning: j['warning']);
  bool get canCall => kind == 'internal' || kind == 'support' || kind == 'echo' || kind == 'voicemail' || kind == 'conference';
}

/// The global LocalPhone server: what the app uses unless the user switches to their own server.
/// Can be changed at build time: flutter build ... --dart-define=LOCALPHONE_URL=https://phone.example.org
const defaultServer = String.fromEnvironment('LOCALPHONE_URL', defaultValue: 'https://localphone.nekosunevr.co.uk');

/// The global server's address up to 1.0.2. Apps that saved it move to the new one and stay logged in.
const _oldServer = 'https://phone.nekosunevr.co.uk';

/// What people type ("phone.example.org", "192.168.1.5:8787") as a full address. Null if it can't be one.
/// Without http(s):// in front: https for names, http for home network addresses (they rarely have a certificate).
String? serverUrl(String typed) {
  var s = typed.trim().replaceAll(RegExp(r'/+$'), '');
  if (s.isEmpty || s.endsWith(':') || s.contains(RegExp(r'\s'))) return null;
  if (!s.contains('://')) {
    final home = RegExp(r'^(localhost|[\w-]+\.local|[\w-]+|\d+\.\d+\.\d+\.\d+)(:\d+)?$').hasMatch(s);
    s = '${home ? 'http' : 'https'}://$s';
  }
  final u = Uri.tryParse(s);
  return u != null && (u.scheme == 'https' || u.scheme == 'http') && u.host.isNotEmpty ? s : null;
}

class Api {
  String baseUrl;
  String? token;
  LpUser? me;

  Api(this.baseUrl, this.token);

  /// Uses its own server instead of the global one.
  bool get selfHosted => baseUrl != defaultServer;

  static Future<Api> load() async {
    final p = await SharedPreferences.getInstance();
    final saved = p.getString('baseUrl');
    return Api(saved == null || saved == _oldServer ? defaultServer : saved, p.getString('token'));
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

  // ---- names + number format for the whole app ----
  List<Map<String, dynamic>> contactList = [];
  String numberFormat = 'auto'; // auto | international | local
  Map<String, dynamic>? contactFor(String e164) => contactList.where((c) => c['e164'] == e164).firstOrNull;

  /// Numbers of your own country the way people write them there, others with the country code (Settings can change this).
  /// 07700 900123 / +44 7700 900123, 020 7946 0123 / +44 20 7946 0123, (202) 555-0142 / +1 (202) 555-0142.
  String pretty(String e164) {
    bool local(String country) => numberFormat == 'local' || (numberFormat == 'auto' && me?.country == country);
    final us = RegExp(r'^\+1(\d{3})(\d{3})(\d{4})$').firstMatch(e164);
    if (us != null) return '${local('US') ? '' : '+1 '}(${us[1]}) ${us[2]}-${us[3]}';
    final gb = RegExp(r'^\+44(?:(2\d)(\d{4})(\d{4})|(1\d1|11\d|[389]\d\d)(\d{3})(\d{4})|(\d{4})(\d{6}))$').firstMatch(e164);
    if (gb != null) return '${local('GB') ? '0' : '+44 '}${[for (var i = 1; i <= 8; i++) if (gb[i] != null) gb[i]].join(' ')}';
    return e164;
  }

  String nameOf(String e164) => contactFor(e164)?['name'] as String? ?? pretty(e164);

  /// One connection for all requests: opening a new secure one takes up to half a second each time.
  http.Client _web = http.Client();
  DateTime _webUsed = DateTime(0);

  /// After a pause (or sleep) the connection may be dead without us knowing: start a new one.
  http.Client get _client {
    final now = DateTime.now();
    if (now.difference(_webUsed) > const Duration(seconds: 12)) _web = http.Client();
    _webUsed = now;
    return _web;
  }

  /// The user is about to call: connect now, so the call itself starts faster.
  void warmUp() {
    if (DateTime.now().difference(_webUsed) > const Duration(seconds: 8)) _req('GET', '/api/health').ignore();
  }

  Future<Map<String, dynamic>> _req(String method, String path, [Object? body]) async {
    final uri = Uri.parse('$baseUrl$path');
    final http.Response res;
    try {
      res = await (method == 'GET' ? _client.get(uri, headers: _headers) : _client.post(uri, headers: _headers, body: jsonEncode(body ?? {}))).timeout(const Duration(seconds: 20));
    } catch (_) {
      throw ApiException(0, "Can't reach the LocalPhone server. Check your connection and the server address.", const {});
    }
    Map<String, dynamic> data;
    try {
      data = res.body.isEmpty ? {} : jsonDecode(res.body) as Map<String, dynamic>;
    } catch (_) {
      throw ApiException(res.statusCode, res.statusCode >= 500 ? 'The server has a problem (error ${res.statusCode}). Try again in a moment.' : 'That address is not a LocalPhone server.', const {});
    }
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
    contactList = [];
    numberFormat = 'auto';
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
  Future<Map<String, dynamic>> sipCredentials({bool reset = false}) => _req('POST', '/api/sip/credentials', {'reset': reset});
  /// Tell the other side's app that our camera or screen is on or off.
  Future<void> callMedia(String to, String video) => _req('POST', '/api/calls/media', {'to': to, 'video': video});
  Future<void> pickup() => _req('POST', '/api/calls/pickup');
  Future<List<Map<String, dynamic>>> suggestNumbers(String region) async => ((await _req('GET', '/api/numbers/suggest?region=${Uri.encodeQueryComponent(region)}'))['numbers'] as List).cast();
  /// US states to choose a number from. Empty = this country only has random numbers (UK).
  Future<List<String>> numberRegions() async => ((await _req('GET', '/api/numbers/regions'))['regions'] as List).cast();
  Future<void> randomNumber() => _req('POST', '/api/numbers/generate', {});
  Future<void> claimNumber(String e164) => _req('POST', '/api/numbers/claim', {'e164': e164});

  // ---- voicemail / calls / contacts ----
  Future<List<Map<String, dynamic>>> voicemails() async => ((await _req('GET', '/api/voicemail'))['voicemails'] as List).cast();
  Future<void> voicemailHeard(int id) => _req('POST', '/api/voicemail/$id/heard');
  Future<void> voicemailDelete(int id) => _req('POST', '/api/voicemail/$id/delete');
  /// Streamable URL (the server accepts ?token= for media players that can't send headers).
  String voicemailAudioUrl(int id) => '$baseUrl/api/voicemail/$id/audio?token=${Uri.encodeQueryComponent(token ?? '')}';
  Future<List<Map<String, dynamic>>> calls() async => ((await _req('GET', '/api/calls'))['calls'] as List).cast();
  Future<List<Map<String, dynamic>>> contacts() async => contactList = ((await _req('GET', '/api/contacts'))['contacts'] as List).cast();
  Future<void> saveContact(String number, String name, {bool favorite = false, int? speedDial, String? ringtone}) =>
      _req('POST', '/api/contacts', {'number': number, 'name': name, 'favorite': favorite, 'speedDial': speedDial, 'ringtone': ringtone});
  Future<void> removeContact(String e164) => _req('POST', '/api/contacts/remove', {'e164': e164});
  Future<Map<String, dynamic>> clickToCall(String to) => _req('POST', '/api/calls/click-to-call', {'to': to});

  // ---- settings / safety ----
  Future<Map<String, dynamic>> settings() async {
    final s = await _req('GET', '/api/settings');
    numberFormat = s['displayFormat'] as String? ?? 'auto';
    return s;
  }
  Future<List<Map<String, dynamic>>> directory(String q) async =>
      ((await _req('GET', '/api/directory?q=${Uri.encodeQueryComponent(q)}'))['results'] as List).cast();

  // ---- account ----
  Future<void> changePassword(String old, String next) async {
    token = (await _req('POST', '/api/account/password', {'password': old, 'newPassword': next}))['token'];
    await _save();
  }
  Future<void> deleteAccount(String password) => _req('POST', '/api/account/delete', {'password': password});
  /// Swap our number for a new one. The old one is gone for good.
  Future<String> burnNumber(String? e164) async => (await _req('POST', '/api/numbers/burn', {if (e164 != null) 'e164': e164}))['display'];
  /// A new account picks its number, once.
  Future<void> chooseNumber(String e164) => _req('POST', '/api/numbers/choose', {'e164': e164});
  Future<void> flagNumber(String number, String? warning, {String note = ''}) => _req('POST', '/api/staff/flag', {'number': number, 'warning': warning, 'note': note});
  Future<void> verifyBusiness(String number, String name) => _req('POST', '/api/admin/verify', {'number': number, 'name': name});
  Future<void> releaseNumber(String e164) => _req('POST', '/api/numbers/release', {'e164': e164});

  // ---- credits ----
  Future<Map<String, dynamic>> credits() => _req('GET', '/api/credits');
  Future<void> testReward() => _req('POST', '/api/credits/test-reward');
  Future<void> adminCredits(String username, int amount) => _req('POST', '/api/admin/credits', {'username': username, 'amount': amount});
  // ---- voicemail greeting ----
  Future<Map<String, dynamic>> greeting() => _req('GET', '/api/voicemail/greeting');
  Future<void> deleteGreeting() => _req('POST', '/api/voicemail/greeting/delete');
  Future<void> uploadGreeting(List<int> wav) => _upload('/api/voicemail/greeting', wav, 'audio/wav');

  // ---- admin ----
  Future<List<Map<String, dynamic>>> adminUsers(String q) async => ((await _req('GET', '/api/admin/users?q=${Uri.encodeQueryComponent(q)}'))['users'] as List).cast();
  Future<void> adminRole(String username, String role) => _req('POST', '/api/admin/role', {'username': username, 'role': role});
  Future<void> adminExtension(String username, String ext) => _req('POST', '/api/admin/extension', {'username': username, 'extension': ext});
  Future<void> adminNumber(String action, String e164, {String? username}) => _req('POST', '/api/admin/number/$action', {'e164': e164, if (username != null) 'username': username});
  /// Reports from people, with numbers found by the automatic check on top.
  Future<List<Map<String, dynamic>>> adminReports() async {
    final r = await _req('GET', '/api/admin/reports');
    return [for (final s in (r['suspected'] as List? ?? const [])) {...(s as Map).cast<String, dynamic>(), 'warning': 'suspected'}, ...(r['reports'] as List).cast<Map<String, dynamic>>()];
  }
  Future<List<Map<String, dynamic>>> adminUsage() async => ((await _req('GET', '/api/admin/usage'))['usage'] as List).cast();
  Future<Map<String, dynamic>> holdMusic() => _req('GET', '/api/admin/hold-music');
  Future<void> addHoldMusic(String name, List<int> wav) => _upload('/api/admin/hold-music?name=${Uri.encodeQueryComponent(name)}', wav, 'audio/wav');
  Future<void> deleteHoldMusic(String name) => _req('POST', '/api/admin/hold-music/delete', {'name': name});
  Future<Map<String, dynamic>> saveSettings(Map<String, dynamic> patch) async {
    final s = await _req('POST', '/api/settings', patch);
    numberFormat = s['displayFormat'] as String? ?? 'auto';
    return s;
  }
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
  Future<void> threadSettings(String peer, {bool? pinned, bool? archived, int? mutedUntil, bool unmute = false}) =>
      _req('POST', '/api/threads', {'peer': peer, if (pinned != null) 'pinned': pinned, if (archived != null) 'archived': archived, if (mutedUntil != null || unmute) 'mutedUntil': mutedUntil});
  Future<Map<String, Map<String, dynamic>>> threads() async =>
      {for (final t in ((await _req('GET', '/api/threads'))['threads'] as List).cast<Map<String, dynamic>>()) t['peer'] as String: t};
  String mediaUrl(String id) => '$baseUrl/api/media/$id?token=${Uri.encodeQueryComponent(token ?? '')}';

  /// Upload a photo/video/file for MMS. Returns the media id.
  Future<String> uploadMedia(List<int> bytes, String mime, String name) async {
    final data = await _upload('/api/media?name=${Uri.encodeQueryComponent(name)}', bytes, mime);
    return data['id'] as String;
  }

  Future<Map<String, dynamic>> _upload(String path, List<int> bytes, String mime) async {
    final res = await http.post(Uri.parse('$baseUrl$path'), headers: {'content-type': mime, if (token != null) 'authorization': 'Bearer $token'}, body: bytes);
    final data = jsonDecode(res.body) as Map<String, dynamic>;
    if (res.statusCode >= 400) throw ApiException(res.statusCode, data['error'] ?? 'Upload failed', data);
    return data;
  }

  Future<Map<String, dynamic>> createApiToken(String name) => _req('POST', '/api/tokens', {'name': name});
  Future<void> unregisterPush(String pushToken) => _req('POST', '/api/push/unregister', {'token': pushToken});
  Future<void> registerPush(String pushToken, String platform) => _req('POST', '/api/push/register', {'token': pushToken, 'platform': platform});

  /// Every live event, for screens that are open on top of the home screen.
  final live = StreamController<Map<String, dynamic>>.broadcast();

  http.Client? _live;

  /// Drop the live connection and open it again with the current settings.
  void reconnectEvents() => _live?.close();

  /// Live events (new texts, voicemail, missed calls). Reconnects automatically.
  /// `canWake`: this phone can ring from this connection alone. `onAlive`: something arrived (at least a ping every 25 seconds).
  Stream<Map<String, dynamic>> events({bool Function()? canWake, void Function()? onAlive}) async* {
    while (token != null) {
      final client = _live = http.Client();
      try {
        final wake = canWake?.call() == true ? '&wake=1' : '';
        final req = http.Request('GET', Uri.parse('$baseUrl/api/events?token=${Uri.encodeQueryComponent(token!)}$wake'));
        final res = await client.send(req).timeout(const Duration(seconds: 30));
        if (res.statusCode != 200) throw Exception('events ${res.statusCode}');
        var buf = '';
        // No ping for a while = the connection is dead (e.g. changed from Wi-Fi to mobile data): open a new one.
        await for (final chunk in res.stream.transform(utf8.decoder).timeout(const Duration(seconds: 70))) {
          onAlive?.call();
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
