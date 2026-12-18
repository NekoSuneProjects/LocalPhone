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
  bool _callOpen = false;
  final _messagesKey = GlobalKey<MessagesScreenState>();
  final _vmKey = GlobalKey<VoicemailScreenState>();
  final _contactsKey = GlobalKey<ContactsScreenState>();

  @override
  void initState() {
    super.initState();
    Sounds.load();
    _connect();
    DesktopTray.start();
    widget.sip.onVideo = (number, video) => widget.api.callMedia('+$number', video.name).catchError((_) {}); // only a hint
    widget.sip.onNotice = (m) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(m)));
    };
    _loadDnd();
    _events = widget.api.events(canWake: () => PushService.stay.value, onAlive: () { if (PushService.stay.value) widget.sip.stayRegistered(); }).listen((ev) {
      final d = ev['data'] as Map<String, dynamic>;
      final type = ev['type'];
      if (type == 'call.media') return widget.sip.remoteVideo((d['from'] as String).replaceFirst('+', ''), d['video'] != 'off');
      if (type == 'call.incoming') { PushService.ring(d).catchError((_) {}); return; } // app on screen: the SIP connection handles ringing
      // Answered on another device, or the caller gave up: stop ringing here.
      if ((type == 'call.answered' || type == 'call.missed') && widget.sip.current == null) PushService.callEnded().catchError((_) {});
      if (type == 'call.answered') return;
      if (type == 'typing' || type == 'message.updated' || type == 'message.status') {
        _messagesKey.currentState?.onLiveEvent(ev);
        return;
      }
      _messagesKey.currentState?.reload();
      _vmKey.currentState?.reload();
      _contactsKey.currentState?.reload();
      if (!mounted) return;
      if (type == 'message.new' && d['muted'] != true) { Sounds.message(dnd: _dnd); setState(() => _unreadTexts++); }
      _loadDnd();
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
        if (!_dnd) PushService.notify('LocalPhone', text).catchError((_) {});
      }
    });
    widget.sip.addListener(_onSip);
  }

  /// Log in to calling. No network yet (e.g. the phone just started): keep trying.
  Future<void> _connect() async {
    while (mounted) {
      try {
        final u = await widget.api.refreshMe();
        if (!mounted) return;
        setState(() {});
        _setupCalling(u.displayName);
        PushService.start(widget.api, onAnswer: _answerFromLockScreen, onDecline: widget.sip.hangup).catchError((_) {});
        return;
      } catch (e) {
        if (e is ApiException && e.status == 401) return widget.onLogout();
      }
      await Future.delayed(const Duration(seconds: 10));
    }
  }

  Future<void> _loadDnd() async {
    try {
      _dnd = (await widget.api.settings())['dnd'] == true;
    } catch (_) {}
  }

  /// Calling works right after login: the server gives every device of a number the same SIP login (and fresh TURN access).
  Future<void> _setupCalling(String name) async {
    try {
      await SipService.saveCredentials(await widget.api.sipCredentials());
    } catch (_) {} // offline: use the saved login
    await widget.sip.connect(name);
  }

  /// Answer was tapped on the lock screen. If the call already reached us, take it; otherwise ask the server to send it here.
  Future<void> _answerFromLockScreen() async {
    if (widget.sip.current?.ringing == true) return widget.sip.answer();
    widget.sip.autoAnswer();
    try {
      if (!await widget.sip.waitRegistered()) throw ApiException(0, 'Could not connect the call', const {});
      await widget.api.pickup();
    } catch (e) {
      PushService.callEnded();
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
    }
  }

  void _onSip() {
    if (!mounted) return;
    setState(() {});
    final c = widget.sip.current;
    if (c == null || _callOpen) return;
    _callOpen = true;
    if (c.incoming) {
      c.title = widget.api.contactFor('+${c.number}')?['name'] as String? ?? c.title;
      DesktopTray.showWindow();
    }
    Navigator.of(context).push(MaterialPageRoute(fullscreenDialog: true, builder: (_) => CallScreen(sip: widget.sip, api: widget.api, silent: _dnd))).then((_) {
      _callOpen = false;
      PushService.callEnded();
      _contactsKey.currentState?.reload();
      if (widget.sip.current != null) _onSip();
    });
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
      MessagesScreen(key: _messagesKey, api: widget.api, sip: widget.sip),
      VoicemailScreen(key: _vmKey, api: widget.api, sip: widget.sip),
      SettingsScreen(api: widget.api, sip: widget.sip, onLogout: widget.onLogout),
    ];
    return Scaffold(
      appBar: AppBar(
        title: Text(me?.primary == null ? 'LocalPhone' : '${me!.primary!.flag} ${widget.api.pretty(me.primary!.e164)}'),
        actions: [
          Padding(
            padding: const EdgeInsets.only(right: 12),
            child: Tooltip(
              excludeFromSemantics: true,
              message: widget.sip.registered ? 'Ready for calls' : 'Calling not connected',
              child: Icon(widget.sip.registered ? Icons.phone_enabled : Icons.phone_disabled, size: 20, color: widget.sip.registered ? Colors.green : Colors.grey,
                  semanticLabel: widget.sip.registered ? 'Ready for calls' : 'Calling not connected'),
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
