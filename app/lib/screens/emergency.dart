import 'dart:io' show Platform;
import 'package:flutter/material.dart';
import 'package:url_launcher/url_launcher.dart';

/// Shown when someone dials an emergency number. We never connect it - we send them to a real phone.
Future<void> showEmergencyDialog(BuildContext context, String number, String message) {
  final canOpenDialer = Platform.isAndroid; // tel: opens the system dialer pre-filled (does NOT auto-call)
  return showDialog(
    context: context,
    builder: (c) => AlertDialog(
      icon: const Icon(Icons.emergency, color: Colors.red, size: 48),
      title: const Text('Emergency calls not supported'),
      content: Text('$message\n\n${canOpenDialer ? 'Tap below to open your phone\'s real dialer with $number.' : 'Use your mobile phone to call $number.'}'),
      actions: [
        TextButton(onPressed: () => Navigator.pop(c), child: const Text('Close')),
        if (canOpenDialer)
          FilledButton.icon(
            style: FilledButton.styleFrom(backgroundColor: Colors.red),
            icon: const Icon(Icons.phone),
            label: const Text('Open phone dialer'),
            onPressed: () {
              Navigator.pop(c);
              launchUrl(Uri(scheme: 'tel', path: number.replaceAll(RegExp(r'[^\d+]'), '')));
            },
          ),
      ],
    ),
  );
}
