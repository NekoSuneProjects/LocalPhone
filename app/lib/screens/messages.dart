import 'dart:async';
import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:mime/mime.dart';
import 'package:url_launcher/url_launcher.dart';
import '../api.dart';
import 'trust.dart';
import '../sip.dart';
import 'card_composer.dart';
import 'contacts.dart' show editContact;
import 'emergency.dart';
import 'rich.dart';

class MessagesScreen extends StatefulWidget {
  final Api api;
  final SipService sip;
  const MessagesScreen({super.key, required this.api, required this.sip});
  @override
  State<MessagesScreen> createState() => MessagesScreenState();
}

class MessagesScreenState extends State<MessagesScreen> {
  List<Map<String, dynamic>> _all = [];
  List<Map<String, dynamic>> _groups = [];
  Map<String, Map<String, dynamic>> _settings = {};
  bool _showArchived = false;

  @override
  void initState() {
    super.initState();
    reload();
  }

  Future<void> reload() async {
    try {
      final m = await widget.api.messages();
      final g = await widget.api.groups();
      final t = await widget.api.threads();
      if (mounted) setState(() { _all = m; _groups = g; _settings = t; });
    } catch (_) {}
  }

  Set<String> get _mine => (widget.api.me?.numbers ?? []).map((n) => n.e164).toSet();

  @override
  Widget build(BuildContext context) {
    final threads = <String, Map<String, dynamic>>{};
    for (final m in _all) {
      final key = m['group_id'] != null
          ? 'group:${m['group_id']}'
          : (_mine.contains(m['from_e164']) ? m['to_e164'] as String : m['from_e164'] as String);
      threads.putIfAbsent(key, () => m);
    }
    for (final g in _groups) {
      threads.putIfAbsent('group:${g['id']}', () => {'body': '${(g['members'] as List).length} members', 'group_id': g['id']});
    }
    String title(String key) {
      if (!key.startsWith('group:')) return widget.api.nameOf(key);
      final id = int.parse(key.substring(6));
      return '👥 ${_groups.where((g) => g['id'] == id).firstOrNull?['name'] ?? 'Group'}';
    }

    bool flag(String key, String f) => _settings[key]?[f] == 1;
    bool muted(String key) => ((_settings[key]?['muted_until'] as num?) ?? 0) > DateTime.now().millisecondsSinceEpoch;
    final shown = threads.entries.where((e) => flag(e.key, 'archived') == _showArchived).toList();
    final ordered = [...shown.where((e) => flag(e.key, 'pinned')), ...shown.where((e) => !flag(e.key, 'pinned'))];
    final archived = threads.keys.where((k) => flag(k, 'archived')).length;

    return Scaffold(
      body: RefreshIndicator(
        onRefresh: reload,
        child: ListView(children: [
          if (archived > 0 || _showArchived)
            ListTile(leading: Icon(_showArchived ? Icons.arrow_back : Icons.archive_outlined), title: Text(_showArchived ? 'Back to messages' : 'Archived ($archived)'),
                onTap: () => setState(() => _showArchived = !_showArchived)),
          ListTile(leading: const Icon(Icons.search), title: const Text('Search messages'), onTap: _search),
          if (ordered.isEmpty) const Padding(padding: EdgeInsets.all(48), child: Center(child: Text('No messages yet'))),
          for (final e in ordered)
            ListTile(
              leading: ExcludeSemantics(child: CircleAvatar(child: Icon(e.key.startsWith('group:') ? Icons.group : Icons.person))),
              title: Row(children: [
                Flexible(child: Text(title(e.key), overflow: TextOverflow.ellipsis)),
                if (flag(e.key, 'pinned')) const Padding(padding: EdgeInsets.only(left: 6), child: Icon(Icons.push_pin, size: 14, semanticLabel: 'Pinned')),
                if (muted(e.key)) const Padding(padding: EdgeInsets.only(left: 6), child: Icon(Icons.notifications_off, size: 14, semanticLabel: 'Muted')),
              ]),
              subtitle: Text(
                  (e.value['deleted_at'] != null ? '(deleted)' : (e.value['body'] as String?)?.isNotEmpty == true ? e.value['body'] : _summary(e.value)),
                  maxLines: 1, overflow: TextOverflow.ellipsis),
              trailing: e.value['read_at'] == null && e.value['from_e164'] != null && !_mine.contains(e.value['from_e164']) ? const Icon(Icons.circle, size: 10, semanticLabel: 'Unread') : null,
              onTap: () => _open(e.key, title(e.key)),
              onLongPress: () => _threadMenu(e.key, flag(e.key, 'pinned'), flag(e.key, 'archived'), muted(e.key)),
            ),
        ]),
      ),
      floatingActionButton: Column(mainAxisSize: MainAxisSize.min, children: [
        FloatingActionButton.small(heroTag: 'grp', tooltip: 'New group', onPressed: _newGroup, child: const Icon(Icons.group_add)),
        const SizedBox(height: 8),
        FloatingActionButton(heroTag: 'msg', tooltip: 'New message', onPressed: _newMessage, child: const Icon(Icons.edit)),
      ]),
    );
  }

