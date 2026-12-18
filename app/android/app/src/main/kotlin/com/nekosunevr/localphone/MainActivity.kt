package com.nekosunevr.localphone

import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel

class MainActivity : FlutterActivity() {
    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "localphone/call").setMethodCallHandler { call, result ->
            when (call.method) {
                "update" -> CallService.update(this, call.argument<Boolean>("camera") == true, call.argument<Boolean>("screen") == true) { result.success(it) }
                "stop" -> { CallService.stop(this); result.success(true) }
                else -> result.notImplemented()
            }
        }
    }
}
