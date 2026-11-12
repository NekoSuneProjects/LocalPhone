// Windows/Linux: system tray icon + desktop notifications.
import 'dart:io' show Platform;
import 'package:local_notifier/local_notifier.dart';
import 'package:tray_manager/tray_manager.dart';

class DesktopTray with TrayListener {
  static DesktopTray? _i;
  void Function()? onShow;
  void Function()? onQuit;

  static bool get supported => Platform.isWindows || Platform.isLinux;

  static Future<void> start({required void Function() onShow, required void Function() onQuit}) async {
    if (!supported || _i != null) return;
    final t = DesktopTray().._setup(onShow, onQuit);
    _i = t;
    try {
      await localNotifier.setup(appName: 'LocalPhone');
      await trayManager.setIcon(Platform.isWindows ? 'assets/tray.ico' : 'assets/tray.png');
      await trayManager.setToolTip('LocalPhone');
      await trayManager.setContextMenu(Menu(items: [MenuItem(key: 'show', label: 'Open LocalPhone'), MenuItem.separator(), MenuItem(key: 'quit', label: 'Quit')]));
      trayManager.addListener(t);
    } catch (_) {
      // tray not available (e.g. some Linux desktops without appindicator)
    }
  }

  void _setup(void Function() show, void Function() quit) {
    onShow = show;
    onQuit = quit;
  }

  static Future<void> notify(String title, String body) async {
    if (!supported) return;
    try {
      await LocalNotification(title: title, body: body).show();
    } catch (_) {}
  }

  @override
  void onTrayIconMouseDown() => onShow?.call();

  @override
  void onTrayMenuItemClick(MenuItem item) {
    if (item.key == 'show') onShow?.call();
    if (item.key == 'quit') onQuit?.call();
  }
}
