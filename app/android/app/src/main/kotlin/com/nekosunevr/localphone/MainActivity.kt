package com.nekosunevr.localphone

import android.content.Context
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel

class MainActivity : FlutterActivity() {
    /** "Stay connected" (StayService.kt): open a window on the app that is already running. */
    override fun provideFlutterEngine(context: Context): FlutterEngine? = if (StayService.enabled(context)) StayService.engine else null

    override fun shouldDestroyEngineWithHost() = !StayService.enabled(this)

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        connect(flutterEngine, applicationContext)
        StayService.engine = flutterEngine
        StayService.start(this)
    }

    override fun cleanUpFlutterEngine(flutterEngine: FlutterEngine) {
        super.cleanUpFlutterEngine(flutterEngine)
        if (shouldDestroyEngineWithHost() && StayService.engine === flutterEngine) StayService.engine = null
    }

    companion object {
        /** What the Dart side can ask Android to do. */
        fun connect(engine: FlutterEngine, context: Context) {
            MethodChannel(engine.dartExecutor.binaryMessenger, "localphone/call").setMethodCallHandler { call, result ->
                when (call.method) {
                    "update" -> CallService.update(context, call.argument<Boolean>("camera") == true, call.argument<Boolean>("screen") == true) { result.success(it) }
                    "stop" -> { CallService.stop(context); result.success(true) }
                    "stayOn" -> result.success(StayService.enabled(context))
                    "staySet" -> {
                        val on = call.argument<Boolean>("on") == true
                        StayService.set(context, on)
                        if (on) StayService.askBattery(context)
                        result.success(true)
                    }
                    "wake" -> { StayService.wake(context, 60_000); result.success(true) }
                    "canNotify" -> result.success(context.getSystemService(android.app.NotificationManager::class.java).areNotificationsEnabled())
                    "notify" -> { StayService.notify(context, call.argument<String>("title") ?: "LocalPhone", call.argument<String>("text") ?: ""); result.success(true) }
                    else -> result.notImplemented()
                }
            }
        }
    }
}
