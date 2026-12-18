# The incoming-call plugin reads its data classes by name.
-keep class com.hiennv.flutter_callkit_incoming.** { *; }
# WebRTC is called from native code.
-keep class org.webrtc.** { *; }
