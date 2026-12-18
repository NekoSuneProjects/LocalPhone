import 'package:flutter/material.dart';
import '../api.dart';
import 'trust.dart';
import '../sip.dart';
import '../sounds.dart';
import 'messages.dart';

/// Contacts (LocalPhone Support is always pinned + verified) and recent calls.
class ContactsScreen extends StatefulWidget {
  final Api api;
  final SipService sip;
  const ContactsScreen({super.key, required this.api, required this.sip});
  @override
  State<ContactsScreen> createState() => ContactsScreenState();
}

class ContactsScreenState extends State<ContactsScreen> {
  List<Map<String, dynamic>> _contacts = [];
  List<Map<String, dynamic>> _calls = [];

  @override
  void initState() {
    super.initState();
    reload();
  }

  Future<void> reload() async {
    try {
      final c = await widget.api.contacts();
      final h = await widget.api.calls();
      if (mounted) setState(() { _contacts = c; _calls = h; });
    } catch (_) {}
  }

  void _snack(Object s) {
    if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$s')));
  }

  Future<void> _call(String e164) async {
    if (!e164.startsWith('+')) return;
    try {
      if (await widget.sip.ready()) {
        await widget.sip.call(e164.replaceFirst('+', ''), title: widget.api.nameOf(e164));
      } else {
        _snack((await widget.api.clickToCall(e164))['message'] ?? 'Calling…');
      }
    } catch (e) {
      _snack(e);
    }
  }

  /// People who chose to be listed.
  Future<void> _directory() async {
    final q = TextEditingController();
    var results = <Map<String, dynamic>>[];
    var searched = false;
    final pick = await showDialog<Map<String, dynamic>>(
      context: context,
      builder: (ctx) => StatefulBuilder(builder: (ctx, set) {
        Future<void> go() async {
          if (q.text.trim().length < 2) return;
          try {
            results = await widget.api.directory(q.text.trim());
            searched = true;
            if (ctx.mounted) set(() {});
          } catch (e) {
            _snack(e);
          }
        }
        return AlertDialog(
          title: const Text('Find people'),
          content: SizedBox(width: 360, height: 320, child: Column(children: [
            TextField(controller: q, autofocus: true, onSubmitted: (_) => go(), decoration: InputDecoration(labelText: 'Name', suffixIcon: IconButton(tooltip: 'Search', icon: const Icon(Icons.search), onPressed: go))),
            Expanded(child: ListView(children: [
              if (searched && results.isEmpty) const ListTile(title: Text('Nobody found. Only people who turned on "List me" show up here.')),
              for (final r in results) ListTile(title: Text(r['name']), subtitle: Text('${r['flag']} ${r['display']}'), onTap: () => Navigator.pop(ctx, r)),
            ])),
          ])),
          actions: [TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('Close'))],
        );
      }),
    );
    if (pick != null) _edit({'e164': pick['e164'], 'name': pick['name']});
  }

  Future<void> _edit([Map<String, dynamic>? c]) async {
    if (await editContact(context, widget.api, c)) reload();
  }

  IconData _callIcon(Map<String, dynamic> c) {
    if (c['direction'] == 'out') return Icons.call_made;
    return c['result'] == 'answered' ? Icons.call_received : Icons.call_missed;
  }

  String _result(Map<String, dynamic> c) {
    if (c['live'] != null) return c['live'] == 'ringing' ? 'Ringing…' : 'In a call now';
    final out = c['direction'] == 'out';
    final secs = (c['durationS'] as num?)?.toInt() ?? 0;
    return switch (c['result']) {
      'answered' => '${out ? 'Outgoing' : 'Incoming'}, ${secs ~/ 60}:${(secs % 60).toString().padLeft(2, '0')}',
      'voicemail' => 'Voicemail',
      'busy' => 'Busy',
      'missed' || 'dnd' => out ? 'No answer' : 'Missed',
      'blocked' || 'blocked_by_user' => 'Blocked',
      'not_in_service' || 'invalid' => 'Not in service',
      _ => out ? 'Outgoing' : 'Incoming',
    };
  }

  @override
  Widget build(BuildContext context) {
    return DefaultTabController(
      length: 2,
      child: Scaffold(
        appBar: const TabBar(tabs: [Tab(text: 'Contacts'), Tab(text: 'Recents')]),
        body: TabBarView(children: [
          RefreshIndicator(
            onRefresh: reload,
            child: ListView(children: [
              ListTile(leading: const Icon(Icons.person_search), title: const Text('Find people'), onTap: _directory),
              for (final c in _contacts)
                ListTile(
                  leading: CircleAvatar(child: Icon(c['verified'] == true ? Icons.support_agent : Icons.person)),
                  title: Row(children: [
                    Flexible(child: Text(c['name'])),
                    if (c['verified'] == true) const Padding(padding: EdgeInsets.only(left: 4), child: Icon(Icons.verified, size: 18, color: Colors.blue, semanticLabel: 'Verified')),
                    if (c['warning'] != null || c['business'] != null) Padding(padding: const EdgeInsets.only(left: 4), child: TrustIcon(warning: c['warning'], verified: c['business'] != null)),
                    if (c['favorite'] == true && c['verified'] != true) const Padding(padding: EdgeInsets.only(left: 4), child: Icon(Icons.star, size: 16, semanticLabel: 'Favorite')),
                  ]),
                  subtitle: Text('${c['flag'] ?? ''} ${widget.api.pretty(c['e164'])}${c['speedDial'] != null ? '  •  speed dial ${c['speedDial']}' : ''}'),
                  trailing: Row(mainAxisSize: MainAxisSize.min, children: [
                    IconButton(tooltip: 'Text ${c['name']}', icon: const Icon(Icons.chat_bubble_outline), onPressed: () =>
                        Navigator.push(context, MaterialPageRoute(builder: (_) => ConversationScreen(api: widget.api, sip: widget.sip, other: c['e164'], title: c['name'])))),
                    IconButton(tooltip: 'Call ${c['name']}', icon: const Icon(Icons.call), onPressed: () => _call(c['e164'])),
                    if (c['removable'] == true)
                      PopupMenuButton<String>(
                        tooltip: 'More for ${c['name']}',
                        onSelected: (a) async {
                          try {
                            if (a == 'edit') return _edit(c);
                            if (a == 'block') { await widget.api.block(c['e164']); _snack('Blocked ${c['name']}'); }
                            if (a == 'report') { await widget.api.report(c['e164'], 'Reported from contacts'); _snack('Reported. Thank you.'); }
                            if (a == 'delete') { await widget.api.removeContact(c['e164']); reload(); }
                          } catch (e) {
                            _snack(e);
                          }
                        },
                        itemBuilder: (_) => const [
                          PopupMenuItem(value: 'edit', child: Text('Edit')), PopupMenuItem(value: 'block', child: Text('Block')),
                          PopupMenuItem(value: 'report', child: Text('Report')), PopupMenuItem(value: 'delete', child: Text('Delete')),
                        ],
                      ),
                  ]),
                ),
            ]),
          ),
          RefreshIndicator(
            onRefresh: reload,
            child: ListView(children: [
              if (_calls.isEmpty) const Padding(padding: EdgeInsets.all(48), child: Center(child: Text('No calls yet'))),
              for (final c in _calls)
                ListTile(
                  leading: ExcludeSemantics(child: Icon(_callIcon(c), color: _callIcon(c) == Icons.call_missed ? Colors.red : null)),
                  title: Text(widget.api.contactFor(c['number'])?['name'] ?? c['name'] ?? c['display']),
                  subtitle: Text('${_result(c)} • ${c['flag'] ?? ''} ${widget.api.pretty(c['number'])} • ${DateTime.fromMillisecondsSinceEpoch(c['startedAt']).toLocal().toString().substring(0, 16)}'),
                  trailing: Row(mainAxisSize: MainAxisSize.min, children: [
                    if ((c['number'] as String).startsWith('+') && widget.api.contactFor(c['number']) == null)
                      IconButton(tooltip: 'Save contact', icon: const Icon(Icons.person_add_alt), onPressed: () => _edit({'e164': c['number'], 'name': c['name']})),
                    IconButton(tooltip: 'Call back', icon: const Icon(Icons.call), onPressed: () => _call(c['number'])),
                  ]),
                ),
            ]),
          ),
        ]),
        floatingActionButton: FloatingActionButton(heroTag: 'contact', tooltip: 'New contact', onPressed: () => _edit(), child: const Icon(Icons.person_add)),
      ),
    );
  }
}

