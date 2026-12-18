import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import '../api.dart';
import 'credits.dart';
import 'pick_number.dart';
import '../main.dart' show notRealPhone;
import '../push.dart';
import '../sip.dart';
import 'admin.dart';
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
        title: const Text('Reset calling login?'),
        content: const Text('Do this if a phone was lost. Your other devices and desk phones stop ringing until you open LocalPhone on them or enter the new login.'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(c, false), child: const Text('Cancel')),
          FilledButton(onPressed: () => Navigator.pop(c, true), child: const Text('Reset')),
        ],
      ),
    );
    if (ok != true) return;
    await _deviceLogin(reset: true);
  }

  Future<void> _deviceLogin({bool reset = false}) async {
    try {
      final creds = await widget.api.sipCredentials(reset: reset);
      await SipService.saveCredentials(creds);
      if (reset || !widget.sip.registered) await widget.sip.connect(widget.api.me?.displayName ?? 'LocalPhone');
      if (!mounted) return;
      await showDialog(
        context: context,
        builder: (c) => AlertDialog(
          title: const Text('Phone login'),
          content: SelectableText(
              'Use these on a desk phone, ATA or another SIP app too:\n\nUser: ${creds['username']}\nPassword: ${creds['password']}\nDomain: ${creds['domain']}\nVoicemail PIN: ${creds['voicemailPin']}\n\nKeep this private: anyone with it can call as you.'),
          actions: [FilledButton(onPressed: () => Navigator.pop(c), child: const Text('Done'))],
        ),
      );
    } catch (e) {
      _snack(e.toString());
    }
  }

  Future<void> _addNumber() async {
    try {
      final regions = await widget.api.numberRegions();
      if (!mounted) return;
      if (regions.isEmpty) {
        await widget.api.randomNumber();
      } else {
        final pick = await pickNumber(context, widget.api, regions, title: 'Choose your number');
        if (pick == null) return;
        await widget.api.claimNumber(pick);
      }
      await widget.api.refreshMe();
      setState(() {});
    } catch (e) {
      _snack(e.toString());
    }
  }

  /// Swap the number for a new one ("burn" it).
  Future<void> _burn(LpNumber n) async {
    final after = widget.api.me?.newNumberAfter ?? 0, days = ((after - DateTime.now().millisecondsSinceEpoch) / 86400000).ceil();
    if (days > 0) return _snack('You can get another new number in $days day${days == 1 ? '' : 's'}.');
    final ok = await showDialog<bool>(context: context, builder: (c) => AlertDialog(
      title: Text('Burn ${n.display}?'),
      content: Text('${n.e164.startsWith('+1') ? 'You choose a state and a new number next.' : 'You get a random new number right away.'} The old number stops working for good: you can never use it again, and its texts, calls, groups and voicemail are gone for you. '
          'Your contacts stay. People need your new number to reach you.\n\nYou can do this once every 30 days.'),
      actions: [
        TextButton(onPressed: () => Navigator.pop(c, false), child: const Text('Keep it')),
        FilledButton(onPressed: () => Navigator.pop(c, true), child: Text(n.e164.startsWith('+1') ? 'Choose a new number' : 'Get a new number')),
      ]));
    if (ok != true || !mounted) return;
    try {
      final regions = await widget.api.numberRegions(); // empty = always a random number (UK)
      if (!mounted) return;
      final pick = regions.isEmpty ? null : await pickNumber(context, widget.api, regions, title: 'Choose your new number');
      if (pick == null && regions.isNotEmpty) return;
      final fresh = await widget.api.burnNumber(pick);
      await widget.api.refreshMe();
      if (mounted) setState(() {});
      _snack('Your new number: $fresh');
      await SipService.saveCredentials(await widget.api.sipCredentials());
      await widget.sip.connect(widget.api.me?.displayName ?? 'LocalPhone');
    } catch (e) {
      _snack('$e');
    }
  }

  Future<(String, String)?> _askPassword(String title, String text, {bool newPassword = false, String action = 'Save'}) {
    final a = TextEditingController(), b = TextEditingController();
    return showDialog<(String, String)>(context: context, builder: (c) => AlertDialog(
      title: Text(title),
      content: Column(mainAxisSize: MainAxisSize.min, children: [
        Text(text),
        TextField(controller: a, obscureText: true, autofocus: true, decoration: InputDecoration(labelText: newPassword ? 'Current password' : 'Password')),
        if (newPassword) TextField(controller: b, obscureText: true, decoration: const InputDecoration(labelText: 'New password (8+ characters)')),
      ]),
      actions: [
        TextButton(onPressed: () => Navigator.pop(c), child: const Text('Cancel')),
        FilledButton(onPressed: () => Navigator.pop(c, (a.text, b.text)), child: Text(action)),
      ]));
  }

  Future<void> _changePassword() async {
    final p = await _askPassword('Change password', 'Your other devices will be logged out.', newPassword: true);
    if (p == null) return;
    try {
      await widget.api.changePassword(p.$1, p.$2);
      await SipService.saveCredentials(await widget.api.sipCredentials());
      await widget.sip.connect(widget.api.me?.displayName ?? 'LocalPhone');
      _snack('Password changed');
    } catch (e) {
      _snack('$e');
    }
  }

  Future<void> _logout() async {
    await PushService.stop(widget.api);
    await widget.sip.disconnect();
    await widget.api.logout();
    widget.onLogout();
  }

  Future<void> _deleteAccount() async {
    final p = await _askPassword('Delete account?', 'This deletes your numbers, texts, voicemail and contacts for good. It cannot be undone.', action: 'Delete forever');
    if (p == null) return;
    try {
      await widget.api.deleteAccount(p.$1);
      await _logout();
    } catch (e) {
      _snack('$e');
    }
  }

  Future<void> _release(LpNumber n) async {
    final ok = await showDialog<bool>(context: context, builder: (c) => AlertDialog(
      title: Text('Give up ${n.display}?'), content: const Text('It stops working for good. Nobody can get this number again, and you cannot add another one.'),
      actions: [
        TextButton(onPressed: () => Navigator.pop(c, false), child: const Text('Keep it')),
        FilledButton(onPressed: () => Navigator.pop(c, true), child: const Text('Give up')),
      ]));
    if (ok != true) return;
    try {
      await widget.api.releaseNumber(n.e164);
      await widget.api.refreshMe();
      if (mounted) setState(() {});
    } catch (e) {
      _snack('$e');
    }
  }

  @override
  Widget build(BuildContext context) {
    final me = widget.api.me;
    return ListView(children: [
      if (me != null) ...[
        ListTile(leading: const Icon(Icons.person), title: Text(me.displayName), subtitle: Text('@${me.username}')),
        for (final n in me.numbers)
          ListTile(leading: Icon(n.primary ? Icons.star : Icons.phone), title: Text(widget.api.pretty(n.e164)), subtitle: Text(n.primary ? 'Primary number' : 'Extra number'),
              trailing: n.primary || me.numbers.length == 1 ? TextButton.icon(icon: const Icon(Icons.local_fire_department), label: const Text('New number'), onPressed: () => _burn(n)) : IconButton(tooltip: 'Give up ${n.display}', icon: const Icon(Icons.delete_outline), onPressed: () => _release(n))),
        if (me.numbers.isEmpty) ListTile(leading: const Icon(Icons.add), title: const Text('Get a number'), onTap: _addNumber),
      ],
      const Divider(),
      ListTile(
        leading: const Icon(Icons.call),
        title: const Text('Desk phone / other SIP app'),
        subtitle: Text('${widget.sip.registered ? 'This device is connected' : 'This device is not connected'}. Show the login for another phone'),
        onTap: _deviceLogin,
      ),
      ListTile(leading: const Icon(Icons.phonelink_erase), title: const Text('Reset calling login'), subtitle: const Text('Lost a phone? Disconnect every device'), onTap: _setupCalling),
      if (defaultTargetPlatform == TargetPlatform.android)
        ValueListenableBuilder(valueListenable: PushService.stay, builder: (context, on, child) => SwitchListTile(
          secondary: const Icon(Icons.notifications_active),
          title: const Text('Stay connected'),
          subtitle: const Text('Ring and get texts while LocalPhone is closed. Shows a permanent notification and uses a little more battery.'),
          value: on,
          onChanged: (v) => PushService.setStay(widget.api, v).catchError((e) => _snack('$e')),
        )),
      ListTile(leading: const Icon(Icons.link), title: const Text('Link Discord / Matrix / Stoat'), onTap: _linkCode),
      ListTile(leading: const Icon(Icons.tune), title: const Text('Calls & messages'), subtitle: const Text('Do Not Disturb, forwarding, ringtone, recording, auto-reply, smart home'),
          onTap: () => Navigator.push(context, MaterialPageRoute(builder: (_) => CallSettingsScreen(api: widget.api)))),
      ListTile(leading: const Icon(Icons.toll), title: const Text('Credits'), subtitle: const Text('Your balance, and earn more by watching ads'),
          onTap: () => Navigator.push(context, MaterialPageRoute(builder: (_) => CreditsScreen(api: widget.api, sip: widget.sip)))),
      if (me?.role == 'admin')
        ListTile(leading: const Icon(Icons.admin_panel_settings), title: const Text('Admin'), subtitle: const Text('People, numbers, reports, hold music'),
            onTap: () => Navigator.push(context, MaterialPageRoute(builder: (_) => AdminScreen(api: widget.api)))),
      const Divider(),
      ListTile(leading: const Icon(Icons.dns), title: Text(widget.api.selfHosted ? 'Own server' : 'Global server'),
          subtitle: Text('${widget.api.baseUrl}\nLog out to switch between the global server and your own.'), isThreeLine: true),
      ListTile(leading: const Icon(Icons.password), title: const Text('Change password'), onTap: _changePassword),
      ListTile(
        leading: const Icon(Icons.info_outline),
        title: const Text('About LocalPhone'),
        subtitle: const Text('Not a real phone service. No emergency calling.'),
        onTap: () => showDialog(context: context, builder: (c) => const AlertDialog(content: Text(notRealPhone))),
      ),
      ListTile(
        leading: const Icon(Icons.logout),
        title: const Text('Log out'),
        onTap: _logout,
      ),
      ListTile(leading: const Icon(Icons.delete_forever, color: Colors.red), title: const Text('Delete account'), onTap: _deleteAccount),
    ]);
  }
}
