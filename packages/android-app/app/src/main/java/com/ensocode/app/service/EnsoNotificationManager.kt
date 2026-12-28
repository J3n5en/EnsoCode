package com.ensocode.app.service

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.RemoteInput
import androidx.core.content.ContextCompat
import com.ensocode.app.R
import com.ensocode.app.bridge.LocalNotifyPayload
import com.ensocode.app.net.EnsoNotificationActionIdentifiers
import com.ensocode.app.net.NativeNotificationActionKind
import com.ensocode.app.net.PushNotificationKind
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

/**
 * Manages local notification channels (`enso_keepalive` and `enso_alerts`),
 * inline quick-action buttons (`允许` / `拒绝` for approvals), inline `RemoteInput` quick replies
 * (`ask` and `turn-end`), per-session cancellation, and timeout fallback notifications.
 */
object EnsoNotificationManager {
    const val CHANNEL_KEEPALIVE = "enso_keepalive"
    const val CHANNEL_ALERTS = "enso_alerts"

    const val KEY_REPLY_TEXT = "enso_reply_text"

    const val EXTRA_NOTIFICATION_ID = "enso_notification_id"
    const val EXTRA_ACTION_ID_KIND = "enso_action_identifier"
    const val EXTRA_SESSION_ID = "enso_session_id"
    const val EXTRA_KIND = "enso_kind"
    const val EXTRA_ACTION_ID = "enso_action_id"
    const val EXTRA_ACTION_SUMMARY = "enso_action_summary"

    private const val ALERT_ID_BASE = 20_000
    private val nextNotificationId = AtomicInteger(ALERT_ID_BASE)
    private val sessionNotificationIds = ConcurrentHashMap<String, MutableSet<Int>>()
    private val logicalIdToNotificationId = ConcurrentHashMap<String, Int>()

    fun ensureChannels(context: Context) {
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return

        val keepAliveChannel = NotificationChannel(
            CHANNEL_KEEPALIVE,
            "后台保活",
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = "保持与桌面端 EnsoCode 的后台实时连接"
            setShowBadge(false)
            enableVibration(false)
            setSound(null, null)
        }

        val alertsChannel = NotificationChannel(
            CHANNEL_ALERTS,
            "任务提醒与审批",
            NotificationManager.IMPORTANCE_HIGH,
        ).apply {
            description = "工具审批、提问与回合结束提醒，支持通知栏直接审批与回复"
            setShowBadge(true)
            enableVibration(true)
        }

        manager.createNotificationChannel(keepAliveChannel)
        manager.createNotificationChannel(alertsChannel)
    }

