import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import '../api.dart';
import 'trust.dart';

/// Server admin: people (role, extension, numbers), abuse reports, number pool, hold music.
class AdminScreen extends StatefulWidget {
  final Api api;
  const AdminScreen({super.key, required this.api});
  @override
  State<AdminScreen> createState() => _AdminScreenState();
}

class _AdminScreenState extends State<AdminScreen> {
  List<Map<String, dynamic>> _users = [], _reports = [], _usage = [];
  Map<String, dynamic> _music = {'enabled': false, 'tracks': []};
  String _q = '';

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() => _try(() async {
        _users = await widget.api.adminUsers(_q);
        _reports = await widget.api.adminReports();
        _usage = await widget.api.adminUsage();
        _music = await widget.api.holdMusic();
        if (mounted) setState(() {});
      });

  Future<void> _try(Future<void> Function() f) async {
    try {
      await f();
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
    }
  }

  Future<String?> _ask(String title, String label, [String initial = '']) {
    final c = TextEditingController(text: initial);
    return showDialog<String>(context: context, builder: (ctx) => AlertDialog(
      title: Text(title), content: TextField(controller: c, autofocus: true, decoration: InputDecoration(labelText: label)),
      actions: [
        TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('Cancel')),
        FilledButton(onPressed: () => Navigator.pop(ctx, c.text.trim()), child: const Text('OK')),
      ]));
  }

  Future<void> _act(Map<String, dynamic> u, String a) => _try(() async {
        final name = u['username'] as String;
        if (a.startsWith('role:')) await widget.api.adminRole(name, a.substring(5));
        if (a == 'ext') {
          final e = await _ask('Support extension', '2-4 digits starting with 4-9 (empty = none)', '${u['extension'] ?? ''}');
          if (e == null) return;
          await widget.api.adminExtension(name, e);
        }
        if (a == 'assign') {
          final n = await _ask('Assign a number to $name', '+12025550142');
          if (n == null || n.isEmpty) return;
          await widget.api.adminNumber('assign', n, username: name);
        }
        if (a == 'credits') {
          final n = int.tryParse(await _ask('Give credits to $name', 'How many? (-10 takes 10 away)') ?? '');
          if (n == null) return;
          await widget.api.adminCredits(name, n);
        }
        if (a.startsWith('flag:')) {
          final p = a.split(':');
          await widget.api.flagNumber(p[2], p[1].isEmpty ? null : p[1]);
        }
        if (a.startsWith('verify:')) {
          final b = await _ask('Verified business name', 'Check who they are first (empty = not verified)', '${u['verifiedName'] ?? ''}');
          if (b == null) return;
          await widget.api.verifyBusiness(a.substring(7), b);
        }
        if (!mounted) return;
        if (a.startsWith('revoke:')) {
          final ok = await showDialog<bool>(context: context, builder: (c) => AlertDialog(
            title: Text('Take ${a.substring(7)} away from $name?'),
            content: const Text('Their calls, texts and voicemail on this number stop now.'),
            actions: [
              TextButton(onPressed: () => Navigator.pop(c, false), child: const Text('Cancel')),
              FilledButton(onPressed: () => Navigator.pop(c, true), child: const Text('Revoke')),
            ]));
          if (ok != true) return;
          await widget.api.adminNumber('revoke', a.substring(7));
        }
        await _load();
      });

  Future<void> _addTrack() => _try(() async {
        final f = (await FilePicker.platform.pickFiles(withData: true, type: FileType.custom, allowedExtensions: ['wav']))?.files.firstOrNull;
        if (f?.bytes == null) return;
        await widget.api.addHoldMusic(f!.name, f.bytes!);
        await _load();
      });

  @override
  Widget build(BuildContext context) => DefaultTabController(
        length: 4,
        child: Scaffold(
          appBar: AppBar(title: const Text('Admin'), bottom: const TabBar(isScrollable: true, tabs: [Tab(text: 'People'), Tab(text: 'Reports'), Tab(text: 'Numbers'), Tab(text: 'Hold music')])),
          body: TabBarView(children: [
            ListView(children: [
              Padding(padding: const EdgeInsets.all(12), child: TextField(decoration: const InputDecoration(labelText: 'Search people', prefixIcon: Icon(Icons.search)), onSubmitted: (v) { _q = v; _load(); })),
              for (final u in _users)
                ListTile(
                  title: Text('${u['displayName']} (@${u['username']})'),
                  subtitle: Text(['${u['role']}${u['extension'] != null ? ', ext. ${u['extension']}' : ''}', if (u['verifiedName'] != null) '✔ Verified: ${u['verifiedName']}',
                    for (final n in u['numbers'] as List) '${n['display']}${n['warning'] != null ? '  ⚠️ ${n['warning']}' : ''}'].join('\n')),
                  trailing: PopupMenuButton<String>(
                    tooltip: 'Manage ${u['username']}',
                    onSelected: (a) => _act(u, a),
                    itemBuilder: (_) => [
                      for (final r in ['user', 'staff', 'admin']) if (r != u['role']) PopupMenuItem(value: 'role:$r', child: Text('Make $r')),
                      const PopupMenuItem(value: 'ext', child: Text('Set extension')),
                      const PopupMenuItem(value: 'credits', child: Text('Give credits')),
                      const PopupMenuItem(value: 'assign', child: Text('Assign number')),
                      if ((u['numbers'] as List).isNotEmpty) PopupMenuItem(value: 'verify:${u['numbers'][0]['e164']}', child: const Text('Verify business name')),
                      for (final n in u['numbers'] as List) ...[
                        for (final w in staffWarnings) PopupMenuItem(value: 'flag:$w:${n['e164']}', child: Text('Flag ${n['display']} as $w')),
                        if (n['warning'] != null) PopupMenuItem(value: 'flag::${n['e164']}', child: Text('Remove warning from ${n['display']}')),
                      ],
                      for (final n in u['numbers'] as List) PopupMenuItem(value: 'revoke:${n['e164']}', child: Text('Revoke ${n['display']}')),
                    ],
                  ),
                ),
            ]),
            ListView(children: [
              if (_reports.isEmpty) const ListTile(title: Text('No reports')),
              for (final r in _reports)
                ListTile(trailing: PopupMenuButton<String>(
                    tooltip: 'Warn people about ${r['e164']}', icon: Icon(r['warning'] != null ? Icons.warning_amber : Icons.more_vert),
                    onSelected: (w) => _try(() async { await widget.api.flagNumber(r['e164'], w.isEmpty ? null : w, note: '${r['reason']}'); await _load(); }),
                    itemBuilder: (_) => [
                      for (final w in staffWarnings) PopupMenuItem(value: w, child: Text('Flag as $w')),
                      if (r['warning'] != null) const PopupMenuItem(value: '', child: Text('Remove warning')),
                    ]),
                    leading: const Icon(Icons.flag), title: Text('${r['e164']}'), subtitle: Text('${r['reason']}${r['created_at'] == null ? '\nPlease check this number' : '\n${DateTime.fromMillisecondsSinceEpoch(r['created_at']).toString().substring(0, 16)}'}')),
            ]),
            ListView(children: [
              for (final c in _usage)
                for (final r in c['ranges'] as List)
                  ListTile(title: Text(r['range']), subtitle: LinearProgressIndicator(value: (r['full'] as num).toDouble(), semanticsLabel: '${r['range']} used'), trailing: Text('${r['used']} / ${r['total']}')),
            ]),
            ListView(children: [
              if (_music['enabled'] != true) const ListTile(title: Text('Uploads are off. Set LOCALPHONE_MOH_DIR on the server.')),
              for (final t in (_music['tracks'] as List).cast<String>())
                ListTile(
                  leading: const Icon(Icons.music_note), title: Text(t),
                  trailing: t.startsWith('custom-') ? IconButton(tooltip: 'Delete $t', icon: const Icon(Icons.delete), onPressed: () => _try(() async { await widget.api.deleteHoldMusic(t); await _load(); })) : null,
                ),
              if (_music['enabled'] == true)
                ListTile(leading: const Icon(Icons.add), title: const Text('Add a track'), subtitle: const Text('16-bit WAV, up to 10 MB. Only music you have the rights to.'), onTap: _addTrack),
            ]),
          ]),
        ),
      );
}