  static String _summary(Map<String, dynamic> m) {
    final r = m['rich'] as Map?;
    if (r?['card'] != null) return '🃏 ${r!['card']['title']}';
    if (r?['carousel'] != null) return '🃏 ${(r!['carousel'] as List).length} cards';
    if (r?['location'] != null) return '📍 Location';
    if (r?['voiceNote'] != null) return '🎤 Voice note';
    return '📎 Attachment';
  }

  Future<void> _threadMenu(String peer, bool pinned, bool archived, bool muted) async {
    final a = await showModalBottomSheet<String>(context: context, builder: (_) => Column(mainAxisSize: MainAxisSize.min, children: [
      ListTile(leading: const Icon(Icons.push_pin), title: Text(pinned ? 'Unpin' : 'Pin'), onTap: () => Navigator.pop(context, 'pin')),
      ListTile(leading: const Icon(Icons.notifications_off), title: Text(muted ? 'Unmute' : 'Mute for 8 hours'), onTap: () => Navigator.pop(context, 'mute')),
      ListTile(leading: const Icon(Icons.archive), title: Text(archived ? 'Move out of archive' : 'Archive'), onTap: () => Navigator.pop(context, 'archive')),
    ]));
    try {
      if (a == 'pin') await widget.api.threadSettings(peer, pinned: !pinned);
      if (a == 'mute') await widget.api.threadSettings(peer, unmute: muted, mutedUntil: muted ? null : DateTime.now().add(const Duration(hours: 8)).millisecondsSinceEpoch);
      if (a == 'archive') await widget.api.threadSettings(peer, archived: !archived);
      if (a != null) reload();
    } on ApiException catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(e.message)));
    }
  }

  Future<void> _open(String key, String title) async {
    await Navigator.push(context, MaterialPageRoute(builder: (_) => ConversationScreen(
      api: widget.api, sip: widget.sip, other: key.startsWith('group:') ? null : key,
      groupId: key.startsWith('group:') ? int.parse(key.substring(6)) : null, title: title)));
    reload();
  }

  Future<void> _search() async {
    final c = TextEditingController();
    final q = await showDialog<String>(context: context, builder: (ctx) => AlertDialog(
      title: const Text('Search'), content: TextField(controller: c, autofocus: true, decoration: const InputDecoration(labelText: 'Text to find'), onSubmitted: (v) => Navigator.pop(ctx, v)),
      actions: [TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('Cancel')), FilledButton(onPressed: () => Navigator.pop(ctx, c.text), child: const Text('Search'))]));
    if (q == null || q.trim().length < 2) return;
    final List<Map<String, dynamic>> res;
    try {
      res = await widget.api.search(q.trim());
    } on ApiException catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(e.message)));
      return;
    }
    if (!mounted) return;
    showModalBottomSheet(context: context, builder: (_) => ListView(children: [
      for (final m in res) ListTile(title: Text(m['body']), subtitle: Text(_mine.contains(m['from_e164']) ? 'You' : widget.api.nameOf(m['from_e164'])), onTap: () {
        Navigator.pop(context);
        final key = m['group_id'] != null ? 'group:${m['group_id']}' : (_mine.contains(m['from_e164']) ? m['to_e164'] as String : m['from_e164'] as String);
        _open(key, key.startsWith('group:') ? 'Group' : widget.api.nameOf(key));
      }),
      if (res.isEmpty) const ListTile(title: Text('No results')),
    ]));
  }

  Future<void> _newGroup() async {
    final name = TextEditingController();
    final members = TextEditingController();
    final ok = await showDialog<bool>(context: context, builder: (ctx) => AlertDialog(
      title: const Text('New group'),
      content: Column(mainAxisSize: MainAxisSize.min, children: [
        TextField(controller: name, decoration: const InputDecoration(labelText: 'Group name')),
        TextField(controller: members, decoration: const InputDecoration(labelText: 'Numbers (comma separated)')),
      ]),
      actions: [TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('Cancel')), FilledButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('Create'))]));
    if (ok != true) return;
    try {
      final g = await widget.api.createGroup(name.text, members.text.split(RegExp(r'[,\n]')).map((s) => s.trim()).where((s) => s.isNotEmpty).toList());
      await reload();
      if (mounted) _open('group:${g['id']}', '👥 ${g['name']}');
    } on ApiException catch (e) {
      if (!mounted) return;
      if (e.isEmergency) { showEmergencyDialog(context, members.text, e.message); } else { ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(e.message))); }
    }
  }

  Future<void> _newMessage() async {
    final c = TextEditingController();
    final to = await showDialog<String>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('New message'),
        content: TextField(controller: c, autofocus: true, keyboardType: TextInputType.phone, decoration: const InputDecoration(labelText: 'Number (or 611 for support)')),
        actions: [TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('Cancel')), FilledButton(onPressed: () => Navigator.pop(ctx, c.text), child: const Text('Next'))],
      ),
    );
    if (to == null || to.trim().isEmpty || !mounted) return;
    final DialResult r;
    try {
      r = await widget.api.dialCheck(to);
    } on ApiException catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(e.message)));
      return;
    }
    if (!mounted) return;
    if (r.kind == 'emergency') return showEmergencyDialog(context, to, r.message ?? '');
    if (r.e164 == null || r.kind == 'invalid') {
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(r.message ?? 'Not a LocalPhone number')));
      return;
    }
    _open(r.e164!, widget.api.contactFor(r.e164!)?['name'] ?? r.name ?? r.display ?? r.e164!);
  }
}

