// Runs the app's API client against a real server:
//   LOCALPHONE_TEST_URL=http://127.0.0.1:8799 flutter test test/live_api_test.dart
// Skipped when the variable is not set. The server needs LOCALPHONE_ADMIN_USERS=liveadmin and greeting/hold-music folders.
import 'dart:io';
import 'dart:typed_data';
import 'package:flutter_test/flutter_test.dart';
import 'package:localphone/api.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// `n` samples of silence, 16-bit mono PCM.
Uint8List wav(int rate, int n) {
    final d = ByteData(44 + n * 2);
    void s(int at, String t) => t.codeUnits.asMap().forEach((i, c) => d.setUint8(at + i, c));
    s(0, 'RIFF'); d.setUint32(4, 36 + n * 2, Endian.little); s(8, 'WAVEfmt ');
    d.setUint32(16, 16, Endian.little); d.setUint16(20, 1, Endian.little); d.setUint16(22, 1, Endian.little);
    d.setUint32(24, rate, Endian.little); d.setUint32(28, rate * 2, Endian.little); d.setUint16(32, 2, Endian.little); d.setUint16(34, 16, Endian.little);
    s(36, 'data'); d.setUint32(40, n * 2, Endian.little);
    return d.buffer.asUint8List();
}

void main() {
  final url = Platform.environment['LOCALPHONE_TEST_URL'];
  test('the app and the server agree', skip: url == null ? 'set LOCALPHONE_TEST_URL' : false, () async {
    SharedPreferences.setMockInitialValues({});
    final id = DateTime.now().millisecondsSinceEpoch % 1000000;
    final admin = Api(url!, null), bob = Api(url, null);
    try {
      await admin.register('liveadmin', 'password123', 'US');
    } on ApiException {
      await admin.login('liveadmin', 'password123');
    }
    await bob.register('bob$id', 'password123', 'GB');
    final bobNum = bob.me!.primary!.e164;

    expect((await admin.sipCredentials())['password'], (await admin.sipCredentials())['password']);
    await admin.saveContact(bobNum, 'Bobby', favorite: true, speedDial: 3, ringtone: 'ringtone_chime');
    await admin.contacts();
    expect(admin.nameOf(bobNum), 'Bobby');
    expect(admin.contactFor(bobNum)!['ringtone'], 'ringtone_chime');

    await admin.sendTextWith(bobNum, '', rich: {'carousel': [{'title': 'A'}, {'title': 'B'}]});
    expect((await bob.messages()).first['rich']['carousel'], hasLength(2));
    await admin.threadSettings(bobNum, pinned: true, mutedUntil: DateTime.now().millisecondsSinceEpoch + 99999);
    expect((await admin.threads())[bobNum]!['pinned'], 1);
    await admin.threadSettings(bobNum, unmute: true);
    expect((await admin.threads())[bobNum]!['muted_until'], isNull);
    expect((await admin.threads())[bobNum]!['pinned'], 1);

    await bob.saveSettings({'displayFormat': 'local', 'listed': true});
    expect(bob.pretty(bobNum), startsWith('0'));
    expect(await admin.directory('bob$id'), isNotEmpty);

    expect((await bob.greeting())['custom'], false);
    await bob.uploadGreeting(wav(16000, 16000));
    expect((await bob.greeting())['custom'], true);
    await bob.deleteGreeting();

    expect((await admin.adminUsers('bob$id')).single['numbers'], hasLength(1));
    await admin.adminExtension('bob$id', '42');
    await admin.adminExtension('bob$id', '');
    await admin.adminRole('bob$id', 'staff');
    await bob.report(admin.me!.primary!.e164, 'test');
    expect((await admin.adminReports()).first['created_at'], isA<int>());
    expect((await admin.adminUsage()).first['ranges'].first['full'], isA<num>());
    await admin.addHoldMusic('tune.wav', wav(8000, 8000));
    expect((await admin.holdMusic())['tracks'], contains('custom-tune.wav'));
    await admin.deleteHoldMusic('custom-tune.wav');

    await bob.changePassword('password123', 'password456');
    await bob.refreshMe();
    await expectLater(bob.deleteAccount('wrong-password'), throwsA(isA<ApiException>()));
    await bob.deleteAccount('password456');
    await expectLater(bob.refreshMe(), throwsA(isA<ApiException>()));
  });
}
