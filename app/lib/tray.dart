// Windows/Linux: system tray icon + desktop notifications. Closing the window keeps LocalPhone running so calls still ring.
import 'dart:io' show Platform, exit;
import 'package:local_notifier/local_notifier.dart';
import 'package:tray_manager/tray_manager.dart';
import 'package:window_manager/window_manager.dart';

class DesktopTray with TrayListener, WindowListener {
  static DesktopTray? _i;

  static bool get supported => Platform.isWindows || Platform.isLinux;

  static Future<void> start() async {
    if (!supported || _i != null) return;
    final t = _i = DesktopTray();
    try {
      await localNotifier.setup(appName: 'LocalPhone');
      await trayManager.setIcon(Platform.isWindows ? 'assets/tray.ico' : 'assets/tray.png');
      if (Platform.isWindows) await trayManager.setToolTip('LocalPhone'); // not available on Linux
      await trayManager.setContextMenu(Menu(items: [MenuItem(key: 'show', label: 'Open LocalPhone'), MenuItem.separator(), MenuItem(key: 'quit', label: 'Quit')]));
      trayManager.addListener(t);
      // Only hide to the tray when there is a tray icon to come back from.
      await windowManager.setPreventClose(true);
      windowManager.addListener(t);
    } catch (_) {
      // tray not available (e.g. some Linux desktops without appindicator): the window just closes normally
    }
  }

  static Future<void> notify(String title, String body) async {
    if (!supported) return;
    try {
      final n = LocalNotification(title: title, body: body);
      n.onClick = showWindow;
      await n.show();
    } catch (_) {}
  }

  static Future<void> showWindow() async {
    if (!supported) return;
    await windowManager.show();
    await windowManager.focus();
  }

  @override
  void onWindowClose() => windowManager.hide();

  @override
  void onTrayIconMouseDown() => showWindow();

  @override
  void onTrayIconRightMouseDown() => trayManager.popUpContextMenu();

  @override
  Future<void> onTrayMenuItemClick(MenuItem menuItem) async {
    if (menuItem.key == 'show') await showWindow();
    if (menuItem.key == 'quit') {
      await trayManager.destroy();
      await windowManager.destroy();
      exit(0);
    }
  }
}
