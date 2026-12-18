import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:mime/mime.dart';
import '../api.dart';

class _Action {
  String type = 'reply';
  final label = TextEditingController();
  final value = TextEditingController();
}

class _Card {
  final title = TextEditingController();
  final text = TextEditingController();
  String? mediaId, mediaName;
  final actions = <_Action>[];

  Map<String, dynamic> toJson() => {
        'title': title.text.trim(),
        if (text.text.trim().isNotEmpty) 'description': text.text.trim(),
        if (mediaId != null) 'mediaId': mediaId,
        'actions': [
          for (final a in actions)
            if (a.label.text.trim().isNotEmpty)
              // A reply button with no text of its own sends its label.
              {'type': a.type, 'label': a.label.text.trim(), 'value': a.type == 'reply' && a.value.text.trim().isEmpty ? a.label.text.trim() : a.value.text.trim()},
        ],
      };
}

/// Build a rich card (or several = carousel) with buttons and quick replies. `send` throws to keep the editor open.
class CardComposer extends StatefulWidget {
  final Api api;
  final Future<void> Function(Map<String, dynamic> rich) send;
  const CardComposer({super.key, required this.api, required this.send});
  @override
  State<CardComposer> createState() => _CardComposerState();
}

class _CardComposerState extends State<CardComposer> {
  final _cards = [_Card()];
  final _chips = TextEditingController();
  bool _busy = false;

  static const _types = {'reply': 'Reply', 'url': 'Open link (https)', 'call': 'Call number', 'location': 'Map (lat,lng)'};

  void _snack(Object e) {
    if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
  }

  Future<void> _image(_Card c) async {
    final f = (await FilePicker.platform.pickFiles(withData: true, type: FileType.image))?.files.firstOrNull;
    if (f?.bytes == null) return;
    try {
      c.mediaId = await widget.api.uploadMedia(f!.bytes!, lookupMimeType(f.name) ?? 'image/png', f.name);
      c.mediaName = f.name;
      if (mounted) setState(() {});
    } catch (e) {
      _snack(e);
    }
  }

  Future<void> _send() async {
    if (_cards.any((c) => c.title.text.trim().isEmpty)) return _snack('Every card needs a title');
    final chips = _chips.text.split(',').map((s) => s.trim()).where((s) => s.isNotEmpty).toList();
    setState(() => _busy = true);
    try {
      await widget.send({
        if (_cards.length == 1) 'card': _cards.first.toJson() else 'carousel': [for (final c in _cards) c.toJson()],
        if (chips.isNotEmpty) 'suggestions': chips,
      });
      if (mounted) Navigator.pop(context);
    } catch (e) {
      _snack(e);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Widget _cardEditor(int i) {
    final c = _cards[i];
    return Card(
      key: ObjectKey(c),
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Row(children: [
            Expanded(child: Text('Card ${i + 1}', style: Theme.of(context).textTheme.titleMedium)),
            if (_cards.length > 1) IconButton(tooltip: 'Remove card ${i + 1}', icon: const Icon(Icons.delete_outline), onPressed: () => setState(() => _cards.removeAt(i))),
          ]),
          TextField(controller: c.title, maxLength: 100, decoration: const InputDecoration(labelText: 'Title')),
          TextField(controller: c.text, maxLength: 1000, minLines: 1, maxLines: 5, decoration: const InputDecoration(labelText: 'Text (optional)')),
          TextButton.icon(onPressed: () => _image(c), icon: const Icon(Icons.image_outlined), label: Text(c.mediaName ?? 'Add a picture')),
          for (final a in c.actions)
            Padding(
              key: ObjectKey(a),
              padding: const EdgeInsets.only(bottom: 8),
              child: Row(children: [
                Expanded(
                  child: Column(children: [
                    DropdownButtonFormField<String>(initialValue: a.type, isExpanded: true, decoration: const InputDecoration(labelText: 'Button does'),
                        items: [for (final t in _types.entries) DropdownMenuItem(value: t.key, child: Text(t.value))], onChanged: (v) => setState(() => a.type = v!)),
                    TextField(controller: a.label, maxLength: 25, decoration: const InputDecoration(labelText: 'Button text', counterText: '')),
                    TextField(controller: a.value, maxLength: 500,
                        decoration: InputDecoration(counterText: '', labelText: switch (a.type) { 'url' => 'https:// link', 'call' => 'LocalPhone number', 'location' => 'Latitude,longitude', _ => 'Reply text (optional)' })),
                  ]),
                ),
                IconButton(tooltip: 'Remove button', icon: const Icon(Icons.close), onPressed: () => setState(() => c.actions.remove(a))),
              ]),
            ),
          if (c.actions.length < 4) TextButton.icon(onPressed: () => setState(() => c.actions.add(_Action())), icon: const Icon(Icons.smart_button), label: const Text('Add a button')),
        ]),
      ),
    );
  }

  @override
  Widget build(BuildContext context) => Scaffold(
        appBar: AppBar(title: Text(_cards.length == 1 ? 'New card' : 'New carousel'), actions: [
          Padding(padding: const EdgeInsets.only(right: 12), child: FilledButton(onPressed: _busy ? null : _send, child: const Text('Send'))),
        ]),
        body: ListView(padding: const EdgeInsets.all(12), children: [
          for (var i = 0; i < _cards.length; i++) _cardEditor(i),
          if (_cards.length < 10) OutlinedButton.icon(onPressed: () => setState(() => _cards.add(_Card())), icon: const Icon(Icons.add), label: const Text('Add another card (carousel)')),
          const SizedBox(height: 12),
          TextField(controller: _chips, decoration: const InputDecoration(labelText: 'Quick replies (optional)', helperText: 'Up to 5, separated by commas: Yes, No, Maybe')),
        ]),
      );
}
