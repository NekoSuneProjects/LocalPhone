# sip_ua 1.0.1, patched for LocalPhone

Copy of https://pub.dev/packages/sip_ua (MIT, see LICENSE) with these changes, marked `LocalPhone patch`:

- `rtc_session.dart`: the original turns the camera on by itself when the other side sends a re-INVITE with a video line.
  LocalPhone calls always have a video line, so that would switch cameras on without asking.
- `rtc_session.dart`: when the network drops for a moment, reconnect (ICE restart) instead of asking for a "video upgrade", which could open devices or end the call.
- `rtc_session.dart`: adds the `a=mid` labels FreeSWITCH leaves out (`_setRemoteDescription`). Without them the video line never connects.
- `logger.dart`, `stack_trace_nj.dart`: release builds only log warnings (not numbers and login data), and file paths like `D:/` no longer crash the logger.
