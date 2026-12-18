// Rewarded ads (Android only): shown when somebody taps "Watch an ad" on the Credits page, never by themselves.
import 'dart:async';
import 'dart:io' show Platform;
import 'package:google_mobile_ads/google_mobile_ads.dart';

class RewardAds {
  static bool get supported => Platform.isAndroid;
  static bool _ready = false;

  /// Google's practice ad. Tapping your own real ads can get your AdMob account closed, so test with this one.
  static const _testUnit = 'ca-app-pub-3940256099942544/5224354917';

  /// Ask for consent where the law wants it (UK, EU...), then start the ads library.
  static Future<bool> _prepare() async {
    final done = Completer<void>();
    ConsentInformation.instance.requestConsentInfoUpdate(ConsentRequestParameters(),
        () => ConsentForm.loadAndShowConsentFormIfRequired((_) { if (!done.isCompleted) done.complete(); }),
        (_) { if (!done.isCompleted) done.complete(); });
    await done.future;
    if (!await ConsentInformation.instance.canRequestAds()) return false;
    if (!_ready) await MobileAds.instance.initialize();
    return _ready = true;
  }

  /// Show one ad. True = watched to the end. Throws a text the user can read when there is no ad.
  static Future<bool> watch({required String unit, required bool test, required int userId}) async {
    if (!await _prepare()) throw 'Ads need your privacy choice first. Try again and choose an option.';
    final loaded = Completer<RewardedAd>();
    await RewardedAd.load(
      adUnitId: test ? _testUnit : unit,
      request: const AdRequest(),
      rewardedAdLoadCallback: RewardedAdLoadCallback(
        onAdLoaded: loaded.complete,
        onAdFailedToLoad: (e) => loaded.completeError(e.code == 3 ? 'No ad is available right now. Try again later.' : 'The ad could not load. Check your internet connection.'),
      ),
    );
    final ad = await loaded.future;
    // Google tells our server who watched it. The server adds the credits, not this app.
    await ad.setServerSideOptions(ServerSideVerificationOptions(userId: '$userId'));
    var earned = false;
    final closed = Completer<bool>();
    ad.fullScreenContentCallback = FullScreenContentCallback(
      onAdDismissedFullScreenContent: (ad) { ad.dispose(); closed.complete(earned); },
      onAdFailedToShowFullScreenContent: (ad, _) { ad.dispose(); closed.completeError('The ad could not be shown. Try again.'); },
    );
    await ad.show(onUserEarnedReward: (ad, reward) => earned = true);
    return closed.future;
  }

  /// People must be able to change their privacy choice later.
  static Future<bool> hasPrivacyChoices() async =>
      supported && await ConsentInformation.instance.getPrivacyOptionsRequirementStatus() == PrivacyOptionsRequirementStatus.required;
  static Future<void> privacyChoices() => ConsentForm.showPrivacyOptionsForm((_) {});
}
