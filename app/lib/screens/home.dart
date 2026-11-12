import 'dart:async';
import 'package:flutter/material.dart';
import '../api.dart';
import '../push.dart';
import '../sip.dart';
import '../sounds.dart';
import '../tray.dart';
import 'contacts.dart';
import 'dialer.dart';
import 'incoming_call.dart';
import 'messages.dart';
import 'settings.dart';
import 'voicemail.dart';

class HomeScreen extends StatefulWidget {
  final Api api;
  final SipService sip;
  final VoidCallback onLogout;
  const HomeScreen({super.key, required this.api, required this.sip, required this.onLogout});
  @override
  State<HomeScreen> createState() => _HomeScreenState();
}

class _HomeScreenState extends State<HomeScreen> {
  int _tab = 0;
  int _unreadTexts = 0;
  StreamSubscription? _events;
  bool _dnd = false;
  final _messagesKey = GlobalKey<MessagesScreenState>();
  final _vmKey = GlobalKey<VoicemailScreenState>();
  final _contactsKey = GlobalKey<ContactsScreenState>();

  @override
  void initState() {
    super.initState();
    Sounds.load();
    widget.api.refreshMe().then((u) {
      if (mounted) setState(() {});
      widget.sip.connect(u.displayName);
      PushService.start(widget.api);
      DesktopTray.start(onShow: () {}, onQuit: () {});
    }).catchError((e) {
      if (e is ApiException && e.status == 401) widget.onLogout();
    });
    widget.api.settings().then((s) => _dnd = s['dnd'] == true).catchError((_) => false);
    widget.sip.onIncoming = (call, waiting) {
      if (waiting) {
        Sounds.callWaiting();
        if (mounted) setState(() {});
        return;
      }
      if (!mounted) return;
      Navigator.of(context).push(MaterialPageRoute(fullscreenDialog: true,
          builder: (_) => CallScreen(sip: widget.sip, title: widget.sip.remoteOf(call), incoming: true)));
    };
    _events = widget.api.events().listen((ev) {
      final d = ev['data'] as Map<String, dynamic>;
      final type = ev['type'];
      if (type == 'typing' || type == 'message.updated' || type == 'message.status') {
        _messagesKey.currentState?.onLiveEvent(ev);
        return;
      }
      _messagesKey.currentState?.reload();
      _vmKey.currentState?.reload();
      _contactsKey.currentState?.reload();
      if (!mounted) return;
      if (type == 'message.new' && d['muted'] != true) { Sounds.message(dnd: _dnd); setState(() => _unreadTexts++); }
      if (type == 'voicemail.new') Sounds.voicemail(dnd: _dnd);
      final text = switch (type) {
        'message.new' => d['muted'] == true ? null : '💬 ${d['groupName'] != null ? '[${d['groupName']}] ' : ''}${d['fromName']}: ${d['body']}',
        'voicemail.new' => '📼 New voicemail from ${d['fromDisplay']}',
        'call.missed' => '📵 Missed call from ${d['fromDisplay']}',
        _ => null,
      };
      if (text != null) {
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(text)));
        DesktopTray.notify('LocalPhone', text);
      }
    });
    widget.sip.addListener(_onSip);
  }

  void _onSip() {
    if (mounted) setState(() {});
  }

  @override
  void dispose() {
    _events?.cancel();
    widget.sip.removeListener(_onSip);
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final me = widget.api.me;
    final vmCount = _vmKey.currentState?.unheard ?? 0;
    final pages = [
      DialerScreen(api: widget.api, sip: widget.sip),
      ContactsScreen(key: _contactsKey, api: widget.api, sip: widget.sip),
      MessagesScreen(key: _messagesKey, api: widget.api),
      VoicemailScreen(key: _vmKey, api: widget.api, sip: widget.sip),
      SettingsScreen(api: widget.api, sip: widget.sip, onLogout: widget.onLogout),
    ];
    return Scaffold(
      appBar: AppBar(
        title: Text(me?.primary == null ? 'LocalPhone' : '${me!.primary!.flag} ${me.primary!.display}'),
        actions: [
          if (widget.sip.waiting != null) ...[
            TextButton.icon(onPressed: widget.sip.swapToWaiting, icon: const Icon(Icons.swap_calls), label: const Text('Answer waiting call')),
            IconButton(onPressed: widget.sip.declineWaiting, icon: const Icon(Icons.call_end, color: Colors.red)),
          ],
          Padding(
            padding: const EdgeInsets.only(right: 12),
            child: Tooltip(
              message: widget.sip.registered ? 'Ready for calls' : 'Calling not connected (set up in Settings)',
              child: Icon(Icons.circle, size: 12, color: widget.sip.registered ? Colors.green : Colors.grey),
            ),
          ),
        ],
      ),
      body: IndexedStack(index: _tab, children: pages),
      bottomNavigationBar: NavigationBar(
        selectedIndex: _tab,
        onDestinationSelected: (i) => setState(() { _tab = i; if (i == 2) _unreadTexts = 0; }),
        destinations: [
          const NavigationDestination(icon: Icon(Icons.dialpad), label: 'Phone'),
          const NavigationDestination(icon: Icon(Icons.contacts), label: 'Contacts'),
          NavigationDestination(icon: Badge(isLabelVisible: _unreadTexts > 0, label: Text('$_unreadTexts'), child: const Icon(Icons.chat_bubble_outline)), label: 'Messages'),
          NavigationDestination(icon: Badge(isLabelVisible: vmCount > 0, label: Text('$vmCount'), child: const Icon(Icons.voicemail)), label: 'Voicemail'),
          const NavigationDestination(icon: Icon(Icons.settings), label: 'Settings'),
        ],
      ),
    );
  }
}
