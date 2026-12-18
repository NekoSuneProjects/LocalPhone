import 'package:flutter/material.dart';
import '../ads.dart';
import '../api.dart';
import '../sip.dart';

/// Credits: how many you have, and earning more by watching an ad (Android).
class CreditsScreen extends StatefulWidget {
  final Api api;
  final SipService sip;
  const CreditsScreen({super.key, required this.api, required this.sip});
  @override
  State<CreditsScreen> createState() => _CreditsScreenState();
}

class _CreditsScreenState extends State<CreditsScreen> {
  Map<String, dynamic>? _info;
  bool _busy = false, _choices = false;

  @override
  void initState() {
    super.initState();
    _load().then((_) {}, onError: (Object e) => _snack('$e'));
    RewardAds.hasPrivacyChoices().then((v) { if (mounted) setState(() => _choices = v); }).ignore();
  }

  void _snack(String s) {
    if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(s)));
  }

  Future<int> _load() async {
    final i = await widget.api.credits();
    if (mounted) setState(() => _info = i);
    return i['balance'] as int;
  }

  Future<void> _watch(Map<String, dynamic> ads) async {
    if (widget.sip.current != null) return _snack('Finish your call first.');
    setState(() => _busy = true);
    try {
      final before = _info!['balance'] as int;
      final test = ads['test'] == true;
      if (!await RewardAds.watch(unit: ads['unit'], test: test, userId: widget.api.me!.id)) return _snack('No credits this time: the ad was closed early.');
      if (test) await widget.api.testReward();
      // Google tells the server within a few seconds.
      for (var i = 0; i < 10; i++) {
        if (await _load() > before) return _snack('You earned ${ads['credits']} credits.');
        await Future<void>.delayed(const Duration(seconds: 2));
      }
      _snack('Your credits are on their way. Look again in a few minutes.');
    } catch (e) {
      _snack('$e');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  static const _reasons = {'ad': 'Watched an ad', 'test_ad': 'Practice ad', 'admin': 'From LocalPhone staff'};

  @override
  Widget build(BuildContext context) {
    final i = _info;
    final ads = (i?['ads'] as Map?)?.cast<String, dynamic>();
    final left = ads?['left'] as int? ?? 0;
    return Scaffold(
      appBar: AppBar(title: const Text('Credits')),
      body: i == null
          ? const Center(child: CircularProgressIndicator(semanticsLabel: 'Loading'))
          : RefreshIndicator(
              onRefresh: _load,
              child: ListView(padding: const EdgeInsets.all(16), children: [
                Card(child: Padding(padding: const EdgeInsets.all(24), child: Column(children: [
                  Text('${i['balance']}', style: Theme.of(context).textTheme.displayMedium),
                  const Text('credits'),
                ]))),
                const SizedBox(height: 8),
                const Text('All calls and texts are free right now, so you do not need credits yet. You can already save them for later features. Credits are not money: you cannot send them to others or cash them in.'),
                const SizedBox(height: 16),
                if (ads == null)
                  const Text('Earning credits with ads is not switched on for this server.')
                else if (!RewardAds.supported)
                  const Text('You can earn credits by watching ads in the Android app.')
                else ...[
                  FilledButton.icon(
                    onPressed: _busy || left == 0 ? null : () => _watch(ads),
                    icon: const Icon(Icons.play_circle_outline),
                    label: Text(_busy ? 'One moment…' : left == 0 ? 'No more ads today' : 'Watch an ad: earn ${ads['credits']} credits'),
                  ),
                  const SizedBox(height: 4),
                  Text('$left of ${ads['perDay']} ads left in 24 hours.${ads['test'] == true ? ' These are practice ads: the credits are removed when real ads start.' : ''}'),
                ],
                if (_choices) const TextButton(onPressed: RewardAds.privacyChoices, child: Text('Ad privacy choices')),
                const Divider(height: 32),
                for (final h in (i['history'] as List).cast<Map<String, dynamic>>())
                  ListTile(
                    title: Text(_reasons[h['reason']] ?? '${h['reason']}'),
                    subtitle: Text([DateTime.fromMillisecondsSinceEpoch(h['created_at']).toString().substring(0, 16), if (h['note'] != null) h['note']].join('  •  ')),
                    trailing: Text('${(h['amount'] as int) > 0 ? '+' : ''}${h['amount']}', style: Theme.of(context).textTheme.titleMedium),
                  ),
              ]),
            ),
    );
  }
}
