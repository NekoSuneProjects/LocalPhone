import 'package:audioplayers/audioplayers.dart';
import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import '../api.dart';
import '../sip.dart';
import 'rich.dart' show VoiceRecorder;

class VoicemailScreen extends StatefulWidget {
  final Api api;
  final SipService sip;
  const VoicemailScreen({super.key, required this.api, required this.sip});
  @override
  State<VoicemailScreen> createState() => VoicemailScreenState();
}

class VoicemailScreenState extends State<VoicemailScreen> {
  final _player = AudioPlayer();
  List<Map<String, dynamic>> _items = [];
  int? _playing;
  double _speed = 1.0;

  int get unheard => _items.where((v) => v['heard_at'] == null).length;

  @override
  void initState() {
    super.initState();
    reload();
    _player.onPlayerComplete.listen((_) { if (mounted) setState(() => _playing = null); });
  }

  @override
  void dispose() {
    _player.dispose();
    super.dispose();
  }

  Future<void> reload() async {
    try {
      final v = await widget.api.voicemails();
      if (mounted) setState(() => _items = v);
    } catch (_) {}
  }

  Future<void> _play(Map<String, dynamic> v) async {
    final id = v['id'] as int;
    if (_playing == id) {
      await _player.stop();
      setState(() => _playing = null);
      return;
    }
    await _player.play(UrlSource(widget.api.voicemailAudioUrl(id)));
    await _player.setPlaybackRate(_speed);
    setState(() => _playing = id);
    if (v['heard_at'] == null) {
      await widget.api.voicemailHeard(id);
      reload();
    }
  }

  final _recorder = VoiceRecorder();
  bool _recording = false;

  void _snack(String s) {
    if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(s)));
  }

  Widget _greetingTile() => ListTile(
        leading: Icon(_recording ? Icons.stop_circle : Icons.record_voice_over, color: _recording ? Colors.red : null),
        title: Text(_recording ? 'Recording… tap to stop and save' : 'Your greeting'),
        subtitle: _recording ? null : const Text('What callers hear before the beep'),
        onTap: _recording ? _saveGreeting : _greetingMenu,
      );

  Future<void> _greetingMenu() async {
    try {
      final g = await widget.api.greeting();
      if (!mounted) return;
      if (g['enabled'] != true) return _snack('Custom greetings are not turned on for this server. You can record one by dialing *86.');
      final a = await showDialog<String>(context: context, builder: (c) => SimpleDialog(
        title: Text(g['custom'] == true ? 'You have a custom greeting' : 'Using the standard greeting'),
        children: [
          SimpleDialogOption(onPressed: () => Navigator.pop(c, 'rec'), child: const Text('Record a new greeting')),
          SimpleDialogOption(onPressed: () => Navigator.pop(c, 'file'), child: const Text('Upload a 16-bit WAV file')),
          if (g['custom'] == true) SimpleDialogOption(onPressed: () => Navigator.pop(c, 'del'), child: const Text('Go back to the standard greeting')),
        ]));
      if (a == 'rec') {
        if (await _recorder.start(wav: true)) {
          if (mounted) setState(() => _recording = true);
        } else {
          _snack('Microphone access is needed to record.');
        }
      }
      if (a == 'file') {
        final f = (await FilePicker.platform.pickFiles(withData: true, type: FileType.custom, allowedExtensions: ['wav']))?.files.firstOrNull;
        if (f?.bytes != null) { await widget.api.uploadGreeting(f!.bytes!); _snack('Greeting saved'); }
      }
      if (a == 'del') { await widget.api.deleteGreeting(); _snack('Standard greeting restored'); }
    } catch (e) {
      _snack('$e');
    }
  }

  Future<void> _saveGreeting() async {
    setState(() => _recording = false);
    try {
      final r = await _recorder.stop();
      if (r == null) return;
      await widget.api.uploadGreeting(r.$1);
      _snack('Greeting saved');
    } catch (e) {
      _snack('$e');
    }
  }

  @override
  Widget build(BuildContext context) {
    return RefreshIndicator(
      onRefresh: reload,
      child: _items.isEmpty
          ? ListView(children: [_greetingTile(), const Padding(padding: EdgeInsets.all(48), child: Center(child: Text('No voicemail')))])
          : ListView(children: [
              _greetingTile(),
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 16),
                child: Row(children: [
                  const Text('Speed'),
                  Expanded(child: Slider(value: _speed, min: 0.5, max: 2, divisions: 6, label: '${_speed}x',
                      onChanged: (s) { setState(() => _speed = s); _player.setPlaybackRate(s); })),
                ]),
              ),
              for (final v in _items)
                Card(
                  margin: const EdgeInsets.symmetric(horizontal: 12, vertical: 4),
                  child: ListTile(
                    leading: IconButton(tooltip: _playing == v['id'] ? 'Stop' : 'Play voicemail', icon: Icon(_playing == v['id'] ? Icons.stop_circle : Icons.play_circle, size: 36), onPressed: () => _play(v)),
                    title: Text(widget.api.nameOf(v['from_e164']), style: TextStyle(fontWeight: v['heard_at'] == null ? FontWeight.bold : FontWeight.normal)),
                    subtitle: Text([
                      '${v['duration_s']}s • ${DateTime.fromMillisecondsSinceEpoch(v['created_at']).toLocal().toString().substring(0, 16)}',
                      if (v['transcript'] != null) '"${v['transcript']}"',
                    ].join('\n')),
                    isThreeLine: v['transcript'] != null,
                    trailing: PopupMenuButton<String>(
                      onSelected: (a) async {
                        if (a == 'call') {
                          if (await widget.sip.ready()) {
                            await widget.sip.call((v['from_e164'] as String).replaceFirst('+', ''), title: widget.api.nameOf(v['from_e164']));
                          } else {
                            final r = await widget.api.clickToCall(v['from_e164']);
                            if (context.mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(r['message'] ?? 'Calling…')));
                          }
                        } else if (a == 'delete') {
                          if (_playing == v['id']) await _player.stop();
                          if (mounted) setState(() { _playing = _playing == v['id'] ? null : _playing; _items = [for (final x in _items) if (x['id'] != v['id']) x]; }); // gone at once
                          try {
                            await widget.api.voicemailDelete(v['id']);
                          } catch (e) {
                            _snack('$e');
                          }
                          reload();
                        }
                      },
                      itemBuilder: (_) => const [PopupMenuItem(value: 'call', child: Text('Call back')), PopupMenuItem(value: 'delete', child: Text('Delete'))],
                    ),
                  ),
                ),
            ]),
    );
  }
}