    fun canPostNotifications(context: Context): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.POST_NOTIFICATIONS,
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) return false
        }
        return NotificationManagerCompat.from(context).areNotificationsEnabled()
    }

    fun buildKeepAliveNotification(
        context: Context,
        title: String,
        detail: String,
        stopPendingIntent: PendingIntent,
    ): Notification {
        ensureChannels(context)
        val openIntent = buildOpenAppIntent(context, sessionId = null)
        val openPi = PendingIntent.getActivity(
            context,
            1001,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        return NotificationCompat.Builder(context, CHANNEL_KEEPALIVE)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title.ifBlank { "EnsoCode 后台连接中" })
            .setContentText(detail.ifBlank { "保持实时连接" })
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setContentIntent(openPi)
            .addAction(0, "停止保活", stopPendingIntent)
            .build()
    }

    fun postAlertNotification(context: Context, payload: LocalNotifyPayload) {
        ensureChannels(context)
        if (!canPostNotifications(context)) return

        val notificationId = allocateNotificationId(payload.id, payload.sessionId)
        val normalizedKind = PushNotificationKind.fromRaw(payload.kind)
        val openIntent = buildOpenAppIntent(context, payload.sessionId)
        val contentPi = PendingIntent.getActivity(
            context,
            notificationId * 10,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val builder = NotificationCompat.Builder(context, CHANNEL_ALERTS)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(payload.title.ifBlank { "EnsoCode" })
            .setContentText(payload.body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(payload.body))
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setDefaults(NotificationCompat.DEFAULT_ALL)
            .setGroup("enso.session.${payload.sessionId}")
            .setContentIntent(contentPi)

        when (normalizedKind) {
            PushNotificationKind.APPROVAL -> {
                if (!payload.actionId.isNullOrBlank()) {
                    val allowPi = buildActionBroadcastIntent(
                        context = context,
                        requestCode = notificationId * 10 + 1,
                        notificationId = notificationId,
                        actionIdentifier = EnsoNotificationActionIdentifiers.ALLOW,
                        payload = payload,
                        mutable = false,
                    )
                    val denyPi = buildActionBroadcastIntent(
                        context = context,
                        requestCode = notificationId * 10 + 2,
                        notificationId = notificationId,
                        actionIdentifier = EnsoNotificationActionIdentifiers.DENY,
                        payload = payload,
                        mutable = false,
                    )
                    builder.addAction(0, "允许", allowPi)
                    builder.addAction(0, "拒绝", denyPi)
                }
            }

            PushNotificationKind.ASK -> {
                if (!payload.actionId.isNullOrBlank()) {
                    val remoteInput = RemoteInput.Builder(KEY_REPLY_TEXT)
                        .setLabel("输入回答…")
                        .build()
                    val replyPi = buildActionBroadcastIntent(
                        context = context,
                        requestCode = notificationId * 10 + 3,
                        notificationId = notificationId,
                        actionIdentifier = EnsoNotificationActionIdentifiers.REPLY,
                        payload = payload,
                        mutable = true,
                    )
                    val replyAction = NotificationCompat.Action.Builder(0, "回复", replyPi)
                        .addRemoteInput(remoteInput)
                        .setAllowGeneratedReplies(false)
                        .build()
                    builder.addAction(replyAction)
                }
            }

            PushNotificationKind.TURN_END -> {
                val remoteInput = RemoteInput.Builder(KEY_REPLY_TEXT)
                    .setLabel("继续追问…")
                    .build()
                val replyPi = buildActionBroadcastIntent(
                    context = context,
                    requestCode = notificationId * 10 + 4,
                    notificationId = notificationId,
                    actionIdentifier = EnsoNotificationActionIdentifiers.REPLY,
                    payload = payload,
                    mutable = true,
                )
                val replyAction = NotificationCompat.Action.Builder(0, "回复", replyPi)
                    .addRemoteInput(remoteInput)
                    .setAllowGeneratedReplies(false)
                    .build()
                builder.addAction(replyAction)
            }

            null -> {
                // `info` or future kinds: no inline actions, tap opens session.
            }
        }

        runCatching {
            NotificationManagerCompat.from(context).notify(notificationId, builder.build())
        }
    }

    /**
     * Posts a fallback notification when background quick-action delivery times out or fails,
     * preserving the user's typed reply text verbatim (matching `EnsoPushManager.swift`).
     */
    fun postFallbackNotification(
        context: Context,
        sessionId: String,
        actionKind: NativeNotificationActionKind?,
        summary: String?,
        replyText: String? = null,
    ) {
        ensureChannels(context)
        if (!canPostNotifications(context)) return

        val actionLabel = when (actionKind) {
            NativeNotificationActionKind.ALLOW -> "后台未能发送「允许」"
            NativeNotificationActionKind.DENY -> "后台未能发送「拒绝」"
            NativeNotificationActionKind.REPLY -> "后台未能发送回复"
            null -> "无法在后台直接处理该通知"
        }
        val baseBody = if (!summary.isNullOrBlank()) {
            "$actionLabel（$summary），轻点打开会话继续。"
        } else {
            "$actionLabel，轻点打开会话继续。"
        }
        val body = if (!replyText.isNullOrBlank()) {
            "$baseBody\n你的回复：$replyText"
        } else {
            baseBody
        }

        val notificationId = allocateNotificationId(logicalId = null, sessionId = sessionId)
        val openIntent = buildOpenAppIntent(context, sessionId)
        val contentPi = PendingIntent.getActivity(
            context,
            notificationId * 10,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val notification = NotificationCompat.Builder(context, CHANNEL_ALERTS)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle("EnsoCode · 请打开 App 完成操作")
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setDefaults(NotificationCompat.DEFAULT_ALL)
            .setGroup("enso.session.$sessionId")
            .setContentIntent(contentPi)
            .build()

        runCatching {
            NotificationManagerCompat.from(context).notify(notificationId, notification)
        }
    }

    fun cancelNotification(context: Context, notificationId: Int) {
        if (notificationId <= 0) return
        runCatching {
            NotificationManagerCompat.from(context).cancel(notificationId)
        }
        for (set in sessionNotificationIds.values) {
            set.remove(notificationId)
        }
    }

    fun clearAlerts(context: Context, sessionId: String?) {
        val manager = NotificationManagerCompat.from(context)
        if (sessionId.isNullOrBlank()) {
            val allIds = sessionNotificationIds.values.flatten().toSet()
            sessionNotificationIds.clear()
            logicalIdToNotificationId.clear()
            for (id in allIds) {
                runCatching { manager.cancel(id) }
            }
            return
        }
        val ids = sessionNotificationIds.remove(sessionId) ?: return
        for (id in ids) {
            runCatching { manager.cancel(id) }
        }
        logicalIdToNotificationId.entries.removeIf { it.value in ids }
    }

    fun buildOpenAppIntent(context: Context, sessionId: String?): Intent {
        val uri = if (!sessionId.isNullOrBlank()) {
            Uri.parse("enso://open?session=${Uri.encode(sessionId)}")
        } else {
            Uri.parse("enso://open")
        }
        return Intent(Intent.ACTION_VIEW, uri).apply {
            setPackage(context.packageName)
            addFlags(
                Intent.FLAG_ACTIVITY_NEW_TASK or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP or
                    Intent.FLAG_ACTIVITY_CLEAR_TOP
            )
            if (!sessionId.isNullOrBlank()) {
                putExtra(EXTRA_SESSION_ID, sessionId)
            }
        }
    }

    private fun buildActionBroadcastIntent(
        context: Context,
        requestCode: Int,
        notificationId: Int,
        actionIdentifier: String,
        payload: LocalNotifyPayload,
        mutable: Boolean,
    ): PendingIntent {
        val intent = Intent(context, NotificationActionReceiver::class.java).apply {
            action = actionIdentifier
            putExtra(EXTRA_NOTIFICATION_ID, notificationId)
            putExtra(EXTRA_ACTION_ID_KIND, actionIdentifier)
            putExtra(EXTRA_SESSION_ID, payload.sessionId)
            putExtra(EXTRA_KIND, payload.kind)
            payload.actionId?.let { putExtra(EXTRA_ACTION_ID, it) }
            payload.actionSummary?.let { putExtra(EXTRA_ACTION_SUMMARY, it) }
        }
        val mutabilityFlag = if (mutable) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0
        } else {
            PendingIntent.FLAG_IMMUTABLE
        }
        return PendingIntent.getBroadcast(
            context,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or mutabilityFlag,
        )
    }

    private fun allocateNotificationId(logicalId: String?, sessionId: String): Int {
        val key = logicalId?.trim()?.ifEmpty { null }
        val id = if (key != null) {
            logicalIdToNotificationId.computeIfAbsent(key) { nextNotificationId.incrementAndGet() }
        } else {
            nextNotificationId.incrementAndGet()
        }
        sessionNotificationIds.computeIfAbsent(sessionId) { ConcurrentHashMap.newKeySet() }.add(id)
        return id
    }
}
