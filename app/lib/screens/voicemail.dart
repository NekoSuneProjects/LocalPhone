import 'package:audioplayers/audioplayers.dart';
import 'package:flutter/material.dart';
import '../api.dart';
import '../sip.dart';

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
    _player.onPlayerComplete.listen((_) => setState(() => _playing = null));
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

  @override
  Widget build(BuildContext context) {
    return RefreshIndicator(
      onRefresh: reload,
      child: _items.isEmpty
          ? ListView(children: const [Padding(padding: EdgeInsets.all(48), child: Center(child: Text('No voicemail. Dial *86 to set your greeting.')))])
          : ListView(children: [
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
                    leading: IconButton(icon: Icon(_playing == v['id'] ? Icons.stop_circle : Icons.play_circle, size: 36), onPressed: () => _play(v)),
                    title: Text(v['fromDisplay'] ?? v['from_e164'], style: TextStyle(fontWeight: v['heard_at'] == null ? FontWeight.bold : FontWeight.normal)),
                    subtitle: Text([
                      '${v['duration_s']}s • ${DateTime.fromMillisecondsSinceEpoch(v['created_at']).toLocal().toString().substring(0, 16)}',
                      if (v['transcript'] != null) '"${v['transcript']}"',
                    ].join('\n')),
                    isThreeLine: v['transcript'] != null,
                    trailing: PopupMenuButton<String>(
                      onSelected: (a) async {
                        if (a == 'call') {
                          if (widget.sip.registered) {
                            await widget.sip.call((v['from_e164'] as String).replaceFirst('+', ''));
                          } else {
                            final r = await widget.api.clickToCall(v['from_e164']);
                            if (context.mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(r['message'] ?? 'Calling…')));
                          }
                        } else if (a == 'delete') {
                          await widget.api.voicemailDelete(v['id']);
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
