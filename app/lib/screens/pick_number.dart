import 'package:flutter/material.dart';
import '../api.dart';

/// Choose a US state, then one of a few free numbers there. Null = cancelled.
Future<String?> pickNumber(BuildContext context, Api api, List<String> regions, {required String title, String? keep}) => showDialog<String>(
      context: context,
      builder: (_) => _PickNumber(api: api, regions: regions, title: title, keep: keep),
    );

class _PickNumber extends StatefulWidget {
  final Api api;
  final List<String> regions;
  final String title;
  final String? keep;
  const _PickNumber({required this.api, required this.regions, required this.title, this.keep});
  @override
  State<_PickNumber> createState() => _PickNumberState();
}

class _PickNumberState extends State<_PickNumber> {
  String? _region, _error;
  List<Map<String, dynamic>> _options = [];

  Future<void> _load(String region) async {
    try {
      final o = await widget.api.suggestNumbers(region);
      if (mounted) setState(() { _region = region; _options = o; _error = o.isEmpty ? 'No free numbers left here. Choose another state.' : null; });
    } catch (e) {
      if (mounted) setState(() => _error = '$e');
    }
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
        title: Text(_region == null ? '${widget.title}: where?' : '${widget.title}: $_region'),
        content: SizedBox(width: 340, height: 380, child: ListView(children: [
          if (_error != null) Padding(padding: const EdgeInsets.all(8), child: Semantics(liveRegion: true, child: Text(_error!))),
          if (_region == null) ...[
            if (widget.keep != null) ListTile(leading: const Icon(Icons.check), title: Text('Keep ${widget.api.pretty(widget.keep!)}'), onTap: () => Navigator.pop(context, widget.keep)),
            for (final r in widget.regions) ListTile(leading: const Icon(Icons.place_outlined), title: Text(r), onTap: () => _load(r)),
          ] else ...[
            for (final n in _options) ListTile(leading: const Icon(Icons.phone), title: Text(n['display']), onTap: () => Navigator.pop(context, n['e164'] as String)),
            ListTile(leading: const Icon(Icons.refresh), title: const Text('Show other numbers'), onTap: () => _load(_region!)),
            ListTile(leading: const Icon(Icons.arrow_back), title: const Text('Choose another state'), onTap: () => setState(() { _region = null; _error = null; })),
          ],
        ])),
        actions: [TextButton(onPressed: () => Navigator.pop(context), child: const Text('Cancel'))],
      );
}
