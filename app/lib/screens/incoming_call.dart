import 'package:flutter/material.dart';
import 'package:sip_ua/sip_ua.dart' show CallStateEnum;
import '../sip.dart';
import '../sounds.dart';

/// Full-screen incoming / active call screen.
class CallScreen extends StatefulWidget {
  final SipService sip;
  final String title;
  final bool incoming;
  const CallScreen({super.key, required this.sip, required this.title, required this.incoming});
  @override
  State<CallScreen> createState() => _CallScreenState();
}

class _CallScreenState extends State<CallScreen> {
  bool _muted = false;
  bool _held = false;
  bool _speaker = false;
  bool _keypad = false;
  String _dtmf = '';
  DateTime? _connectedAt;

  @override
  void initState() {
    super.initState();
    widget.sip.addListener(_onChange);
    if (widget.incoming) Sounds.startRinging();
  }

  void _onChange() {
    final st = widget.sip.callState;
    if (st == CallStateEnum.CONFIRMED || st == CallStateEnum.ACCEPTED) {
      Sounds.stopRinging();
      if (_connectedAt == null) { _connectedAt = DateTime.now(); Sounds.connect(); }
    }
    if (widget.sip.current == null) {
      Sounds.hangup();
      if (mounted) Navigator.of(context).maybePop();
      return;
    }
    if (mounted) setState(() {});
  }

  @override
  void dispose() {
    widget.sip.removeListener(_onChange);
    Sounds.stopRinging();
    super.dispose();
  }

  String get _status {
    final st = widget.sip.callState;
    if (_held) return 'On hold';
    if (_connectedAt != null) {
      final d = DateTime.now().difference(_connectedAt!);
      return '${d.inMinutes.toString().padLeft(2, '0')}:${(d.inSeconds % 60).toString().padLeft(2, '0')}';
    }
    return widget.incoming ? 'Incoming LocalPhone call' : (st == CallStateEnum.PROGRESS ? 'Ringing…' : 'Calling…');
  }

  @override
  Widget build(BuildContext context) {
    final ringingIn = widget.incoming && _connectedAt == null;
    return Scaffold(
      backgroundColor: const Color(0xFF0F172A),
      body: SafeArea(
        child: Column(children: [
          const SizedBox(height: 48),
          const CircleAvatar(radius: 48, child: Icon(Icons.person, size: 48)),
          const SizedBox(height: 16),
          Text(widget.title, style: const TextStyle(fontSize: 26, color: Colors.white)),
          const SizedBox(height: 8),
          StreamBuilder(stream: Stream.periodic(const Duration(seconds: 1)), builder: (_, __) => Text(_status, style: const TextStyle(color: Colors.white70))),
          const Spacer(),
          if (_keypad)
            Wrap(alignment: WrapAlignment.center, spacing: 12, runSpacing: 12, children: [
              for (final k in ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'])
                SizedBox(width: 72, height: 72, child: FilledButton.tonal(
                  style: FilledButton.styleFrom(shape: const CircleBorder()),
                  onPressed: () { widget.sip.dtmf(k); Sounds.dtmf(k); setState(() => _dtmf += k); },
                  child: Text(k, style: const TextStyle(fontSize: 24)))),
              SizedBox(width: double.infinity, child: Text(_dtmf, textAlign: TextAlign.center, style: const TextStyle(color: Colors.white, fontSize: 20))),
            ])
          else if (!ringingIn)
            Wrap(spacing: 24, runSpacing: 24, alignment: WrapAlignment.center, children: [
              _btn(_muted ? Icons.mic_off : Icons.mic, 'Mute', _muted, () { setState(() => _muted = !_muted); widget.sip.toggleMute(_muted); }),
              _btn(Icons.dialpad, 'Keypad', _keypad, () => setState(() => _keypad = !_keypad)),
              _btn(_speaker ? Icons.volume_up : Icons.hearing, 'Speaker', _speaker, () { setState(() => _speaker = !_speaker); widget.sip.speaker(_speaker); }),
              _btn(_held ? Icons.play_arrow : Icons.pause, _held ? 'Resume' : 'Hold', _held, () { setState(() => _held = !_held); widget.sip.hold(_held); }),
            ]),
          if (_keypad) TextButton(onPressed: () => setState(() => _keypad = false), child: const Text('Hide keypad')),
          const SizedBox(height: 32),
          Row(mainAxisAlignment: MainAxisAlignment.spaceEvenly, children: [
            if (ringingIn)
              FloatingActionButton.large(
                heroTag: 'answer', backgroundColor: Colors.green,
                onPressed: () { Sounds.stopRinging(); widget.sip.answer(); },
                child: const Icon(Icons.call, color: Colors.white)),
            FloatingActionButton.large(
              heroTag: 'hangup', backgroundColor: Colors.red,
              onPressed: () => widget.sip.hangup(),
              child: const Icon(Icons.call_end, color: Colors.white)),
          ]),
          const SizedBox(height: 48),
        ]),
      ),
    );
  }

  Widget _btn(IconData icon, String label, bool on, VoidCallback onTap) => Column(mainAxisSize: MainAxisSize.min, children: [
        IconButton.filled(
          style: IconButton.styleFrom(backgroundColor: on ? Colors.white : Colors.white12, foregroundColor: on ? Colors.black : Colors.white, fixedSize: const Size(64, 64)),
          icon: Icon(icon), onPressed: onTap),
        const SizedBox(height: 6),
        Text(label, style: const TextStyle(color: Colors.white70)),
      ]);
}
