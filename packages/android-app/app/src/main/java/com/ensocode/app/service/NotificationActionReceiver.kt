package com.ensocode.app.service

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.app.RemoteInput
import com.ensocode.app.net.NativeNotificationActionKind
import com.ensocode.app.net.NativeNotificationActionPayload
import com.ensocode.app.net.PushNotificationKind
import com.ensocode.app.net.SystemActionAckResult
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * Handles inline notification quick actions (`允许`, `拒绝`, and `RemoteInput` quick replies)
 * directly from the Android notification shade without GMS/FCM.
 *
 * Uses [goAsync] to hold the broadcast window up to [QUICK_ACTION_TIMEOUT_MS] (18s, matching
 * `EnsoPushManager.swift`), wakes the WebView/Service transport, and posts a fallback notification
 * preserving typed reply text if delivery times out or fails.
 */
class NotificationActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val actionIdentifier = intent.getStringExtra(EnsoNotificationManager.EXTRA_ACTION_ID_KIND)
            ?: intent.action
        val actionKind = NativeNotificationActionKind.fromActionIdentifier(actionIdentifier) ?: return

        val notificationId = intent.getIntExtra(EnsoNotificationManager.EXTRA_NOTIFICATION_ID, -1)
        val sessionId = intent.getStringExtra(EnsoNotificationManager.EXTRA_SESSION_ID)?.trim()
        val kindRaw = intent.getStringExtra(EnsoNotificationManager.EXTRA_KIND)
        val actionId = intent.getStringExtra(EnsoNotificationManager.EXTRA_ACTION_ID)
        val actionSummary = intent.getStringExtra(EnsoNotificationManager.EXTRA_ACTION_SUMMARY)
        val replyText = RemoteInput.getResultsFromIntent(intent)
            ?.getCharSequence(EnsoNotificationManager.KEY_REPLY_TEXT)
            ?.toString()

        if (notificationId > 0) {
            EnsoNotificationManager.cancelNotification(context, notificationId)
        }
        if (sessionId.isNullOrEmpty()) return

        val resolvedKind = PushNotificationKind.fromRaw(kindRaw)
        if (resolvedKind == null) {
            EnsoNotificationManager.postFallbackNotification(
                context = context,
                sessionId = sessionId,
                actionKind = null,
                summary = actionSummary,
                replyText = replyText,
            )
            return
        }

        val payload = NativeNotificationActionPayload(
            action = actionKind,
            sessionId = sessionId,
            kind = resolvedKind,
            actionId = actionId,
            text = replyText,
            actionSummary = actionSummary,
        )
        if (!payload.isExecutable) {
            EnsoNotificationManager.postFallbackNotification(
                context = context,
                sessionId = sessionId,
                actionKind = actionKind,
                summary = actionSummary,
                replyText = replyText,
            )
            return
        }

        val appContext = context.applicationContext
        val pendingResult = goAsync()
        receiverExecutor.execute {
            try {
                val backend = AndroidTransportBackend.getInstance(appContext)
                backend.wakeForBackgroundAction()

                val latch = CountDownLatch(1)
                val ackRef = AtomicReference<SystemActionAckResult?>(null)

                backend.enqueueNotificationAction(payload, timeoutMs = QUICK_ACTION_TIMEOUT_MS) { result ->
                    ackRef.compareAndSet(null, result)
                    latch.countDown()
                }

                val completed = latch.await(QUICK_ACTION_TIMEOUT_MS + 500L, TimeUnit.MILLISECONDS)
                val result = if (completed) {
                    ackRef.get() ?: SystemActionAckResult(ok = false, error = "timeout")
                } else {
                    backend.ackSystemAction(payload.id, ok = false, error = "timeout")
                    SystemActionAckResult(ok = false, error = "timeout")
                }

                if (!result.ok) {
                    EnsoNotificationManager.postFallbackNotification(
                        context = appContext,
                        sessionId = sessionId,
                        actionKind = actionKind,
                        summary = actionSummary,
                        replyText = replyText,
                    )
                }
            } catch (_: Throwable) {
                EnsoNotificationManager.postFallbackNotification(
                    context = appContext,
                    sessionId = sessionId,
                    actionKind = actionKind,
                    summary = actionSummary,
                    replyText = replyText,
                )
            } finally {
                pendingResult.finish()
            }
        }
    }

    companion object {
        const val QUICK_ACTION_TIMEOUT_MS = 18_000L

        private val receiverExecutor = Executors.newCachedThreadPool { r ->
            Thread(r, "enso-notif-action").apply { isDaemon = true }
        }
    }
}
