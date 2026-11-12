import 'package:flutter/material.dart';
import 'package:sip_ua/sip_ua.dart' show CallStateEnum;
import '../api.dart';
import '../sip.dart';
import '../sounds.dart';
import 'emergency.dart';
import 'incoming_call.dart';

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
  bool _muted = false;

  static const _keys = [
    ['1', ''], ['2', 'ABC'], ['3', 'DEF'],
    ['4', 'GHI'], ['5', 'JKL'], ['6', 'MNO'],
    ['7', 'PQRS'], ['8', 'TUV'], ['9', 'WXYZ'],
    ['*', ''], ['0', '+'], ['#', ''],
  ];

  void _press(String k) {
    if (widget.sip.current != null) widget.sip.dtmf(k);
    Sounds.dtmf(k);
    setState(() => _number += k);
  }

  /// Long-press 1 = voicemail, 2-9 = speed dial contacts.
  Future<void> _speedDial(String k) async {
    if (k == '1') { _number = '*86'; return _call(); }
    final contacts = await widget.api.contacts();
    final c = contacts.where((c) => c['speedDial']?.toString() == k).firstOrNull;
    if (c == null) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('No speed dial on $k. Set one in Contacts.')));
      return;
    }
    setState(() => _number = c['e164']);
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
      if (!widget.sip.registered) {
        // No SIP login on this device: ask the server to ring our other devices and connect (click-to-call).
        final res = await widget.api.clickToCall(r.e164 ?? _number);
        if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(res['message'] ?? 'Calling via your other devices…')));
        return;
      }
      // Internal numbers: dial the normalized number. Short codes (*86, 611...): let FreeSWITCH resolve them.
      await widget.sip.call(r.kind == 'internal' ? r.e164!.replaceFirst('+', '') : _number.replaceAll(RegExp(r'[^\d*#+]'), ''), video: video);
      if (mounted) {
        Navigator.of(context).push(MaterialPageRoute(fullscreenDialog: true,
            builder: (_) => CallScreen(sip: widget.sip, title: r.name ?? r.display ?? _number, incoming: false)));
      }
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(e.toString())));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: widget.sip,
      builder: (context, _) {
        final inCall = widget.sip.current != null;
        final state = widget.sip.callState;
        return Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 360),
            child: Column(mainAxisAlignment: MainAxisAlignment.center, children: [
              if (inCall)
                Padding(
                  padding: const EdgeInsets.all(8),
                  child: Text(switch (state) {
                    CallStateEnum.CALL_INITIATION || CallStateEnum.CONNECTING || CallStateEnum.PROGRESS => 'Ringing…',
                    CallStateEnum.ACCEPTED || CallStateEnum.CONFIRMED => 'In call',
                    CallStateEnum.HOLD => 'On hold',
                    _ => '',
                  }, style: Theme.of(context).textTheme.titleMedium),
                ),
              Text(_number.isEmpty ? ' ' : _number, style: Theme.of(context).textTheme.headlineMedium),
              const SizedBox(height: 16),
              GridView.count(
                crossAxisCount: 3,
                shrinkWrap: true,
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
                        Text(k[0], style: const TextStyle(fontSize: 26)),
                        if (k[1].isNotEmpty) Text(k[1], style: const TextStyle(fontSize: 10)),
                      ]),
                    ),
                ],
              ),
              const SizedBox(height: 16),
              Row(mainAxisAlignment: MainAxisAlignment.spaceEvenly, children: [
                if (inCall)
                  IconButton.filledTonal(
                    icon: Icon(_muted ? Icons.mic_off : Icons.mic),
                    onPressed: () { setState(() => _muted = !_muted); widget.sip.toggleMute(_muted); },
                  )
                else
                  const SizedBox(width: 48),
                FloatingActionButton.large(
                  backgroundColor: inCall ? Colors.red : Colors.green,
                  onPressed: _busy ? null : (inCall ? widget.sip.hangup : _call),
                  child: Icon(inCall ? Icons.call_end : Icons.call, color: Colors.white),
                ),
                IconButton(
                  icon: const Icon(Icons.backspace_outlined),
                  onPressed: _number.isEmpty ? null : () => setState(() => _number = _number.substring(0, _number.length - 1)),
                  onLongPress: () => setState(() => _number = ''),
                ),
              ]),
              const SizedBox(height: 8),
              if (!inCall) TextButton.icon(onPressed: _busy ? null : () => _call(video: true), icon: const Icon(Icons.videocam), label: const Text('Video call')),
              Text('Support: 611 / 0  •  Echo test: 555-0101  •  Conference: *3 + room', style: Theme.of(context).textTheme.bodySmall),
            ]),
          ),
        );
      },
    );
  }
}
