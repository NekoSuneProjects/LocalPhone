package com.nekosunevr.localphone

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.util.Log

/**
 * Runs while a call is connected. Android only lets an app use the microphone, camera or screen capture
 * in the background (other app open, screen locked) while it shows a notification like this one.
 */
class CallService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val camera = intent?.getBooleanExtra("camera", false) == true
        val screen = intent?.getBooleanExtra("screen", false) == true
        val ok = try {
            show(camera, screen)
            true
        } catch (e: Exception) { // e.g. Android refuses a microphone service started from the background
            Log.w("LocalPhone", "Call notification not started", e)
            stopSelf()
            false
        }
        waiting?.invoke(ok)
        waiting = null
        return START_NOT_STICKY
    }

    /** The app was swiped away: the call is gone (unless the app stays connected), so is the notification. */
    override fun onTaskRemoved(rootIntent: Intent?) {
        if (!StayService.enabled(this)) stopSelf()
    }

    private fun show(camera: Boolean, screen: Boolean) {
        val manager = getSystemService(NotificationManager::class.java)
        val builder = if (Build.VERSION.SDK_INT >= 26) {
            manager.createNotificationChannel(NotificationChannel(CHANNEL, "Ongoing call", NotificationManager.IMPORTANCE_LOW))
            Notification.Builder(this, CHANNEL)
        } else {
            @Suppress("DEPRECATION") Notification.Builder(this)
        }
        val open = PendingIntent.getActivity(this, 0, packageManager.getLaunchIntentForPackage(packageName), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val notification = builder
            .setSmallIcon(android.R.drawable.stat_sys_phone_call)
            .setContentTitle(if (screen) "Sharing your screen" else "LocalPhone call")
            .setContentText("Tap to go back to the call")
            .setContentIntent(open)
            .setOngoing(true)
            .build()

        if (Build.VERSION.SDK_INT >= 30) {
            var type = 0
            if (has(Manifest.permission.RECORD_AUDIO)) type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            if (camera && has(Manifest.permission.CAMERA)) type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA
            if (screen) type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
            startForeground(ID, notification, type)
        } else {
            startForeground(ID, notification)
        }
    }

    private fun has(permission: String) = checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

    companion object {
        private const val CHANNEL = "ongoing_call"
        private const val ID = 4711
        private var waiting: ((Boolean) -> Unit)? = null

        /** `done` runs once the notification is up: screen capture may only start after that. */
        fun update(context: Context, camera: Boolean, screen: Boolean, done: (Boolean) -> Unit) {
            waiting?.invoke(false)
            waiting = done
            val intent = Intent(context, CallService::class.java).putExtra("camera", camera).putExtra("screen", screen)
            try {
                if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent) else context.startService(intent)
            } catch (e: Exception) {
                Log.w("LocalPhone", "Call service not allowed now", e)
                waiting = null
                done(false)
            }
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, CallService::class.java))
        }
    }
}
