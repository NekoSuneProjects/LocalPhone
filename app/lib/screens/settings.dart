import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import '../api.dart';
import '../main.dart' show notRealPhone;
import '../sip.dart';
import 'call_settings.dart';

class SettingsScreen extends StatefulWidget {
  final Api api;
  final SipService sip;
  final VoidCallback onLogout;
  const SettingsScreen({super.key, required this.api, required this.sip, required this.onLogout});
  @override
  State<SettingsScreen> createState() => _SettingsScreenState();
}

class _SettingsScreenState extends State<SettingsScreen> {
  void _snack(String s) => ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(s)));

  Future<void> _linkCode() async {
    try {
      final code = await widget.api.linkCode();
      if (!mounted) return;
      await showDialog(
        context: context,
        builder: (c) => AlertDialog(
          title: const Text('Link Discord / Matrix / Stoat'),
          content: Column(mainAxisSize: MainAxisSize.min, children: [
            SelectableText(code, style: Theme.of(c).textTheme.displaySmall),
            const SizedBox(height: 8),
            const Text('In Discord type /link and this code (or !link CODE on Matrix/Stoat). Expires in 10 minutes.'),
          ]),
          actions: [
            TextButton(onPressed: () => Clipboard.setData(ClipboardData(text: code)), child: const Text('Copy')),
            FilledButton(onPressed: () => Navigator.pop(c), child: const Text('Done')),
          ],
        ),
      );
    } catch (e) {
      _snack(e.toString());
    }
  }

  Future<void> _setupCalling() async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (c) => AlertDialog(
        title: const Text('Set up calling'),
        content: const Text('This creates a new SIP login for your number. Other devices using the old login will be logged out.'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(c, false), child: const Text('Cancel')),
          FilledButton(onPressed: () => Navigator.pop(c, true), child: const Text('Continue')),
        ],
      ),
    );
    if (ok != true) return;
    try {
      final creds = await widget.api.sipCredentials();
      await SipService.saveCredentials(creds);
      await widget.sip.connect(widget.api.me?.displayName ?? 'LocalPhone');
      if (!mounted) return;
      await showDialog(
        context: context,
        builder: (c) => AlertDialog(
          title: const Text('Calling ready'),
          content: SelectableText(
              'Use these on a desk phone, ATA or another SIP app too:\n\nUser: ${creds['username']}\nPassword: ${creds['password']}\nDomain: ${creds['domain']}\nVoicemail PIN: ${creds['voicemailPin']}\n\nThe password is shown only once.'),
          actions: [FilledButton(onPressed: () => Navigator.pop(c), child: const Text('Done'))],
        ),
      );
    } catch (e) {
      _snack(e.toString());
    }
  }

  Future<void> _addNumber() async {
    try {
      final options = await widget.api.suggestNumbers();
      if (!mounted) return;
      final pick = await showDialog<String>(
        context: context,
        builder: (c) => SimpleDialog(title: const Text('Pick a number'), children: [
          for (final n in options) SimpleDialogOption(onPressed: () => Navigator.pop(c, n['e164'] as String), child: Text(n['display'])),
        ]),
      );
      if (pick == null) return;
      await widget.api.claimNumber(pick);
      await widget.api.refreshMe();
      setState(() {});
    } catch (e) {
      _snack(e.toString());
    }
  }

  @override
  Widget build(BuildContext context) {
    final me = widget.api.me;
    return ListView(children: [
      if (me != null) ...[
        ListTile(leading: const Icon(Icons.person), title: Text(me.displayName), subtitle: Text('@${me.username}')),
        for (final n in me.numbers)
          ListTile(leading: Icon(n.primary ? Icons.star : Icons.phone), title: Text(n.display), subtitle: Text(n.primary ? 'Primary number' : 'Extra number')),
        ListTile(leading: const Icon(Icons.add), title: const Text('Add another number'), onTap: _addNumber),
      ],
      const Divider(),
      ListTile(
        leading: const Icon(Icons.call),
        title: const Text('Set up calling'),
        subtitle: Text(widget.sip.registered ? 'Connected' : 'Not connected'),
        onTap: _setupCalling,
      ),
      ListTile(leading: const Icon(Icons.link), title: const Text('Link Discord / Matrix / Stoat'), onTap: _linkCode),
      ListTile(leading: const Icon(Icons.tune), title: const Text('Calls & messages'), subtitle: const Text('Do Not Disturb, forwarding, ringtone, recording, auto-reply, smart home'),
          onTap: () => Navigator.push(context, MaterialPageRoute(builder: (_) => CallSettingsScreen(api: widget.api)))),
      const Divider(),
      ListTile(
        leading: const Icon(Icons.info_outline),
        title: const Text('About LocalPhone'),
        subtitle: const Text('Not a real phone service. No emergency calling.'),
        onTap: () => showDialog(context: context, builder: (c) => const AlertDialog(content: Text(notRealPhone))),
      ),
      ListTile(
        leading: const Icon(Icons.logout),
        title: const Text('Log out'),
        onTap: () async {
          await widget.api.logout();
          widget.onLogout();
        },
      ),
    ]);
  }
}
