import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:localphone/api.dart';
import 'package:localphone/screens/card_composer.dart';
import 'package:localphone/screens/login.dart';
import 'package:localphone/screens/rich.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  final api = Api('http://localhost:1', null);

  test('numbers are shown in international and local form', () {
    api.numberFormat = 'international';
    expect(api.pretty('+12025550142'), '+1 (202) 555-0142');
    expect(api.pretty('+447700900123'), '+44 7700 900123');
    expect(api.pretty('+442079460123'), '+44 20 7946 0123');
    api.numberFormat = 'local';
    expect(api.pretty('+12025550142'), '(202) 555-0142');
    expect(api.pretty('+447700900123'), '07700 900123');
    expect(api.pretty('+441214960123'), '0121 496 0123');
    expect(api.pretty('+441632960123'), '01632 960123');
    expect(api.pretty('+443069990123'), '0306 999 0123');
    expect(api.pretty('+448081570123'), '0808 157 0123');
    // Automatic: your own country without the country code, others with it.
    api.numberFormat = 'auto';
    api.me = LpUser(1, 'u', 'U', 'GB', 'user', []);
    expect(api.pretty('+442896496123'), '028 9649 6123');
    expect(api.pretty('+12025550142'), '+1 (202) 555-0142');
    api.me = null;
  });

  testWidgets('login screen meets tap-size and label guidelines', (t) async {
    final handle = t.ensureSemantics();
    await t.pumpWidget(MaterialApp(home: LoginScreen(api: api, onLoggedIn: () {})));
    await expectLater(t, meetsGuideline(androidTapTargetGuideline));
    await expectLater(t, meetsGuideline(labeledTapTargetGuideline));
    await t.tap(find.text('Create a new account'));
    await t.pump();
    expect(find.text('Create account'), findsOneWidget);
    handle.dispose();
  });

  test('server addresses can be typed the short way', () {
    expect(serverUrl('phone.example.org/'), 'https://phone.example.org');
    expect(serverUrl(' 192.168.1.5:8787 '), 'http://192.168.1.5:8787');
    expect(serverUrl('localhost:8787'), 'http://localhost:8787');
    expect(serverUrl('http://phone.example.org:81'), 'http://phone.example.org:81');
    for (final bad in ['', ' ', 'two words', 'ftp://x.org', 'https://']) {
      expect(serverUrl(bad), isNull, reason: bad);
    }
  });

  test('apps that saved the old global address move to the new one and stay logged in', () async {
    SharedPreferences.setMockInitialValues({'baseUrl': 'https://phone.nekosunevr.co.uk', 'token': 't1'});
    final moved = await Api.load();
    expect(moved.baseUrl, 'https://localphone.nekosunevr.co.uk');
    expect(moved.token, 't1');
    SharedPreferences.setMockInitialValues({'baseUrl': 'https://my.example.org', 'token': 't2'});
    expect((await Api.load()).baseUrl, 'https://my.example.org');
  });

  testWidgets('starts on the global server; the switch asks for an own server', (t) async {
    SharedPreferences.setMockInitialValues({});
    final fresh = await Api.load();
    expect(fresh.baseUrl, 'https://localphone.nekosunevr.co.uk');
    await t.pumpWidget(MaterialApp(home: LoginScreen(api: fresh, onLoggedIn: () {})));
    expect(find.text('Server address'), findsNothing);
    await t.tap(find.text('Use my own server'));
    await t.pump();
    expect(find.text('Server address'), findsOneWidget);
    await t.tap(find.text('Log in'));
    await t.pump();
    expect(find.textContaining('Enter the address of your server'), findsOneWidget);
    expect(fresh.baseUrl, 'https://localphone.nekosunevr.co.uk');
  });

  testWidgets('carousel shows every card and quick replies work', (t) async {
    String? sent;
    await t.pumpWidget(MaterialApp(home: Scaffold(body: RichContentView(
      api: api, onCall: (_) {}, onQuickReply: (s) => sent = s,
      rich: const {
        'carousel': [
          {'title': 'One', 'actions': [{'type': 'reply', 'label': 'Pick one', 'value': 'one!'}]},
          {'title': 'Two', 'actions': []},
        ],
        'suggestions': ['Maybe'],
      },
    ))));
    expect(find.text('One'), findsOneWidget);
    expect(find.text('Two'), findsOneWidget);
    await t.tap(find.text('Pick one'));
    expect(sent, 'one!');
    await t.tap(find.text('Maybe'));
    expect(sent, 'Maybe');
  });

  testWidgets('card composer builds a card and refuses an empty title', (t) async {
    Map<String, dynamic>? sent;
    await t.pumpWidget(MaterialApp(home: CardComposer(api: api, send: (r) async => sent = r)));
    await t.tap(find.text('Send'));
    await t.pump();
    expect(sent, isNull);
    await t.enterText(find.widgetWithText(TextField, 'Title'), 'Game night');
    await t.enterText(find.widgetWithText(TextField, 'Quick replies (optional)'), 'Yes, No');
    await t.tap(find.text('Send'));
    await t.pump();
    expect(sent!['card']['title'], 'Game night');
    expect(sent!['suggestions'], ['Yes', 'No']);
  });
}
