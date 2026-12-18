import 'package:flutter/material.dart';
import '../api.dart';

/// Warnings from LocalPhone staff (scam, abuse) and checked business names.
String warningText(String warning) => switch (warning) {
      'suspected' => 'Possible scam: this number behaves like a scammer. Staff have not checked it yet. Never share codes, passwords or money.',
      'abuse' => 'Abuse warning: LocalPhone staff flagged this number.',
      _ => '${warning == 'fraud' ? 'Fraud' : 'Scam'} warning: LocalPhone staff flagged this number. Never share codes, passwords or money.',
    };

/// For staff menus.
const staffWarnings = ['scam', 'fraud', 'abuse'];

class TrustIcon extends StatelessWidget {
  final String? warning;
  final bool verified;
  const TrustIcon({super.key, this.warning, this.verified = false});
  @override
  Widget build(BuildContext context) => warning != null
      ? Icon(Icons.warning_amber, size: 18, color: Theme.of(context).colorScheme.error, semanticLabel: warningText(warning!).split(':').first)
      : verified ? const Icon(Icons.verified, size: 18, color: Colors.blue, semanticLabel: 'Verified business') : const SizedBox.shrink();
}

/// Ask before calling a number staff warned about. True = call.
Future<bool> confirmWarned(BuildContext context, DialResult r) async {
  if (r.warning == null) return true;
  return await showDialog<bool>(context: context, builder: (c) => AlertDialog(
        icon: const Icon(Icons.warning_amber),
        title: Text('Call ${r.name ?? r.display}?'), content: Text(warningText(r.warning!)),
        actions: [
          FilledButton(onPressed: () => Navigator.pop(c, false), child: const Text("Don't call")),
          TextButton(onPressed: () => Navigator.pop(c, true), child: const Text('Call anyway')),
        ])) ?? false;
}
