import 'package:flutter/material.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:window_manager/window_manager.dart';
import 'api.dart';
import 'sip.dart';
import 'tray.dart';
import 'screens/login.dart';
import 'screens/home.dart';

const notRealPhone = 'LocalPhone is NOT a real phone service.\n\n'
    '• It only calls and texts other LocalPhone users (and linked Discord/Matrix/... accounts).\n'
    '• It CANNOT call emergency services (911, 999, 112, ...). Use a real phone for emergencies.\n'
    '• Numbers use ranges reserved for fiction, so they never belong to real people.';

void main() async {
  WidgetsFlutterBinding.ensureInitialized();
  if (DesktopTray.supported) await windowManager.ensureInitialized();
  final api = await Api.load();
  runApp(LocalPhoneApp(api: api, sip: SipService()));
}

class LocalPhoneApp extends StatefulWidget {
  final Api api;
  final SipService sip;
  const LocalPhoneApp({super.key, required this.api, required this.sip});
  @override
  State<LocalPhoneApp> createState() => _LocalPhoneAppState();
}

class _LocalPhoneAppState extends State<LocalPhoneApp> {
  final _nav = GlobalKey<NavigatorState>();
  bool _loggedIn = false;

  @override
  void initState() {
    super.initState();
    _loggedIn = widget.api.token != null;
    WidgetsBinding.instance.addPostFrameCallback((_) => _firstLaunchNotice());
  }

  Future<void> _firstLaunchNotice() async {
    final p = await SharedPreferences.getInstance();
    if (p.getBool('noticeSeen') == true) return;
    final ctx = _nav.currentContext;
    if (ctx == null || !ctx.mounted) return;
    await showDialog(
      context: ctx,
      barrierDismissible: false,
      builder: (c) => AlertDialog(
        icon: const Icon(Icons.info_outline),
        title: const Text('Before you start'),
        content: const Text(notRealPhone),
        actions: [FilledButton(onPressed: () => Navigator.pop(c), child: const Text('I understand'))],
      ),
    );
    await p.setBool('noticeSeen', true);
  }

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      navigatorKey: _nav,
      title: 'LocalPhone',
      debugShowCheckedModeBanner: false,
      theme: ThemeData(colorSchemeSeed: Colors.teal, useMaterial3: true),
      darkTheme: ThemeData(colorSchemeSeed: Colors.teal, useMaterial3: true, brightness: Brightness.dark),
      home: _loggedIn
          ? HomeScreen(api: widget.api, sip: widget.sip, onLogout: () => setState(() => _loggedIn = false))
          : LoginScreen(api: widget.api, onLoggedIn: () => setState(() => _loggedIn = true)),
    );
  }
}
