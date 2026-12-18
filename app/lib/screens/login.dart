import 'package:flutter/material.dart';
import 'package:shared_preferences/shared_preferences.dart';
import '../api.dart';
import 'pick_number.dart';

class LoginScreen extends StatefulWidget {
  final Api api;
  final VoidCallback onLoggedIn;
  const LoginScreen({super.key, required this.api, required this.onLoggedIn});
  @override
  State<LoginScreen> createState() => _LoginScreenState();
}

class _LoginScreenState extends State<LoginScreen> {
  final _user = TextEditingController();
  final _pass = TextEditingController();
  late bool _own = widget.api.selfHosted;
  late final _server = TextEditingController(text: _own ? widget.api.baseUrl : '');
  bool _register = false;
  bool _busy = false;
  String _country = 'US';
  String? _error;

  @override
  void initState() {
    super.initState();
    // Remember somebody's own server, also after they used the global one for a while.
    SharedPreferences.getInstance().then((p) {
      if (_server.text.isEmpty) _server.text = p.getString('ownServer') ?? '';
    });
  }

  Future<void> _submit() async {
    final server = _own ? serverUrl(_server.text) : defaultServer;
    if (server == null) {
      setState(() => _error = 'Enter the address of your server, for example https://phone.example.org');
      return;
    }
    setState(() { _busy = true; _error = null; });
    try {
      await widget.api.setServer(server);
      if (_own) await (await SharedPreferences.getInstance()).setString('ownServer', server);
      if (_register) {
        final me = await widget.api.register(_user.text.trim(), _pass.text, _country);
        // Everybody gets one number: let them choose it. Closing the list keeps the one they got.
        if (me.canChooseNumber && me.primary != null && mounted) {
          try {
            final regions = await widget.api.numberRegions();
            if (!mounted) return;
            final n = await pickNumber(context, widget.api, regions, title: 'Choose your number', keep: me.primary!.e164);
            if (n != null) {
              await widget.api.chooseNumber(n);
              await widget.api.refreshMe();
            }
          } catch (e) {
            if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
          }
        }
      } else {
        await widget.api.login(_user.text.trim(), _pass.text);
      }
      widget.onLoggedIn();
    } catch (e) {
      setState(() => _error = e.toString());
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      body: Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 380),
          child: ListView(shrinkWrap: true, padding: const EdgeInsets.all(24), children: [
            Image.asset('assets/localphone.png', width: 64, height: 64, excludeFromSemantics: true),
            const SizedBox(height: 8),
            Text('LocalPhone', textAlign: TextAlign.center, style: Theme.of(context).textTheme.headlineMedium),
            const SizedBox(height: 24),
            TextField(controller: _user, decoration: const InputDecoration(labelText: 'Username', prefixIcon: Icon(Icons.person))),
            TextField(controller: _pass, obscureText: true, decoration: const InputDecoration(labelText: 'Password', prefixIcon: Icon(Icons.lock)),
                onSubmitted: (_) => _submit()),
            if (_register) ...[
              const SizedBox(height: 12),
              SegmentedButton<String>(
                segments: const [ButtonSegment(value: 'US', label: Text('+1 US/CA')), ButtonSegment(value: 'GB', label: Text('+44 UK'))],
                selected: {_country},
                onSelectionChanged: (s) => setState(() => _country = s.first),
              ),
              const Padding(padding: EdgeInsets.only(top: 8), child: Text('You will get a free random number. You can pick another later.', textAlign: TextAlign.center)),
            ],
            const SizedBox(height: 8),
            SwitchListTile(
              contentPadding: EdgeInsets.zero,
              secondary: const Icon(Icons.dns),
              title: const Text('Use my own server'),
              subtitle: Text(_own ? 'Self-hosted' : 'Off: connects to the global server, ${Uri.parse(defaultServer).host}'),
              value: _own,
              onChanged: _busy ? null : (v) => setState(() { _own = v; _error = null; }),
            ),
            if (_own) TextField(controller: _server, keyboardType: TextInputType.url, autocorrect: false,
                decoration: const InputDecoration(labelText: 'Server address', hintText: 'https://phone.example.org', prefixIcon: Icon(Icons.link)),
                onSubmitted: (_) => _submit()),
            if (_error != null) Padding(padding: const EdgeInsets.only(top: 12), child: Text(_error!, style: TextStyle(color: Theme.of(context).colorScheme.error))),
            const SizedBox(height: 16),
            FilledButton(onPressed: _busy ? null : _submit, child: Text(_register ? 'Create account' : 'Log in')),
            TextButton(onPressed: () => setState(() => _register = !_register), child: Text(_register ? 'I have an account' : 'Create a new account')),
          ]),
        ),
      ),
    );
  }
}