class ConversationScreen extends StatefulWidget {
  final Api api;
  final SipService sip;
  final String? other;
  final int? groupId;
  final String? title;
  const ConversationScreen({super.key, required this.api, required this.sip, this.other, this.groupId, this.title});
  @override
  State<ConversationScreen> createState() => _ConversationScreenState();
}

class _ConversationScreenState extends State<ConversationScreen> {
  final _input = TextEditingController();
  List<Map<String, dynamic>> _msgs = [];
  StreamSubscription? _sub;
  Timer? _poll;
  Timer? _soon;
  bool _otherTyping = false;
  Timer? _typingOff;
  DateTime _lastTypingSent = DateTime(2000);
  Map<String, dynamic>? _replyTo;
  final List<Map<String, String>> _attachments = []; // {id, name}

  @override
  void initState() {
    super.initState();
    _load();
    _poll = Timer.periodic(const Duration(seconds: 10), (_) => _load());
    _lookUp();
    _sub = widget.api.live.stream.listen((ev) {
      final d = (ev['data'] as Map?)?.cast<String, dynamic>() ?? const {};
      if (ev['type'] == 'typing' && (d['from'] == widget.other || (widget.groupId != null && d['group'] == widget.groupId))) {
        setState(() => _otherTyping = true);
        _typingOff?.cancel();
        _typingOff = Timer(const Duration(seconds: 4), () { if (mounted) setState(() => _otherTyping = false); });
      }
      if (ev['type'] == 'message.new') setState(() => _otherTyping = false);
      final what = d['what'];
      if (['message.new', 'message.updated', 'message.status', 'ready'].contains(ev['type']) || (ev['type'] == 'sync' && (what == 'messages' || what == 'contacts'))) {
        _soon ??= Timer(const Duration(milliseconds: 100), () { _soon = null; _load(); }); // several events at once = one reload
      }
    });
  }

