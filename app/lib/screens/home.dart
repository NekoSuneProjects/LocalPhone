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
  AppLifecycleListener? _resume;
  final _waiting = <String>{};
  Timer? _reloadSoon;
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
      final d = (ev['data'] as Map?)?.cast<String, dynamic>() ?? const {};
      final type = ev['type'];
      widget.api.live.add(ev);
      // "ready": connected again, so load everything missed. "sync": something changed, maybe on another device.
      if (type == 'ready') return _reload('all');
      if (type == 'sync' && d['what'] == 'account') { _newNumber(); return; }
      if (type == 'sync') return _reload(d['what'] as String? ?? 'all');
      if (type == 'call.media') return widget.sip.remoteVideo((d['from'] as String).replaceFirst('+', ''), d['video'] != 'off');
      if (type == 'call.incoming' || type == 'call.answered') _reload('calls');
      if (type == 'call.incoming') { PushService.ring(<String, dynamic>{...d, if (widget.api.contactFor('${d['from']}') != null && !'${d['fromName']}'.startsWith('⚠️')) 'fromName': widget.api.nameOf('${d['from']}')}).ignore(); return; } // app on screen: the SIP connection handles ringing
      // Answered on another device, or the caller gave up: stop ringing here.
      if ((type == 'call.answered' || type == 'call.missed') && widget.sip.current == null) PushService.callEnded().catchError((_) {});
      if (type == 'call.answered') return;
      if (type == 'typing') return;
      if (type == 'message.updated' || type == 'message.status') return _reload('messages');
      _reload(switch (type) { 'message.new' => 'messages', 'voicemail.new' => 'voicemail', 'call.missed' => 'calls', _ => 'all' });
      if (!mounted) return;
      if (type == 'message.new' && d['muted'] != true) { Sounds.message(dnd: _dnd); setState(() => _unreadTexts++); }
      _loadDnd();
      if (type == 'voicemail.new') Sounds.voicemail(dnd: _dnd);
      final text = switch (type) {
        'message.new' => d['muted'] == true ? null : '💬 ${d['groupName'] != null ? '[${d['groupName']}] ' : ''}${d['fromName']}: ${d['body']}',
        'voicemail.new' => '📼 New voicemail from ${_who(d)}',
        'call.missed' => '📵 Missed call from ${_who(d)}',
        _ => null,
      };
      if (text != null) {
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(text)));
        DesktopTray.notify('LocalPhone', text);
        if (!_dnd) PushService.notify('LocalPhone', text).catchError((_) {});
      }
    });
    widget.sip.addListener(_onSip);
    _resume = AppLifecycleListener(onResume: () => _reload('all')); // back on screen: the phone may have slept
  }

  String _who(Map<String, dynamic> d) => '${d['from']}'.startsWith('+') ? widget.api.nameOf(d['from']) : '${d['fromDisplay']}';

  /// Our number was swapped for a new one, maybe on another device: log in to calls with the new one.
  Future<void> _newNumber() async {
    final old = widget.api.me?.primary?.e164;
    await Future<void>.delayed(const Duration(seconds: 2));
    try {
      await widget.api.refreshMe();
      if (widget.api.me?.primary?.e164 == old) return;
      await SipService.saveCredentials(await widget.api.sipCredentials());
      await widget.sip.connect(widget.api.me?.displayName ?? 'LocalPhone');
    } catch (_) {/* the next start does it */}
    _reload('all');
  }

  /// Load a part again. Several changes at once = one reload.
  void _reload(String what) {
    _waiting.add(what);
    _reloadSoon ??= Timer(const Duration(milliseconds: 150), () async {
      _reloadSoon = null;
      final w = {..._waiting};
      _waiting.clear();
      if (!mounted) return;
      bool has(String x) => w.contains(x) || w.contains('all');
      if (has('settings')) _loadDnd();
      if (has('contacts') || has('calls')) await _contactsKey.currentState?.reload();
      if (has('messages') || has('contacts')) await _messagesKey.currentState?.reload();
      if (has('voicemail')) await _vmKey.currentState?.reload();
      if (mounted) setState(() {}); // names and badges
    });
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

  Future<void> _onSip() async {
    if (!mounted) return;
    setState(() {});
    final c = widget.sip.current;
    if (c?.connectedAt != null) PushService.connected();
    if (c == null || _callOpen) return;
    _callOpen = true;
    if (c.incoming) {
      c.title = widget.api.contactFor('+${c.number}')?['name'] as String? ?? c.title;
      DesktopTray.showWindow();
    }
    // App not on screen: a pop-up shows who is calling, and it rings instead of us.
    final popup = c.incoming && await PushService.ring({'from': '+${c.number}', 'fromName': c.title, 'fromDisplay': widget.api.pretty('+${c.number}')});
    if (!mounted) return;
    if (widget.sip.current == null) { // the caller gave up meanwhile
      _callOpen = false;
      PushService.callEnded().ignore();
      return;
    }
    Navigator.of(context).push(MaterialPageRoute(fullscreenDialog: true, builder: (_) => CallScreen(sip: widget.sip, api: widget.api, silent: _dnd || popup))).then((_) {
      _callOpen = false;
      PushService.callEnded();
      _contactsKey.currentState?.reload();
      if (widget.sip.current != null) _onSip();
    });
  }

  @override
  void dispose() {
    _events?.cancel();
    _resume?.dispose();
    _reloadSoon?.cancel();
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
