import 'package:flutter/material.dart';
import '../api.dart';
import '../sip.dart';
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

  Future<void> _call(String e164) async {
    if (widget.sip.registered) {
      await widget.sip.call(e164.replaceFirst('+', ''));
    } else {
      final r = await widget.api.clickToCall(e164);
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(r['message'] ?? 'Calling…')));
    }
  }

  Future<void> _edit([Map<String, dynamic>? c]) async {
    final number = TextEditingController(text: c?['e164']);
    final name = TextEditingController(text: c?['name']);
    var fav = c?['favorite'] == true;
    final speed = TextEditingController(text: c?['speedDial']?.toString() ?? '');
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => StatefulBuilder(builder: (ctx, set) => AlertDialog(
        title: Text(c == null ? 'New contact' : 'Edit contact'),
        content: Column(mainAxisSize: MainAxisSize.min, children: [
          TextField(controller: number, enabled: c == null, decoration: const InputDecoration(labelText: 'LocalPhone number')),
          TextField(controller: name, decoration: const InputDecoration(labelText: 'Name')),
          TextField(controller: speed, keyboardType: TextInputType.number, decoration: const InputDecoration(labelText: 'Speed dial (2-9, optional)')),
          SwitchListTile(value: fav, onChanged: (v) => set(() => fav = v), title: const Text('Favorite (rings during Do Not Disturb)')),
        ]),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
          FilledButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('Save')),
        ],
      )),
    );
    if (ok != true) return;
    try {
      await widget.api.saveContact(number.text, name.text, favorite: fav, speedDial: int.tryParse(speed.text));
      reload();
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(e.toString())));
    }
  }

  IconData _callIcon(Map<String, dynamic> c) {
    if (c['direction'] == 'out') return Icons.call_made;
    return c['result'] == 'dialed' ? Icons.call_received : Icons.call_missed;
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
              for (final c in _contacts)
                ListTile(
                  leading: CircleAvatar(child: Icon(c['verified'] == true ? Icons.support_agent : Icons.person)),
                  title: Row(children: [
                    Flexible(child: Text(c['name'])),
                    if (c['verified'] == true) const Padding(padding: EdgeInsets.only(left: 4), child: Icon(Icons.verified, size: 18, color: Colors.blue)),
                    if (c['favorite'] == true && c['verified'] != true) const Padding(padding: EdgeInsets.only(left: 4), child: Icon(Icons.star, size: 16)),
                  ]),
                  subtitle: Text('${c['flag'] ?? ''} ${c['display']}${c['speedDial'] != null ? '  •  speed dial ${c['speedDial']}' : ''}'),
                  trailing: Row(mainAxisSize: MainAxisSize.min, children: [
                    IconButton(icon: const Icon(Icons.chat_bubble_outline), onPressed: () =>
                        Navigator.push(context, MaterialPageRoute(builder: (_) => ConversationScreen(api: widget.api, other: c['e164'])))),
                    IconButton(icon: const Icon(Icons.call), onPressed: () => _call(c['e164'])),
                  ]),
                  onLongPress: c['removable'] == true ? () async {
                    final a = await showModalBottomSheet<String>(context: context, builder: (_) => Column(mainAxisSize: MainAxisSize.min, children: [
                      ListTile(leading: const Icon(Icons.edit), title: const Text('Edit'), onTap: () => Navigator.pop(context, 'edit')),
                      ListTile(leading: const Icon(Icons.block), title: const Text('Block'), onTap: () => Navigator.pop(context, 'block')),
                      ListTile(leading: const Icon(Icons.flag), title: const Text('Report'), onTap: () => Navigator.pop(context, 'report')),
                      ListTile(leading: const Icon(Icons.delete), title: const Text('Delete'), onTap: () => Navigator.pop(context, 'delete')),
                    ]));
                    if (a == 'edit') _edit(c);
                    if (a == 'block') await widget.api.block(c['e164']);
                    if (a == 'report') await widget.api.report(c['e164'], 'Reported from contacts');
                    if (a == 'delete') { await widget.api.removeContact(c['e164']); reload(); }
                  } : null,
                ),
            ]),
          ),
          RefreshIndicator(
            onRefresh: reload,
            child: ListView(children: [
              if (_calls.isEmpty) const Padding(padding: EdgeInsets.all(48), child: Center(child: Text('No calls yet'))),
              for (final c in _calls)
                ListTile(
                  leading: Icon(_callIcon(c), color: _callIcon(c) == Icons.call_missed ? Colors.red : null),
                  title: Text(c['name'] ?? c['display']),
                  subtitle: Text('${c['flag'] ?? ''} ${c['display']} • ${DateTime.fromMillisecondsSinceEpoch(c['startedAt']).toLocal().toString().substring(0, 16)}'),
                  trailing: IconButton(icon: const Icon(Icons.call), onPressed: () => _call(c['number'])),
                ),
            ]),
          ),
        ]),
        floatingActionButton: FloatingActionButton(onPressed: () => _edit(), child: const Icon(Icons.person_add)),
      ),
    );
  }
}