/// Add or change a contact. `c` can be only a number ({'e164': ...}). True if it was saved.
Future<bool> editContact(BuildContext context, Api api, [Map<String, dynamic>? c]) async {
  final number = TextEditingController(text: c?['e164']);
  final name = TextEditingController(text: c?['name']);
  var fav = c?['favorite'] == true;
  var tone = Sounds.ringtones.containsKey(c?['ringtone']) ? c!['ringtone'] as String : '';
  final speed = TextEditingController(text: c?['speedDial']?.toString() ?? '');
  final known = c != null && api.contactFor(c['e164'] ?? '') != null;
  final ok = await showDialog<bool>(
    context: context,
    builder: (ctx) => StatefulBuilder(builder: (ctx, set) => AlertDialog(
      title: Text(known ? 'Edit contact' : 'New contact'),
      content: SingleChildScrollView(child: Column(mainAxisSize: MainAxisSize.min, children: [
        TextField(controller: number, enabled: c == null, decoration: const InputDecoration(labelText: 'LocalPhone number')),
        TextField(controller: name, decoration: const InputDecoration(labelText: 'Name')),
        TextField(controller: speed, keyboardType: TextInputType.number, decoration: const InputDecoration(labelText: 'Speed dial (2-9, optional)')),
        SwitchListTile(value: fav, onChanged: (v) => set(() => fav = v), title: const Text('Favorite (rings during Do Not Disturb)')),
        DropdownButtonFormField<String>(
          initialValue: tone,
          decoration: const InputDecoration(labelText: 'Ringtone'),
          items: [const DropdownMenuItem(value: '', child: Text('Default')), for (final r in Sounds.ringtones.entries) DropdownMenuItem(value: r.key, child: Text(r.value))],
          onChanged: (v) => tone = v ?? '',
        ),
      ])),
      actions: [
        TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
        FilledButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('Save')),
      ],
    )),
  );
  if (ok != true) return false;
  try {
    await api.saveContact(number.text, name.text, favorite: fav, speedDial: int.tryParse(speed.text), ringtone: tone.isEmpty ? null : tone);
    await api.contacts();
    return true;
  } catch (e) {
    if (context.mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(e.toString())));
    return false;
  }
}
