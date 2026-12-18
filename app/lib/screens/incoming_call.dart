import 'dart:async';
import 'dart:io' show Platform;
import 'dart:math';
import 'package:flutter/material.dart';
import 'package:flutter_webrtc/flutter_webrtc.dart';
import '../api.dart';
import 'trust.dart';
import '../sip.dart';
import '../sounds.dart';
import 'emergency.dart';

/// Full-screen call: ringing, in call, second call, transfer, video. HomeScreen opens it for every call.
class CallScreen extends StatefulWidget {
  final SipService sip;
  final Api api;
  /// Do Not Disturb is on: show the call but don't make noise.
  final bool silent;
  const CallScreen({super.key, required this.sip, required this.api, this.silent = false});
  @override
  State<CallScreen> createState() => _CallScreenState();
}

class _CallScreenState extends State<CallScreen> {
  SipService get sip => widget.sip;
  final _localView = RTCVideoRenderer();
  final _remoteView = RTCVideoRenderer();
  late final Timer _tick;
  bool _viewsReady = false;
  String? _pictureFrom; // the call whose picture has arrived
  bool _bars = true; // buttons over a picture can be hidden with a tap
  bool _keypad = false;
  String _dtmf = '';
  DialResult? _who; // checked business, or a number staff warned about
  String? _soundFor; // which call the current ring/ringback belongs to
  CallInfo? _waitingSeen;
  bool _wasConnected = false;
  bool _closing = false;

  @override
  void initState() {
    super.initState();
    Future.wait([_localView.initialize(), _remoteView.initialize()]).then((_) {
      if (!mounted) return;
      _viewsReady = true;
      // Phones that don't announce "camera on" (or whose message got lost): show the picture when it arrives.
      _remoteView.onResize = _remoteView.onFirstFrameRendered = () {
        if (mounted && _remoteView.videoWidth > 0) setState(() => _pictureFrom = sip.current?.call.id);
      };
      _onChange();
    });
    _tick = Timer.periodic(const Duration(seconds: 1), (_) { if (mounted) setState(() {}); });
    sip.addListener(_onChange);
    _onChange();
  }

  @override
  void dispose() {
    sip.removeListener(_onChange);
    _tick.cancel();
    Sounds.stopRinging();
    _localView.dispose();
    _remoteView.dispose();
    super.dispose();
  }

  void _onChange() {
    final c = sip.current;
    if (c == null) {
      _ended();
      return;
    }
    if (c.connectedAt != null) {
      if (_soundFor != null || !_wasConnected) {
        Sounds.stopRinging();
        if (!_wasConnected) Sounds.connect();
        _soundFor = null;
      }
      _wasConnected = true;
    } else if (_soundFor != c.call.id) {
      _soundFor = c.call.id;
      _who = null;
      if (c.number.length >= 7) {
        widget.api.dialCheck('+${c.number}').then((r) { if (mounted && sip.current == c) setState(() => _who = r); }).ignore();
      }
      final digits = '+${c.number}';
      if (c.incoming) {
        Sounds.startRinging(perContact: widget.api.contactFor(digits)?['ringtone'] as String?, silent: widget.silent);
      } else {
        Sounds.ringback(c.number.startsWith('44') ? 'GB' : 'US');
      }
    }
    if (c.remote != null) Sounds.stopRinging(); // the server plays ringback itself (early media)
    final w = sip.other;
    if (w != null && w != _waitingSeen && w.ringing) Sounds.callWaiting();
    _waitingSeen = w;
    if (_viewsReady) {
      if (_localView.srcObject != c.videoStream) _localView.srcObject = c.videoStream;
      if (_remoteView.srcObject != c.remote) _remoteView.srcObject = c.remote;
    }
    if (mounted) setState(() {});
  }

  Future<void> _ended() async {
    if (_closing) return;
    _closing = true;
    final messenger = ScaffoldMessenger.of(context);
    final nav = Navigator.of(context);
    final why = switch (sip.lastFailure) { 486 || 600 => 'Busy', 404 || 484 || 604 => 'Not in service', 480 || 408 => 'No answer', 603 => 'Declined', _ => null };
    await Sounds.hangup();
    if (why == 'Busy') Sounds.busy();
    if (why == 'Not in service') Sounds.notInService();
    if (why != null) messenger.showSnackBar(SnackBar(content: Text(why)));
    if (mounted) nav.removeRoute(ModalRoute.of(context)!);
  }

