package com.nekosunevr.localphone

import android.annotation.SuppressLint
import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.os.SystemClock
import android.provider.Settings
import android.util.Log
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.embedding.engine.dart.DartExecutor

/**
 * "Stay connected": keeps the app's own connection to the LocalPhone server open while the app is closed,
 * so calls ring and texts arrive without Google's Firebase. Android requires a permanent notification for this.
 */
class StayService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (!enabled(this)) {
            stopSelf()
            return START_NOT_STICKY
        }
        try {
            show()
        } catch (e: Exception) {
            Log.w(TAG, "Could not stay connected", e)
            stopSelf()
            return START_NOT_STICKY
        }
        startApp()
        // A sleeping phone freezes the app's timers. Wake up now and then, so a lost connection is noticed and repaired.
        wake(this, 20_000)
        getSystemService(AlarmManager::class.java)
            .setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + 10 * 60_000, alarm(this))
        return START_STICKY
    }

    private fun show() {
        val builder = if (Build.VERSION.SDK_INT >= 26) {
            channel(this, CHANNEL, "Stay connected", NotificationManager.IMPORTANCE_MIN)
            Notification.Builder(this, CHANNEL)
        } else {
            @Suppress("DEPRECATION") Notification.Builder(this)
        }
        val notification = builder
            .setSmallIcon(android.R.drawable.stat_sys_phone_call)
            .setContentTitle("LocalPhone is ready for calls")
            .setContentText("You can turn this off in Settings")
            .setContentIntent(openApp(this))
            .setOngoing(true)
            .build()
        if (Build.VERSION.SDK_INT >= 34) startForeground(ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        else startForeground(ID, notification)
    }

    /** After a restart of the phone there is no window yet: run the app without one. */
    private fun startApp() {
        if (engine != null) return
        val e = FlutterEngine(applicationContext)
        MainActivity.connect(e, applicationContext)
        engine = e
        e.dartExecutor.executeDartEntrypoint(DartExecutor.DartEntrypoint.createDefault())
    }

    companion object {
        private const val TAG = "LocalPhone"
        private const val CHANNEL = "stay_connected"
        private const val NEWS = "news"
        private const val ID = 4712
        private var newsId = 5000

        /** The running app. It is kept when the window closes, as long as "stay connected" is on. */
        @SuppressLint("StaticFieldLeak")
        var engine: FlutterEngine? = null

        private fun prefs(context: Context) = context.getSharedPreferences("stay", Context.MODE_PRIVATE)
        fun enabled(context: Context) = prefs(context).getBoolean("on", false)

        fun set(context: Context, on: Boolean) {
            prefs(context).edit().putBoolean("on", on).apply()
            if (on) start(context) else {
                context.getSystemService(AlarmManager::class.java).cancel(alarm(context))
                context.stopService(Intent(context, StayService::class.java))
            }
        }

        fun start(context: Context) {
            if (!enabled(context)) return
            val intent = Intent(context, StayService::class.java)
            try {
                if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent) else context.startService(intent)
            } catch (e: Exception) {
                Log.w(TAG, "Android did not allow starting now", e)
            }
        }

        private fun alarm(context: Context): PendingIntent {
            val intent = Intent(context, StayService::class.java)
            val flags = PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
            return if (Build.VERSION.SDK_INT >= 26) PendingIntent.getForegroundService(context, 1, intent, flags)
            else PendingIntent.getService(context, 1, intent, flags)
        }

        private fun openApp(context: Context): PendingIntent = PendingIntent.getActivity(
            context, 0, context.packageManager.getLaunchIntentForPackage(context.packageName), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)

        private fun channel(context: Context, id: String, name: String, importance: Int) {
            if (Build.VERSION.SDK_INT >= 26) context.getSystemService(NotificationManager::class.java).createNotificationChannel(NotificationChannel(id, name, importance))
        }

        /** Keep the processor on for a moment (e.g. while a call comes in). It ends by itself. */
        fun wake(context: Context, ms: Long) {
            context.getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "localphone:wake").acquire(ms)
        }

        /** A normal notification for a new text, voicemail or missed call. */
        fun notify(context: Context, title: String, text: String) {
            channel(context, NEWS, "Texts, voicemail and missed calls", NotificationManager.IMPORTANCE_HIGH)
            val builder = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(context, NEWS) else @Suppress("DEPRECATION") Notification.Builder(context)
            context.getSystemService(NotificationManager::class.java).notify(newsId++, builder
                .setSmallIcon(android.R.drawable.stat_notify_chat)
                .setContentTitle(title)
                .setContentText(text)
                .setStyle(Notification.BigTextStyle().bigText(text))
                .setContentIntent(openApp(context))
                .setAutoCancel(true)
                .build())
        }

        fun batteryFree(context: Context) = context.getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(context.packageName)

        /** Ask Android not to cut the connection while the phone sleeps. */
        @SuppressLint("BatteryLife")
        fun askBattery(context: Context) {
            if (batteryFree(context)) return
            try {
                context.startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:${context.packageName}")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            } catch (e: Exception) {
                Log.w(TAG, "No battery setting on this phone", e)
            }
        }
    }
}

/** Connect again after the phone restarted or the app was updated. */
class StayReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == Intent.ACTION_BOOT_COMPLETED || intent.action == Intent.ACTION_MY_PACKAGE_REPLACED) StayService.start(context)
    }
}