  /// Is this a checked business, or a number staff warned about?
  DialResult? _who;
  Future<void> _lookUp() async {
    if (widget.other == null) return;
    try {
      final r = await widget.api.dialCheck(widget.other!);
      if (mounted) setState(() => _who = r);
    } catch (_) {/* only extra information */}
  }

  Future<void> _flag(String warning) async {
    try {
      await widget.api.flagNumber(widget.other!, warning.isEmpty ? null : warning);
      await _lookUp();
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
    }
  }

  @override
  void dispose() {
    _sub?.cancel();
    _poll?.cancel();
    _soon?.cancel();
    _typingOff?.cancel();
    super.dispose();
  }

  Set<String> get _mine => (widget.api.me?.numbers ?? []).map((n) => n.e164).toSet();

  Future<void> _load() async {
    final List<Map<String, dynamic>> m;
    try {
      m = widget.groupId != null ? await widget.api.groupMessages(widget.groupId!) : await widget.api.messages(withNumber: widget.other);
    } on ApiException {
      return; // offline: keep what we have, the next poll retries
    }
    if (!mounted) return;
    setState(() => _msgs = m);
    for (final x in m.where((x) => x['read_at'] == null && !_mine.contains(x['from_e164']) && x['group_id'] == null).take(20)) {
      widget.api.markRead(x['id']).catchError((_) {});
    }
  }

  void _onTyping(String _) {
    if (widget.other == null) return;
    if (DateTime.now().difference(_lastTypingSent).inSeconds < 3) return;
    _lastTypingSent = DateTime.now();
    widget.api.typing(widget.other!).catchError((_) {});
  }

  final _recorder = VoiceRecorder();
  bool _recording = false;