  String _statusOf(CallInfo c) {
    if (c.held) return 'On hold';
    if (c.connectedAt != null) {
      final d = DateTime.now().difference(c.connectedAt!);
      return '${d.inMinutes.toString().padLeft(2, '0')}:${(d.inSeconds % 60).toString().padLeft(2, '0')}';
    }
    return c.incoming ? (c.video ? 'Incoming video call' : 'Incoming LocalPhone call') : 'Calling…';
  }

  /// Ask for a number and check it with the server (emergency numbers never get through).
  Future<(String, String)?> _askNumber(String title) async {
    final input = TextEditingController();
    final text = await showDialog<String>(
      context: context,
      builder: (c) => AlertDialog(
        title: Text(title),
        content: Column(mainAxisSize: MainAxisSize.min, children: [
          TextField(controller: input, autofocus: true, keyboardType: TextInputType.phone, decoration: const InputDecoration(labelText: 'LocalPhone number'), onSubmitted: (v) => Navigator.pop(c, v)),
          const SizedBox(height: 8),
          SizedBox(
            width: 320, height: 200,
            child: ListView(children: [
              for (final k in widget.api.contactList)
                ListTile(dense: true, title: Text(k['name']), subtitle: Text(k['display']), onTap: () => Navigator.pop(c, k['e164'] as String)),
            ]),
          ),
        ]),
        actions: [
          TextButton(onPressed: () => Navigator.pop(c), child: const Text('Cancel')),
          FilledButton(onPressed: () => Navigator.pop(c, input.text), child: const Text('OK')),
        ],
      ),
    );
    if (text == null || text.trim().isEmpty) return null;
    try {
      final r = await widget.api.dialCheck(text);
      if (!mounted) return null;
      if (r.kind == 'emergency') {
        Sounds.emergencyWarning();
        await showEmergencyDialog(context, text, r.message ?? '');
        return null;
      }
      if (!r.canCall || r.e164 == null) {
        _snack(r.message ?? 'Not a LocalPhone number');
        return null;
      }
      return (r.e164!.substring(1), r.name ?? widget.api.nameOf(r.e164!));
    } catch (e) {
      _snack('$e');
      return null;
    }
  }

