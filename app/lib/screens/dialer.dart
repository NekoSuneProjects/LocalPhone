import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import '../api.dart';
import 'trust.dart';
import '../sip.dart';
import '../sounds.dart';
import 'emergency.dart';

class DialerScreen extends StatefulWidget {
  final Api api;
  final SipService sip;
  const DialerScreen({super.key, required this.api, required this.sip});
  @override
  State<DialerScreen> createState() => _DialerScreenState();
}

class _DialerScreenState extends State<DialerScreen> {
  String _number = '';
  bool _busy = false;

  static const _keys = [
    ['1', ''], ['2', 'ABC'], ['3', 'DEF'],
    ['4', 'GHI'], ['5', 'JKL'], ['6', 'MNO'],
    ['7', 'PQRS'], ['8', 'TUV'], ['9', 'WXYZ'],
    ['*', ''], ['0', '+'], ['#', ''],
  ];

  void _press(String k) {
    Sounds.dtmf(k);
    widget.api.warmUp();
    setState(() => _number += k);
  }

  /// Long-press 1 = voicemail, 2-9 = speed dial contacts.
  Future<void> _speedDial(String k) async {
    if (k == '1') { _number = '*86'; return _call(); }
    final c = widget.api.contactList.where((c) => c['speedDial']?.toString() == k).firstOrNull;
    if (c == null) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('No speed dial on $k. Set one in Contacts.')));
      return;
    }
    setState(() => _number = c['e164']);
    await _call();
  }

  /// Built-in numbers, the same in every country. Tap to call.
  Future<void> _serviceNumbers() async {
    Widget item(IconData icon, String name, String code, String about) =>
        ListTile(leading: Icon(icon), title: Text('$name: $code'), subtitle: Text(about), onTap: () => Navigator.pop(context, code));
    final code = await showModalBottomSheet<String>(context: context, isScrollControlled: true, builder: (_) => SafeArea(child: SingleChildScrollView(child: Column(mainAxisSize: MainAxisSize.min, children: [
      item(Icons.voicemail, 'Voicemail', '*86', 'Listen to your messages and record a greeting. Or hold 1.'),
      item(Icons.support_agent, 'Support', '611', 'LocalPhone Support. 0 works too.'),
      item(Icons.hearing, 'Echo test', '*43', 'Hear yourself, to check your sound.'),
      item(Icons.groups, 'Conference room', '*3100', 'Everyone who dials *3 and the same room number (3 to 6 digits) talks together.'),
    ]))));
    if (code == null || !mounted) return;
    setState(() => _number = code);
    await _call();
  }

  Future<void> _call({bool video = false}) async {
    if (_number.isEmpty) return;
    setState(() => _busy = true);
    try {
      final r = await widget.api.dialCheck(_number);
      if (!mounted) return;
      if (r.kind == 'emergency') {
        Sounds.emergencyWarning();
        await showEmergencyDialog(context, _number, r.message ?? '');
        return;
      }
      if (!r.canCall) {
        Sounds.notInService();
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(r.message ?? 'Number not in the LocalPhone network.')));
        return;
      }
      if (!await confirmWarned(context, r)) return;
      if (!await widget.sip.ready()) {
        // No SIP login on this device: ask the server to ring our other devices and connect (click-to-call).
        final res = await widget.api.clickToCall(r.kind == 'internal' ? r.e164! : _number);
        if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(res['message'] ?? 'Calling via your other devices…')));
        return;
      }
      if (r.inCall && mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('${r.name ?? r.display} ${DialResult.inCallText}')));
      // Internal numbers: dial the normalized number. Short codes (*86, 611...): let FreeSWITCH resolve them.
      // HomeScreen opens the call screen.
      await widget.sip.call(r.kind == 'internal' ? r.e164!.replaceFirst('+', '') : _number.replaceAll(RegExp(r'[^\d*#+]'), ''), video: video,
          title: (r.e164 == null ? null : widget.api.contactFor(r.e164!)?['name'] as String?) ?? r.name ?? r.display ?? _number);
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(e.toString())));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    // Type or paste a number on a real keyboard too.
    return Focus(
      autofocus: true,
      onKeyEvent: (_, e) {
        if (e is KeyUpEvent) return KeyEventResult.ignored;
        if (e.logicalKey == LogicalKeyboardKey.backspace && _number.isNotEmpty) {
          setState(() => _number = _number.substring(0, _number.length - 1));
          return KeyEventResult.handled;
        }
        final ch = e.character ?? '';
        if (ch == '+') {
          setState(() => _number += '+');
          return KeyEventResult.handled;
        }
        if (RegExp(r'^[0-9*#]$').hasMatch(ch)) {
          _press(ch);
          return KeyEventResult.handled;
        }
        return KeyEventResult.ignored;
      },
      child: Center(
        child: SingleChildScrollView(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 360),
            child: Column(mainAxisAlignment: MainAxisAlignment.center, children: [
              Semantics(liveRegion: true, label: _number.isEmpty ? 'No number entered' : 'Number ${_number.split('').join(' ')}', excludeSemantics: true,
                  child: Text(_number.isEmpty ? ' ' : _number, style: Theme.of(context).textTheme.headlineMedium)),
              const SizedBox(height: 16),
              GridView.count(
                crossAxisCount: 3,
                shrinkWrap: true,
                physics: const NeverScrollableScrollPhysics(),
                mainAxisSpacing: 12,
                crossAxisSpacing: 12,
                padding: const EdgeInsets.symmetric(horizontal: 24),
                children: [
                  for (final k in _keys)
                    FilledButton.tonal(
                      style: FilledButton.styleFrom(shape: const CircleBorder()),
                      onPressed: () => _press(k[0]),
                      onLongPress: k[0] == '0' ? () => setState(() => _number += '+') : (RegExp(r'^[1-9]$').hasMatch(k[0]) ? () => _speedDial(k[0]) : null),
                      child: Column(mainAxisSize: MainAxisSize.min, children: [
                        Text(k[0], semanticsLabel: k[0] == '*' ? 'star' : k[0] == '#' ? 'pound' : k[0], style: const TextStyle(fontSize: 26)),
                        if (k[1].isNotEmpty) ExcludeSemantics(child: Text(k[1], style: const TextStyle(fontSize: 10))),
                      ]),
                    ),
                ],
              ),
              const SizedBox(height: 16),
              Row(mainAxisAlignment: MainAxisAlignment.spaceEvenly, children: [
                IconButton(tooltip: 'Video call', icon: const Icon(Icons.videocam_outlined), onPressed: _busy || _number.isEmpty ? null : () => _call(video: true)),
                FloatingActionButton.large(
                  heroTag: 'dial',
                  tooltip: 'Call',
                  backgroundColor: Colors.green.shade700,
                  onPressed: _busy ? null : _call,
                  child: const Icon(Icons.call, color: Colors.white),
                ),
                IconButton(
                  tooltip: 'Delete digit (hold to clear)',
                  icon: const Icon(Icons.backspace_outlined),
                  onPressed: _number.isEmpty ? null : () => setState(() => _number = _number.substring(0, _number.length - 1)),
                  onLongPress: () => setState(() => _number = ''),
                ),
              ]),
              const SizedBox(height: 8),
              TextButton.icon(icon: const Icon(Icons.dialpad, size: 18), label: const Text('Service numbers'), onPressed: _serviceNumbers),
            ]),
          ),
        ),
      ),
    );
  }
}
