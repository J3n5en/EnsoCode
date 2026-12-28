package com.ensocode.app.service

import android.annotation.SuppressLint
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.provider.Settings
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Foreground service keeping [AndroidTransportBackend] WS/QUIC connections alive while the
 * Activity is backgrounded (without WebView timer throttling).
 *
 * - Runs as `START_STICKY` with low-noise persistent notification channel `enso_keepalive`;
 * - Holds a conditional `PARTIAL_WAKE_LOCK` ONLY while active tasks are running (`activeWork == true`)
 *   and releases it immediately on idle to minimize battery drain;
 * - Provides battery optimization exemption check and Android Settings intent helper.
 */
class KeepAliveForegroundService : Service() {
    private val wakeLockLock = Any()
    private var wakeLock: PowerManager.WakeLock? = null

    override fun onCreate() {
        super.onCreate()
        EnsoNotificationManager.ensureChannels(this)
        runningFlag.set(true)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action
        if (action == ACTION_STOP) {
            releaseWakeLock()
            runningFlag.set(false)
            AndroidTransportBackend.getInstance(applicationContext).onKeepAliveStoppedFromNotification()
            stopForegroundCompat()
            stopSelf()
            return START_NOT_STICKY
        }

        val backend = AndroidTransportBackend.getInstance(applicationContext)
        val summary = backend.currentSummary()
        val title = intent?.getStringExtra(EXTRA_TITLE) ?: summary.title
        val detail = intent?.getStringExtra(EXTRA_DETAIL) ?: summary.detail
        val activeWork = intent?.getBooleanExtra(EXTRA_ACTIVE_WORK, summary.activeWork) ?: summary.activeWork

        val notification = EnsoNotificationManager.buildKeepAliveNotification(
            context = this,
            title = title,
            detail = detail,
            stopPendingIntent = buildStopPendingIntent(this),
        )

        val serviceType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
        } else {
            0
        }

        try {
            ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, serviceType)
            runningFlag.set(true)
        } catch (_: Throwable) {
            // Android 12+ may throw ForegroundServiceStartNotAllowedException if started from background;
            // fall back cleanly without crashing the app.
            runningFlag.set(false)
            stopSelf()
            return START_NOT_STICKY
        }

        if (activeWork) {
            acquireWakeLock()
        } else {
            releaseWakeLock()
        }

        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        releaseWakeLock()
        runningFlag.set(false)
        super.onDestroy()
    }

    private fun stopForegroundCompat() {
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
    }

    @SuppressLint("WakelockTimeout")
    private fun acquireWakeLock() {
        synchronized(wakeLockLock) {
            val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return
            val existing = wakeLock ?: pm.newWakeLock(
                PowerManager.PARTIAL_WAKE_LOCK,
                "$packageName:EnsoKeepAlive",
            ).apply {
                setReferenceCounted(false)
                wakeLock = this
            }
            // Safety timeout (10 min), refreshed whenever activeWork summary updates arrive.
            runCatching { existing.acquire(WAKE_LOCK_TIMEOUT_MS) }
        }
    }

    private fun releaseWakeLock() {
        synchronized(wakeLockLock) {
            val lock = wakeLock
            if (lock != null && lock.isHeld) {
                runCatching { lock.release() }
            }
        }
    }

    companion object {
        const val NOTIFICATION_ID = 10_001
        const val ACTION_START_OR_UPDATE = "com.ensocode.app.action.KEEPALIVE_START_OR_UPDATE"
        const val ACTION_STOP = "com.ensocode.app.action.KEEPALIVE_STOP"
        const val EXTRA_TITLE = "title"
        const val EXTRA_DETAIL = "detail"
        const val EXTRA_ACTIVE_WORK = "activeWork"

        private const val WAKE_LOCK_TIMEOUT_MS = 10 * 60 * 1000L
        private val runningFlag = AtomicBoolean(false)

        fun isRunning(): Boolean = runningFlag.get()

        fun startOrUpdate(context: Context, title: String, detail: String, activeWork: Boolean) {
            val intent = Intent(context, KeepAliveForegroundService::class.java).apply {
                action = ACTION_START_OR_UPDATE
                putExtra(EXTRA_TITLE, title)
                putExtra(EXTRA_DETAIL, detail)
                putExtra(EXTRA_ACTIVE_WORK, activeWork)
            }
            runCatching {
                ContextCompat.startForegroundService(context, intent)
            }
        }

        fun updateNotificationIfRunning(context: Context, title: String, detail: String, activeWork: Boolean) {
            if (!runningFlag.get()) return
            val intent = Intent(context, KeepAliveForegroundService::class.java).apply {
                action = ACTION_START_OR_UPDATE
                putExtra(EXTRA_TITLE, title)
                putExtra(EXTRA_DETAIL, detail)
                putExtra(EXTRA_ACTIVE_WORK, activeWork)
            }
            val delivered = runCatching {
                context.startService(intent)
                true
            }.getOrDefault(false)
            if (!delivered) {
                val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
                val notification = EnsoNotificationManager.buildKeepAliveNotification(
                    context = context,
                    title = title,
                    detail = detail,
                    stopPendingIntent = buildStopPendingIntent(context),
                )
                runCatching { nm.notify(NOTIFICATION_ID, notification) }
            }
        }

        fun stop(context: Context) {
            runningFlag.set(false)
            runCatching {
                context.stopService(Intent(context, KeepAliveForegroundService::class.java))
            }
        }

        fun isIgnoringBatteryOptimizations(context: Context): Boolean {
            val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return false
            return runCatching { pm.isIgnoringBatteryOptimizations(context.packageName) }.getOrDefault(false)
        }

        @SuppressLint("BatteryLife")
        fun requestIgnoreBatteryOptimizations(context: Context) {
            if (isIgnoringBatteryOptimizations(context)) return
            val direct = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                data = Uri.parse("package:${context.packageName}")
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            val started = runCatching {
                context.startActivity(direct)
                true
            }.getOrDefault(false)
            if (!started) {
                val fallback = Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS).apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                runCatching { context.startActivity(fallback) }
            }
        }

        private fun buildStopPendingIntent(context: Context): PendingIntent {
            val stopIntent = Intent(context, KeepAliveForegroundService::class.java).apply {
                action = ACTION_STOP
            }
            return PendingIntent.getService(
                context,
                1002,
                stopIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        }
    }
}