  void _snack(String s) {
    if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(s)));
  }

  Future<void> _transfer() async {
    final t = await _askNumber('Transfer to');
    if (t != null) sip.transfer(t.$1);
  }

  Future<void> _addCall() async {
    final t = await _askNumber('Add a call');
    if (t != null && !await sip.call(t.$1, title: t.$2)) _snack('Could not start the second call');
  }

  Future<void> _camera() async {
    try {
      sip.current?.sending == VideoSource.camera ? await sip.stopVideo() : await sip.startCamera();
    } catch (e) {
      _snack('$e');
    }
  }

  Future<void> _share() async {
    try {
      if (sip.current?.sharing == true) return await sip.stopVideo();
      if (Platform.isAndroid) return await sip.shareScreen();
      if (Platform.isLinux && Platform.environment['XDG_SESSION_TYPE'] == 'wayland') {
        return _snack('Screen sharing on Linux needs an X11 session ("Xorg" on the login screen). Wayland is not supported yet.');
      }
      final sources = await desktopCapturer.getSources(types: [SourceType.Screen, SourceType.Window]);
      if (!mounted) return;
      if (sources.isEmpty) return _snack('No screen found to share');
      final pick = await showDialog<DesktopCapturerSource>(
        context: context,
        builder: (c) => SimpleDialog(title: const Text('Share what?'), children: [
          const Padding(padding: EdgeInsets.fromLTRB(24, 0, 24, 8), child: Text('The other person sees everything in it, including notifications.')),
          for (final s in sources)
            ListTile(contentPadding: const EdgeInsets.symmetric(horizontal: 24), leading: Icon(s.type == SourceType.Screen ? Icons.monitor : Icons.web_asset),
                title: Text(s.name.isEmpty ? 'Screen' : s.name, maxLines: 1, overflow: TextOverflow.ellipsis), onTap: () => Navigator.pop(c, s)),
        ]),
      );
      if (pick != null) await sip.shareScreen(pick.id);
    } catch (e) {
      _snack('Screen sharing did not start: $e');
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = sip.current;
    if (c == null) return const Scaffold(backgroundColor: Color(0xFF0F172A));
    final w = sip.other;
    final connected = c.connectedAt != null;
    final showRemote = _viewsReady && connected && !c.held && (c.remoteVideo ?? _pictureFrom == c.call.id);
    final showLocal = _viewsReady && c.sending != VideoSource.off;
    final bars = !showRemote || _bars || _keypad || w != null;
    return PopScope(
      canPop: false, // a call ends with the red button, not by swiping back
      child: Scaffold(
        backgroundColor: const Color(0xFF0F172A),
        body: Stack(children: [
          if (showRemote)
            Positioned.fill(
              child: Semantics(
                label: '${c.title}, video. Tap to ${bars ? 'hide' : 'show'} the buttons', button: true,
                child: GestureDetector(behavior: HitTestBehavior.opaque, onTap: () => setState(() => _bars = !_bars), child: RTCVideoView(_remoteView)),
              ),
            ),
          // Dim the picture a little so the white text and buttons stay readable.
          if (showRemote && bars) const Positioned.fill(child: IgnorePointer(child: ColoredBox(color: Color(0x66000000)))),
          if (bars) SafeArea(
            child: Column(children: [
              if (w != null) _otherCall(w),
              const SizedBox(height: 24),
              if (!showRemote) const ExcludeSemantics(child: CircleAvatar(radius: 48, child: Icon(Icons.person, size: 48))),
              const SizedBox(height: 16),
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 16),
                child: Semantics(liveRegion: true, header: true,
                    child: Text(c.title, textAlign: TextAlign.center, style: const TextStyle(fontSize: 26, color: Colors.white))),
              ),
              const SizedBox(height: 8),
              if (_who?.verified == true && _who?.warning == null)
                Padding(padding: const EdgeInsets.only(bottom: 8), child: Chip(avatar: const TrustIcon(verified: true), label: Text('Verified business: ${_who!.name}'))),
              if (_who?.warning != null)
                Padding(padding: const EdgeInsets.fromLTRB(16, 0, 16, 8), child: Semantics(liveRegion: true, child: Card(color: Colors.red.shade900,
                    child: Padding(padding: const EdgeInsets.all(12), child: Text('⚠️ ${warningText(_who!.warning!)}', textAlign: TextAlign.center, style: const TextStyle(color: Colors.white)))))),
              Text(_statusOf(c), style: const TextStyle(color: Colors.white70, fontSize: 16)),
              if (c.sharing)
                const Padding(padding: EdgeInsets.only(top: 8), child: Chip(avatar: Icon(Icons.screen_share, size: 18), label: Text('You are sharing your screen'))),
              if (showLocal)
                Align(
                  alignment: Alignment.centerRight,
                  child: Container(margin: const EdgeInsets.all(12), width: c.sharing ? 160 : 110, height: c.sharing ? 100 : 150, clipBehavior: Clip.antiAlias,
                      decoration: BoxDecoration(borderRadius: BorderRadius.circular(12), color: Colors.black45),
                      child: Semantics(label: c.sharing ? 'Preview of your shared screen' : 'Your camera', child: RTCVideoView(_localView, mirror: !c.sharing,
                          objectFit: c.sharing ? RTCVideoViewObjectFit.RTCVideoViewObjectFitContain : RTCVideoViewObjectFit.RTCVideoViewObjectFitCover))),
                ),
              Expanded(
                child: Center(
                  child: SingleChildScrollView(child: _keypad ? _keys() : (connected ? _controls(c, w) : const SizedBox.shrink())),
                ),
              ),
              if (_keypad) TextButton(onPressed: () => setState(() => _keypad = false), child: const Text('Hide keypad')),
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 24),
                child: Row(mainAxisAlignment: MainAxisAlignment.spaceEvenly, children: [
                  if (c.ringing)
                    FloatingActionButton.large(heroTag: 'answer', tooltip: 'Answer', backgroundColor: Colors.green.shade700,
                        onPressed: () { Sounds.stopRinging(); sip.answer(); }, child: const Icon(Icons.call, color: Colors.white)),
                  if (c.ringing && c.video)
                    FloatingActionButton.large(heroTag: 'answerv', tooltip: 'Answer with video', backgroundColor: Colors.green.shade700,
                        onPressed: () { Sounds.stopRinging(); sip.answer(video: true); }, child: const Icon(Icons.videocam, color: Colors.white)),
                  FloatingActionButton.large(heroTag: 'hangup', tooltip: c.ringing ? 'Decline' : 'Hang up', backgroundColor: Colors.red.shade700,
                      onPressed: sip.hangup, child: const Icon(Icons.call_end, color: Colors.white)),
                ]),
              ),
            ]),
          ),
        ]),
      ),
    );
  }

  Widget _otherCall(CallInfo w) => Semantics(
        liveRegion: true,
        child: Material(
          color: Colors.white12,
          child: ListTile(
            textColor: Colors.white, iconColor: Colors.white,
            leading: Icon(w.ringing ? Icons.ring_volume : Icons.pause),
            title: Text(w.title),
            subtitle: Text(w.ringing ? 'Is calling you' : 'On hold'),
            trailing: Row(mainAxisSize: MainAxisSize.min, children: [
              TextButton(onPressed: sip.swap, child: Text(w.ringing ? 'Hold & answer' : 'Switch')),
              IconButton(tooltip: w.ringing ? 'Decline' : 'End this call', icon: const Icon(Icons.call_end, color: Colors.redAccent), onPressed: sip.declineWaiting),
            ]),
          ),
        ),
      );

  Widget _controls(CallInfo c, CallInfo? w) => Wrap(spacing: 24, runSpacing: 20, alignment: WrapAlignment.center, children: [
        _btn(c.muted ? Icons.mic_off : Icons.mic, 'Mute', sip.toggleMute, on: c.muted),
        _btn(Icons.dialpad, 'Keypad', () => setState(() => _keypad = true)),
        if (Platform.isAndroid) _btn(sip.speakerOn ? Icons.volume_up : Icons.hearing, 'Speaker', () => sip.speaker(!sip.speakerOn), on: sip.speakerOn),
        _btn(c.held ? Icons.play_arrow : Icons.pause, c.held ? 'Resume' : 'Hold', () => sip.hold(!c.held), on: c.held),
        if (w == null) _btn(Icons.add_call, 'Add call', _addCall),
        if (w == null) _btn(Icons.phone_forwarded, 'Transfer', _transfer),
        if (sip.canCompleteTransfer) _btn(Icons.merge, 'Merge (3-way)', () => sip.merge('${100000 + Random.secure().nextInt(900000)}')),
        if (sip.canCompleteTransfer) _btn(Icons.phone_forwarded, 'Connect them & leave', sip.completeTransfer),
        if (c.canVideo) _btn(c.sending == VideoSource.camera ? Icons.videocam : Icons.videocam_off, 'Camera', _camera, on: c.sending == VideoSource.camera),
        if (c.sending == VideoSource.camera && Platform.isAndroid) _btn(Icons.cameraswitch, 'Flip camera', sip.switchCamera),
        if (c.canVideo) _btn(Icons.screen_share, c.sharing ? 'Stop sharing' : 'Share screen', _share, on: c.sharing),
      ]);

  Widget _keys() => Column(mainAxisSize: MainAxisSize.min, children: [
        Text(_dtmf, textAlign: TextAlign.center, style: const TextStyle(color: Colors.white, fontSize: 20)),
        const SizedBox(height: 12),
        SizedBox(
          width: 252,
          child: Wrap(spacing: 12, runSpacing: 12, children: [
            for (final k in ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'])
              SizedBox(
                width: 72, height: 72,
                child: FilledButton.tonal(
                  style: FilledButton.styleFrom(shape: const CircleBorder()),
                  onPressed: () { sip.dtmf(k); Sounds.dtmf(k); setState(() => _dtmf += k); },
                  child: Text(k, semanticsLabel: k == '*' ? 'star' : k == '#' ? 'pound' : k, style: const TextStyle(fontSize: 24)),
                ),
              ),
          ]),
        ),
      ]);

  Widget _btn(IconData icon, String label, VoidCallback onTap, {bool on = false}) => SizedBox(
        width: 92,
        child: MergeSemantics(
          child: Semantics(
            toggled: on,
            child: Column(mainAxisSize: MainAxisSize.min, children: [
              IconButton.filled(
                style: IconButton.styleFrom(backgroundColor: on ? Colors.white : Colors.white24, foregroundColor: on ? Colors.black : Colors.white, fixedSize: const Size(64, 64)),
                icon: Icon(icon), onPressed: onTap),
              const SizedBox(height: 6),
              Text(label, textAlign: TextAlign.center, style: const TextStyle(color: Colors.white)),
            ]),
          ),
        ),
      );
}
