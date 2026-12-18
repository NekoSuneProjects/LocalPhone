import 'dart:io' show Platform;
import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import '../api.dart';
import '../sounds.dart';

/// Do Not Disturb, forwarding, ring time, recording, auto-reply, notifications, sounds, directory, integrations.
class CallSettingsScreen extends StatefulWidget {
  final Api api;
  const CallSettingsScreen({super.key, required this.api});
  @override
  State<CallSettingsScreen> createState() => _CallSettingsScreenState();
}

class _CallSettingsScreenState extends State<CallSettingsScreen> {
  Map<String, dynamic>? _s;
  List<Map<String, dynamic>> _linked = [];

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    try {
      final s = await widget.api.settings();
      final l = await widget.api.linked();
      if (mounted) setState(() { _s = s; _linked = l; });
    } on ApiException catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(e.message)));
      Navigator.pop(context);
    }
  }

  Future<void> _set(Map<String, dynamic> patch) async {
    try {
      final s = await widget.api.saveSettings(patch);
      if (mounted) setState(() => _s = s);
    } on ApiException catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(e.message)));
    }
  }

  Future<String?> _ask(String title, String? initial, {String hint = ''}) {
    final c = TextEditingController(text: initial);
    return showDialog<String>(context: context, builder: (ctx) => AlertDialog(
      title: Text(title), content: TextField(controller: c, decoration: InputDecoration(hintText: hint)),
      actions: [
        TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('Cancel')),
        TextButton(onPressed: () => Navigator.pop(ctx, ''), child: const Text('Clear')),
        FilledButton(onPressed: () => Navigator.pop(ctx, c.text), child: const Text('Save')),
      ]));
  }

  Future<void> _pickTime(String key) async {
    final t = await showTimePicker(context: context, initialTime: const TimeOfDay(hour: 22, minute: 0));
    if (t == null) return;
    await _set({key: '${t.hour.toString().padLeft(2, '0')}:${t.minute.toString().padLeft(2, '0')}', 'utcOffsetMinutes': DateTime.now().timeZoneOffset.inMinutes});
  }

  Future<void> _ownRingtone() async {
    final f = (await FilePicker.platform.pickFiles(withData: true, type: FileType.audio))?.files.firstOrNull;
    if (f?.bytes == null) return;
    Sounds.ringtone = await Sounds.addRingtone(f!.name, f.bytes!);
    await Sounds.save();
    if (mounted) setState(() {});
  }

  Future<void> _newToken() async {
    final name = await _ask('New API token', 'Home Assistant');
    if (name == null || name.isEmpty) return;
    final r = await widget.api.createApiToken(name);
    if (!mounted) return;
    await showDialog(context: context, builder: (c) => AlertDialog(
      title: const Text('API token'),
      content: SelectableText('${r['token']}\n\nShown only once. Use it in Home Assistant as: Bearer <token>'),
      actions: [
        TextButton(onPressed: () => Clipboard.setData(ClipboardData(text: r['token'])), child: const Text('Copy')),
        FilledButton(onPressed: () => Navigator.pop(c), child: const Text('Done')),
      ]));
  }

  @override
  Widget build(BuildContext context) {
    final s = _s;
    return Scaffold(
      appBar: AppBar(title: const Text('Calls & messages')),
      body: s == null
          ? const Center(child: CircularProgressIndicator())
          : ListView(children: [
              const ListTile(title: Text('Do Not Disturb', style: TextStyle(fontWeight: FontWeight.bold))),
              SwitchListTile(title: const Text('Do Not Disturb now'), subtitle: const Text('Calls go to voicemail'), value: s['dnd'] == true, onChanged: (v) => _set({'dnd': v})),
              ListTile(title: const Text('Daily quiet hours'), subtitle: Text(s['dndFrom'] == null ? 'Off' : '${s['dndFrom']} – ${s['dndTo']}'),
                  trailing: Row(mainAxisSize: MainAxisSize.min, children: [
                    TextButton(onPressed: () => _pickTime('dndFrom'), child: const Text('From')),
                    TextButton(onPressed: () => _pickTime('dndTo'), child: const Text('To')),
                    IconButton(tooltip: 'Turn off quiet hours', icon: const Icon(Icons.clear), onPressed: () => _set({'dndFrom': null, 'dndTo': null})),
                  ])),
              SwitchListTile(title: const Text('Favorites can still ring'), value: s['dndAllowFavorites'] == true, onChanged: (v) => _set({'dndAllowFavorites': v})),
              ListTile(title: const Text('Auto-reply while DND'), subtitle: Text(s['autoReply'] ?? 'Off'),
                  onTap: () async { final t = await _ask('Auto-reply text', s['autoReply'], hint: "I'm busy, I'll text you back"); if (t != null) _set({'autoReply': t.isEmpty ? null : t}); }),
              const Divider(),
              const ListTile(title: Text('Calls', style: TextStyle(fontWeight: FontWeight.bold))),
              ListTile(title: const Text('Call forwarding'), subtitle: Text(switch (s['forwardTo']) { null => 'Off', 'voicemail' => 'Always to voicemail', 'discord' => 'Only ring in Discord', final v => 'To $v' }),
                  onTap: () async {
                    final v = await showDialog<String>(context: context, builder: (c) => SimpleDialog(title: const Text('Forward calls'), children: [
                      SimpleDialogOption(onPressed: () => Navigator.pop(c, 'off'), child: const Text('Off (ring normally)')),
                      SimpleDialogOption(onPressed: () => Navigator.pop(c, 'voicemail'), child: const Text('Always to voicemail')),
                      SimpleDialogOption(onPressed: () => Navigator.pop(c, 'discord'), child: const Text('Only ring in Discord')),
                      SimpleDialogOption(onPressed: () => Navigator.pop(c, 'number'), child: const Text('To another LocalPhone number…')),
                    ]));
                    if (v == 'off') _set({'forwardTo': null});
                    if (v == 'voicemail' || v == 'discord') _set({'forwardTo': v});
                    if (v == 'number') { final n = await _ask('Forward to number', null, hint: '+1 202 555 0142'); if (n != null && n.isNotEmpty) _set({'forwardTo': n}); }
                  }),
              ListTile(title: const Text('Ring for'), subtitle: Slider(value: (s['ringSeconds'] as num).toDouble(), min: 10, max: 60, divisions: 10, label: '${s['ringSeconds']}s',
                  onChanged: (v) => setState(() => s['ringSeconds'] = v.round()), onChangeEnd: (v) => _set({'ringSeconds': v.round()})),
                  trailing: Text('${s['ringSeconds']}s before voicemail')),
              SwitchListTile(title: const Text('Record my calls'), subtitle: const Text('Both sides hear "This call is being recorded"'), value: s['recordCalls'] == true, onChanged: (v) => _set({'recordCalls': v})),
              const Divider(),
              const ListTile(title: Text('Sounds', style: TextStyle(fontWeight: FontWeight.bold))),
              ListTile(title: const Text('Ringtone'), trailing: DropdownButton<String>(value: Sounds.ringtone,
                  items: [for (final e in Sounds.ringtones.entries) DropdownMenuItem(value: e.key, child: Text(e.value))],
                  onChanged: (v) { setState(() => Sounds.ringtone = v!); Sounds.save(); Sounds.startRinging().then((_) => Future.delayed(const Duration(seconds: 2), Sounds.stopRinging)); })),
              ListTile(leading: const Icon(Icons.library_music), title: const Text('Use my own ringtone'), subtitle: const Text('Pick an audio file from this device'), onTap: _ownRingtone),
              if (Platform.isAndroid)
                ListTile(title: const Text('Vibration'), trailing: DropdownButton<String>(value: Sounds.vibration,
                    items: [for (final e in Sounds.vibrations.entries) DropdownMenuItem(value: e.key, child: Text(e.value))],
                    onChanged: (v) { setState(() => Sounds.vibration = v!); Sounds.save(); })),
              ListTile(title: const Text('Volume'), subtitle: Slider(value: Sounds.volume, onChanged: (v) => setState(() => Sounds.volume = v), onChangeEnd: (_) => Sounds.save())),
              SwitchListTile(title: const Text('Keypad tones'), value: Sounds.keypadTones, onChanged: (v) { setState(() => Sounds.keypadTones = v); Sounds.save(); }),
              SwitchListTile(title: const Text('Message & voicemail sounds'), value: Sounds.messageSounds, onChanged: (v) { setState(() => Sounds.messageSounds = v); Sounds.save(); }),
              const Divider(),
              const ListTile(title: Text('Notifications & privacy', style: TextStyle(fontWeight: FontWeight.bold))),
              for (final l in _linked)
                CheckboxListTile(
                  title: Text('Notify on ${l['platform']}'),
                  value: s['notifyPlatforms'] == null || (s['notifyPlatforms'] as List).contains(l['platform']),
                  onChanged: (v) {
                    final all = _linked.map((x) => x['platform'] as String).toSet();
                    final cur = s['notifyPlatforms'] == null ? all : (s['notifyPlatforms'] as List).cast<String>().toSet();
                    v == true ? cur.add(l['platform']) : cur.remove(l['platform']);
                    _set({'notifyPlatforms': cur.length == all.length ? null : cur.toList()});
                  }),
              SwitchListTile(title: const Text('List me in the LocalPhone directory'), value: s['listed'] == true, onChanged: (v) => _set({'listed': v})),
              ListTile(title: const Text('Number format'), trailing: DropdownButton<String>(value: s['displayFormat'],
                  items: const [DropdownMenuItem(value: 'auto', child: Text('Automatic')), DropdownMenuItem(value: 'international', child: Text('+44 7700 900123')), DropdownMenuItem(value: 'local', child: Text('07700 900123'))],
                  onChanged: (v) => _set({'displayFormat': v}))),
              const Divider(),
              const ListTile(title: Text('Smart home', style: TextStyle(fontWeight: FontWeight.bold))),
              ListTile(title: const Text('Webhook (Home Assistant)'), subtitle: Text(s['webhookUrl'] ?? 'Off'),
                  onTap: () async { final t = await _ask('Webhook URL', s['webhookUrl'], hint: 'http://homeassistant:8123/api/webhook/localphone'); if (t != null) _set({'webhookUrl': t.isEmpty ? null : t}); }),
              ListTile(leading: const Icon(Icons.key), title: const Text('Create API token'), subtitle: const Text('For Home Assistant, scripts'), onTap: _newToken),
              const SizedBox(height: 32),
            ]),
    );
  }
}
