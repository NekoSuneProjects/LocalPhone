// RCS-style message parts: rich cards, quick-reply chips, location, voice notes, delivery ticks.
import 'dart:io';
import 'package:audioplayers/audioplayers.dart';
import 'package:flutter/material.dart';
import 'package:geolocator/geolocator.dart';
import 'package:path_provider/path_provider.dart';
import 'package:record/record.dart';
import 'package:url_launcher/url_launcher.dart';
import '../api.dart';

Uri mapUri(double lat, double lng) => Uri.parse('https://www.openstreetmap.org/?mlat=$lat&mlon=$lng#map=16/$lat/$lng');

/// Sent ✓ / delivered ✓✓ / read ✓✓ (blue).
Widget statusTicks(String? status) => switch (status) {
      'read' => const Icon(Icons.done_all, size: 14, color: Colors.lightBlueAccent),
      'delivered' => const Icon(Icons.done_all, size: 14),
      'sent' => const Icon(Icons.check, size: 14),
      _ => const SizedBox.shrink(),
    };

class RichContentView extends StatelessWidget {
  final Map<String, dynamic> rich;
  final Api api;
  final Map<String, dynamic>? voiceMedia;
  final void Function(String text) onQuickReply;
  final void Function(String number) onCall;
  const RichContentView({super.key, required this.rich, required this.api, required this.onQuickReply, required this.onCall, this.voiceMedia});

  @override
  Widget build(BuildContext context) {
    final card = rich['card'] as Map<String, dynamic>?;
    final loc = rich['location'] as Map<String, dynamic>?;
    final chips = (rich['suggestions'] as List?)?.cast<String>() ?? const [];
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      if (card != null)
        Card(
          margin: const EdgeInsets.only(top: 4),
          clipBehavior: Clip.antiAlias,
          child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            if (card['mediaId'] != null) Image.network(api.mediaUrl(card['mediaId']), height: 140, fit: BoxFit.cover),
            Padding(
              padding: const EdgeInsets.all(10),
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(card['title'], style: Theme.of(context).textTheme.titleMedium),
                if (card['description'] != null) Text(card['description']),
              ]),
            ),
            for (final a in (card['actions'] as List? ?? []).cast<Map<String, dynamic>>())
              TextButton.icon(
                icon: Icon(switch (a['type']) { 'url' => Icons.open_in_new, 'call' => Icons.call, 'location' => Icons.place, _ => Icons.reply }),
                label: Text(a['label']),
                onPressed: () {
                  switch (a['type']) {
                    case 'url': launchUrl(Uri.parse(a['value']), mode: LaunchMode.externalApplication);
                    case 'call': onCall(a['value']);
                    case 'location':
                      final p = (a['value'] as String).split(',');
                      launchUrl(mapUri(double.parse(p[0]), double.parse(p[1])), mode: LaunchMode.externalApplication);
                    default: onQuickReply(a['value']);
                  }
                },
              ),
          ]),
        ),
      if (loc != null)
        ListTile(
          contentPadding: EdgeInsets.zero,
          leading: const Icon(Icons.place, color: Colors.redAccent),
          title: Text(loc['label'] ?? 'Shared location'),
          subtitle: Text('${loc['lat']}, ${loc['lng']}'),
          onTap: () => launchUrl(mapUri((loc['lat'] as num).toDouble(), (loc['lng'] as num).toDouble()), mode: LaunchMode.externalApplication),
        ),
      if (rich['voiceNote'] != null && voiceMedia != null) VoiceNotePlayer(url: api.mediaUrl(voiceMedia!['id']), seconds: rich['voiceNote']['durationS']),
      if (chips.isNotEmpty)
        Wrap(spacing: 6, children: [for (final c in chips) ActionChip(label: Text(c), onPressed: () => onQuickReply(c))]),
    ]);
  }
}

class VoiceNotePlayer extends StatefulWidget {
  final String url;
  final int seconds;
  const VoiceNotePlayer({super.key, required this.url, required this.seconds});
  @override
  State<VoiceNotePlayer> createState() => _VoiceNotePlayerState();
}

class _VoiceNotePlayerState extends State<VoiceNotePlayer> {
  final _p = AudioPlayer();
  bool _playing = false;

  @override
  void initState() {
    super.initState();
    _p.onPlayerComplete.listen((_) => setState(() => _playing = false));
  }

  @override
  void dispose() {
    _p.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Row(mainAxisSize: MainAxisSize.min, children: [
        IconButton(
          icon: Icon(_playing ? Icons.stop : Icons.play_arrow),
          onPressed: () async {
            if (_playing) { await _p.stop(); } else { await _p.play(UrlSource(widget.url)); }
            setState(() => _playing = !_playing);
          },
        ),
        const Icon(Icons.graphic_eq),
        Text(' ${widget.seconds}s'),
      ]);
}

/// Record a voice note. Returns (bytes, mime, seconds) or null.
class VoiceRecorder {
  final _rec = AudioRecorder();
  DateTime? _start;

  Future<bool> start() async {
    if (!await _rec.hasPermission()) return false;
    final dir = await getTemporaryDirectory();
    _start = DateTime.now();
    await _rec.start(const RecordConfig(encoder: AudioEncoder.aacLc, bitRate: 64000), path: '${dir.path}/lp_voice_${_start!.millisecondsSinceEpoch}.m4a');
    return true;
  }

  Future<(List<int>, String, int)?> stop() async {
    final path = await _rec.stop();
    if (path == null || _start == null) return null;
    final secs = DateTime.now().difference(_start!).inSeconds.clamp(1, 600);
    final bytes = await File(path).readAsBytes();
    await File(path).delete().catchError((_) => File(path));
    return (bytes, 'audio/mp4', secs);
  }
}

/// Current location for "share location". Null if denied/unavailable.
Future<Position?> currentPosition() async {
  if (!await Geolocator.isLocationServiceEnabled()) return null;
  var perm = await Geolocator.checkPermission();
  if (perm == LocationPermission.denied) perm = await Geolocator.requestPermission();
  if (perm == LocationPermission.denied || perm == LocationPermission.deniedForever) return null;
  return Geolocator.getCurrentPosition();
}