  /// Send RCS-style content (location, voice note, quick reply).
  Future<void> _sendRich(String body, {List<String>? media, Map<String, dynamic>? rich}) async {
    try {
      if (widget.groupId != null) {
        await widget.api.sendGroupRich(widget.groupId!, body, media: media, rich: rich);
      } else {
        await widget.api.sendTextWith(widget.other!, body, media: media, rich: rich);
      }
      _load();
    } on ApiException catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(e.message)));
    }
  }

  Future<void> _shareLocation() async {
    final pos = await currentPosition();
    if (pos == null) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('Location is off or not allowed.')));
      return;
    }
    await _sendRich('', rich: {'location': {'lat': pos.latitude, 'lng': pos.longitude, 'label': 'My location'}});
  }

  Future<void> _toggleVoice() async {
    if (!_recording) {
      if (await _recorder.start()) setState(() => _recording = true);
      return;
    }
    setState(() => _recording = false);
    final res = await _recorder.stop();
    if (res == null) return;
    final (bytes, mime, secs) = res;
    try {
      final id = await widget.api.uploadMedia(bytes, mime, 'voice-note.m4a');
      await _sendRich('', media: [id], rich: {'voiceNote': {'durationS': secs}});
    } on ApiException catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(e.message)));
    }
  }

  Future<void> _composeCard() => Navigator.push(context, MaterialPageRoute(fullscreenDialog: true, builder: (_) => CardComposer(api: widget.api, send: (rich) async {
        if (widget.groupId != null) {
          await widget.api.sendGroupRich(widget.groupId!, '', rich: rich);
        } else {
          await widget.api.sendTextWith(widget.other!, '', rich: rich);
        }
        _load();
      })));

  Future<void> _call(String number) async {
    try {
      final r = await widget.api.dialCheck(number);
      if (!mounted) return;
      if (r.kind == 'emergency') return showEmergencyDialog(context, number, r.message ?? '');
      if (!r.canCall || r.e164 == null) throw ApiException(0, r.message ?? 'Not a LocalPhone number', const {});
      if (!await confirmWarned(context, r)) return;
      if (await widget.sip.ready()) {
        if (r.inCall && mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('${r.name ?? r.display} ${DialResult.inCallText}')));
        await widget.sip.call(r.e164!.substring(1), title: widget.api.contactFor(r.e164!)?['name'] ?? r.name ?? r.display);
      } else {
        final x = await widget.api.clickToCall(r.e164!);
        if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(x['message'] ?? 'Calling…')));
      }
    } on ApiException catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(e.message)));
    }
  }

  Future<void> _attach() async {
    final res = await FilePicker.platform.pickFiles(withData: true);
    final f = res?.files.firstOrNull;
    if (f == null || f.bytes == null) return;
    final mime = lookupMimeType(f.name, headerBytes: f.bytes!.take(32).toList()) ?? 'application/octet-stream';
    try {
      final id = await widget.api.uploadMedia(f.bytes!, mime, f.name);
      setState(() => _attachments.add({'id': id, 'name': f.name}));
    } on ApiException catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(e.message)));
    }
  }

  Future<void> _send({DateTime? at}) async {
    final text = _input.text.trim();
    if (text.isEmpty && _attachments.isEmpty) return;
    try {
      final media = _attachments.isEmpty ? null : _attachments.map((a) => a['id']!).toList();
      if (at != null && widget.other != null) {
        await widget.api.schedule(widget.other!, text, at);
        if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('Scheduled for $at')));
      } else if (widget.groupId != null) {
        await widget.api.sendGroupText(widget.groupId!, text, media: media);
      } else {
        await widget.api.sendTextWith(widget.other!, text, media: media, replyTo: _replyTo?['id']);
      }
      _input.clear();
      setState(() { _attachments.clear(); _replyTo = null; });
      _load();
    } on ApiException catch (e) {
      if (!mounted) return;
      if (e.isEmergency) {
        showEmergencyDialog(context, widget.other ?? '', e.message);
      } else {
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(e.message)));
      }
    }
  }

  Future<void> _scheduleSend() async {
    final date = await showDatePicker(context: context, firstDate: DateTime.now(), lastDate: DateTime.now().add(const Duration(days: 365)), initialDate: DateTime.now());
    if (date == null || !mounted) return;
    final time = await showTimePicker(context: context, initialTime: TimeOfDay.fromDateTime(DateTime.now().add(const Duration(minutes: 5))));
    if (time == null) return;
    if (_input.text.trim().isEmpty) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('Type the message first, then choose Send later')));
      return;
    }
    await _send(at: DateTime(date.year, date.month, date.day, time.hour, time.minute));
  }

  Future<void> _messageMenu(Map<String, dynamic> m, bool out) async {
    final a = await showModalBottomSheet<String>(context: context, builder: (_) => Column(mainAxisSize: MainAxisSize.min, children: [
      Padding(padding: const EdgeInsets.all(8), child: Wrap(spacing: 8, children: [
        for (final e in ['👍', '❤️', '😂', '😮', '😢', '🙏'])
          ActionChip(label: Text(e, style: const TextStyle(fontSize: 20)), onPressed: () => Navigator.pop(context, 'react:$e')),
      ])),
      if (widget.groupId == null) ListTile(leading: const Icon(Icons.reply), title: const Text('Reply'), onTap: () => Navigator.pop(context, 'reply')),
      if (out) ListTile(leading: const Icon(Icons.edit), title: const Text('Edit (15 min)'), onTap: () => Navigator.pop(context, 'edit')),
      if (out) ListTile(leading: const Icon(Icons.delete), title: const Text('Delete'), onTap: () => Navigator.pop(context, 'delete')),
    ]));
    if (a == null) return;
    try {
      if (a.startsWith('react:')) await widget.api.react(m['id'], a.substring(6));
      if (a == 'reply') setState(() => _replyTo = m);
      if (a == 'delete') await widget.api.deleteMessage(m['id']);
      if (a == 'edit' && mounted) {
        final c = TextEditingController(text: m['body']);
        final body = await showDialog<String>(context: context, builder: (ctx) => AlertDialog(content: TextField(controller: c, autofocus: true, decoration: const InputDecoration(labelText: 'Edit message')),
            actions: [TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('Cancel')), FilledButton(onPressed: () => Navigator.pop(ctx, c.text), child: const Text('Save'))]));
        if (body != null) await widget.api.editMessage(m['id'], body);
      }
      _load();
    } on ApiException catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(e.message)));
    }
  }

  @override
  Widget build(BuildContext context) {
    final contact = widget.other == null ? null : widget.api.contactFor(widget.other!);
    final scheme = Theme.of(context).colorScheme;
    return Scaffold(
      appBar: AppBar(title: Row(mainAxisSize: MainAxisSize.min, children: [
        Flexible(child: Text(contact?['name'] as String? ?? widget.title ?? widget.other ?? 'Messages', overflow: TextOverflow.ellipsis)),
        const SizedBox(width: 6),
        TrustIcon(warning: _who?.warning, verified: _who?.verified ?? false),
      ]), actions: [
        if (_who?.kind == 'internal' && widget.api.me?.isStaff == true)
          PopupMenuButton<String>(
            tooltip: 'Staff: warn about this number', icon: const Icon(Icons.flag_outlined), onSelected: _flag,
            itemBuilder: (_) => [
              const PopupMenuItem(value: 'scam', child: Text('Flag as scam')), const PopupMenuItem(value: 'abuse', child: Text('Flag as abuse')),
              if (_who?.warning != null) const PopupMenuItem(value: '', child: Text('Remove warning')),
            ],
          ),
        if (widget.other != null && contact?['verified'] != true)
          IconButton(
            tooltip: contact == null ? 'Save contact' : 'Edit contact',
            icon: Icon(contact == null ? Icons.person_add_alt : Icons.manage_accounts_outlined),
            onPressed: () async { if (await editContact(context, widget.api, contact ?? {'e164': widget.other}) && mounted) setState(() {}); },
          ),
        if (widget.other != null) IconButton(tooltip: 'Call', icon: const Icon(Icons.call), onPressed: () => _call(widget.other!)),
      ], bottom: _otherTyping
          ? const PreferredSize(preferredSize: Size.fromHeight(16), child: Text('typing…', style: TextStyle(fontStyle: FontStyle.italic)))
          : null),
      body: Column(children: [
        if (_who?.warning != null)
          MaterialBanner(leading: const Icon(Icons.warning_amber), content: Text(warningText(_who!.warning!)), backgroundColor: scheme.errorContainer, actions: const [SizedBox.shrink()]),
        Expanded(
          child: ListView.builder(
            reverse: true,
            itemCount: _msgs.length,
            itemBuilder: (_, i) {
              final m = _msgs[i];
              final out = _mine.contains(m['from_e164']);
              final media = (m['media'] as List? ?? []).cast<Map<String, dynamic>>();
              final reactions = m['reactions'] is String ? <String, dynamic>{} : (m['reactions'] as Map<String, dynamic>? ?? {});
              final replied = m['reply_to'] == null ? null : _msgs.where((x) => x['id'] == m['reply_to']).firstOrNull;
              return Align(
                alignment: out ? Alignment.centerRight : Alignment.centerLeft,
                child: GestureDetector(
                  onLongPress: m['deleted_at'] == null ? () => _messageMenu(m, out) : null,
                  child: Container(
                    margin: const EdgeInsets.symmetric(horizontal: 12, vertical: 4),
                    padding: const EdgeInsets.all(12),
                    constraints: const BoxConstraints(maxWidth: 320),
                    decoration: BoxDecoration(color: out ? scheme.primaryContainer : scheme.surfaceContainerHighest, borderRadius: BorderRadius.circular(16)),
                    child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                      if (widget.groupId != null && !out) Text(widget.api.nameOf(m['from_e164']), style: Theme.of(context).textTheme.labelSmall),
                      if (replied != null) Text('↩ ${replied['body']}', maxLines: 1, overflow: TextOverflow.ellipsis, style: Theme.of(context).textTheme.bodySmall),
                      for (final a in media)
                        (a['mime'] as String).startsWith('image/')
                            ? ClipRRect(borderRadius: BorderRadius.circular(8), child: Image.network(widget.api.mediaUrl(a['id']), width: 240, fit: BoxFit.cover, semanticLabel: 'Picture: ${a['name']}', errorBuilder: (_, __, ___) => const Text('🖼️ Picture could not load')))
                            : (m['rich']?['voiceNote'] != null && (a['mime'] as String).startsWith('audio/'))
                                ? const SizedBox.shrink()
                                : InkWell(
                                    onTap: () => launchUrl(Uri.parse(widget.api.mediaUrl(a['id'])), mode: LaunchMode.externalApplication),
                                    child: Row(mainAxisSize: MainAxisSize.min, children: [const Icon(Icons.attach_file), Flexible(child: Text(a['name'], style: const TextStyle(decoration: TextDecoration.underline)))])),
                      if (m['rich'] != null && m['deleted_at'] == null)
                        RichContentView(
                          rich: (m['rich'] as Map).cast<String, dynamic>(), api: widget.api,
                          voiceMedia: media.where((a) => (a['mime'] as String).startsWith('audio/')).firstOrNull,
                          onQuickReply: (t) => _sendRich(t),
                          onCall: _call,
                        ),
                      if (m['deleted_at'] != null)
                        const Text('Message deleted', style: TextStyle(fontStyle: FontStyle.italic))
                      else if ((m['body'] as String).isNotEmpty)
                        Text(m['body'] + (m['edited_at'] != null ? '  (edited)' : '')),
                      if (reactions.isNotEmpty) Text(reactions.entries.map((e) => '${e.key}${(e.value as List).length}').join(' ')),
                      if (out && widget.groupId == null) Align(alignment: Alignment.bottomRight, child: statusTicks(m['status'] as String?)),
                    ]),
                  ),
                ),
              );
            },
          ),
        ),
        if (_replyTo != null)
          ListTile(dense: true, leading: const Icon(Icons.reply), title: Text(_replyTo!['body'], maxLines: 1),
              trailing: IconButton(tooltip: 'Cancel reply', icon: const Icon(Icons.close), onPressed: () => setState(() => _replyTo = null))),
        if (_attachments.isNotEmpty)
          Wrap(children: [for (final a in _attachments) Chip(label: Text(a['name']!), onDeleted: () => setState(() => _attachments.remove(a)))]),
        SafeArea(
          child: Padding(
            padding: const EdgeInsets.all(8),
            child: Row(children: [
              PopupMenuButton<String>(
                tooltip: 'Add to message', icon: const Icon(Icons.add_circle_outline),
                onSelected: (a) => switch (a) { 'file' => _attach(), 'place' => _shareLocation(), 'card' => _composeCard(), _ => _scheduleSend() },
                itemBuilder: (_) => [
                  const PopupMenuItem(value: 'file', child: ListTile(leading: Icon(Icons.attach_file), title: Text('Photo, GIF or file'))),
                  const PopupMenuItem(value: 'place', child: ListTile(leading: Icon(Icons.place_outlined), title: Text('My location'))),
                  const PopupMenuItem(value: 'card', child: ListTile(leading: Icon(Icons.view_carousel_outlined), title: Text('Card with buttons'))),
                  if (widget.other != null) const PopupMenuItem(value: 'later', child: ListTile(leading: Icon(Icons.schedule_send), title: Text('Send later'))),
                ],
              ),
              IconButton(icon: Icon(_recording ? Icons.stop_circle : Icons.mic_none, color: _recording ? Colors.red : null),
                  tooltip: _recording ? 'Stop & send voice note' : 'Record voice note', onPressed: _toggleVoice),
              Expanded(child: TextField(controller: _input, onChanged: _onTyping, minLines: 1, maxLines: 4, textInputAction: TextInputAction.send, decoration: const InputDecoration(labelText: 'Text message', floatingLabelBehavior: FloatingLabelBehavior.never), onSubmitted: (_) => _send())),
              IconButton(tooltip: 'Send', icon: const Icon(Icons.send), onPressed: _send),
            ]),
          ),
        ),
      ]),
    );
  }
}
