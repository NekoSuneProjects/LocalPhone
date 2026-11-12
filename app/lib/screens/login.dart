import 'package:flutter/material.dart';
import '../api.dart';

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
  late final _server = TextEditingController(text: widget.api.baseUrl);
  bool _register = false;
  bool _busy = false;
  String _country = 'US';
  String? _error;

  Future<void> _submit() async {
    setState(() { _busy = true; _error = null; });
    try {
      await widget.api.setServer(_server.text.trim());
      if (_register) {
        await widget.api.register(_user.text.trim(), _pass.text, _country);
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
            const Icon(Icons.phone_in_talk, size: 64),
            const SizedBox(height: 8),
            Text('LocalPhone', textAlign: TextAlign.center, style: Theme.of(context).textTheme.headlineMedium),
            const SizedBox(height: 24),
            TextField(controller: _server, decoration: const InputDecoration(labelText: 'Server', prefixIcon: Icon(Icons.dns))),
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
