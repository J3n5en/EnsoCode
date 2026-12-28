package com.ensocode.app.service

import android.content.Context
import android.content.SharedPreferences
import com.ensocode.app.bridge.KeepAliveStatus
import com.ensocode.app.bridge.LocalNotifyPayload
import com.ensocode.app.bridge.NativeTransportBackend
import com.ensocode.app.bridge.NativeTransportCallbacks
import com.ensocode.app.bridge.QuicOpenParams
import com.ensocode.app.bridge.WsOpenParams
import com.ensocode.app.net.Base64Codec
import com.ensocode.app.net.BinaryFrameBatcher
import com.ensocode.app.net.EnsoQuicConfig
import com.ensocode.app.net.EnsoQuicHello
import com.ensocode.app.net.EnsoQuicLane
import com.ensocode.app.net.HedgedDialConfig
import com.ensocode.app.net.HedgedRelayWebSocket
import com.ensocode.app.net.HedgedRelayWebSocketListener
import com.ensocode.app.net.NativeNotificationActionPayload
import com.ensocode.app.net.PendingShareHandoff
import com.ensocode.app.net.QuicFrameCodec
import com.ensocode.app.net.QuicRelayConnection
import com.ensocode.app.net.QuicRelayConnectionListener
import com.ensocode.app.net.SystemActionAckResult
import com.ensocode.app.net.SystemActionQueue
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicReference

/**
 * Concrete Android implementation of [NativeTransportBackend] shared across `MainActivity`,
 * [KeepAliveForegroundService], and [NotificationActionReceiver].
 *
 * Discovered automatically by `EnsoTransportRegistry.resolve(context)` via [getInstance].
 */
class AndroidTransportBackend(context: Context) : NativeTransportBackend {
    internal data class SummaryState(
        val title: String = "EnsoCode 后台连接中",
        val detail: String = "保持实时连接",
        val activeWork: Boolean = false,
    )

    private val appContext: Context = context.applicationContext
    private val prefs: SharedPreferences =
        appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    private val callbacksRef = AtomicReference<NativeTransportCallbacks?>(null)
    private val summaryRef = AtomicReference(SummaryState())

    private val quicConnections = ConcurrentHashMap<String, QuicRelayConnection>()
    private val wsConnections = ConcurrentHashMap<String, HedgedRelayWebSocket>()

    private val quicBatcher = BinaryFrameBatcher(
        onBatch = { id, frames ->
            callbacksRef.get()?.onQuicBinaryBatch(id, frames)
        },
    )

    internal val systemActionQueue = SystemActionQueue()

    override val supportsQuic: Boolean = true
    override val supportsHedgedWs: Boolean = true
    override val supportsKeepAlive: Boolean = true
    override val supportsLocalNotify: Boolean = true

    init {
        EnsoNotificationManager.ensureChannels(appContext)
        if (isKeepAliveEnabled()) {
            val s = summaryRef.get()
            KeepAliveForegroundService.startOrUpdate(appContext, s.title, s.detail, s.activeWork)
        }
    }

    override fun attach(callbacks: NativeTransportCallbacks) {
        callbacksRef.set(callbacks)
        systemActionQueue.setDeliveryHandler { action ->
            val json = action.toWireJsonString()
            callbacksRef.get()?.onSystemActionJson(json)
        }
    }

    override fun detach() {
        callbacksRef.set(null)
        systemActionQueue.setDeliveryHandler(null)
    }

    override fun markWebReady() {
        systemActionQueue.markWebReady()
    }

    override fun markWebUnloaded() {
        systemActionQueue.markWebUnloaded()
    }

    override fun openQuic(params: QuicOpenParams) {
        val hello = EnsoQuicHello(
            pairId = params.pairId,
            role = params.role,
            token = params.token,
            relayEpoch = params.relayEpoch,
            sinceRelaySeq = params.sinceRelaySeq,
        )
        val config = EnsoQuicConfig(
            id = params.id,
            host = params.host,
            port = params.port,
            alpn = params.alpn.ifBlank { QuicFrameCodec.ALPN },
            hello = hello,
            allowInsecureSelfSigned = false,
        )
        val conn = QuicRelayConnection(
            config = config,
            listener = object : QuicRelayConnectionListener {
                override fun onQuicOpen(id: String) {
                    callbacksRef.get()?.onQuicOpen(id)
                }

                override fun onQuicControl(id: String, text: String) {
                    quicBatcher.flush(id)
                    callbacksRef.get()?.onQuicControl(id, text)
                }

                override fun onQuicBinary(id: String, data: ByteArray, lane: EnsoQuicLane) {
                    quicBatcher.enqueue(id, Base64Codec.encode(data))
                }

                override fun onQuicClose(id: String, code: Int, reason: String) {
                    quicBatcher.flush(id)
                    quicBatcher.clear(id)
                    quicConnections.remove(id)
                    callbacksRef.get()?.onQuicClose(id, code, reason)
                }

                override fun onQuicDiag(id: String, detail: String) {
                    callbacksRef.get()?.onQuicDiag(id, detail)
                }
            },
        )
        quicConnections.put(params.id, conn)?.close(1000, "replaced-local")
        conn.start()
    }

    override fun sendQuicText(id: String, text: String) {
        quicConnections[id]?.sendControlText(text)
    }

    override fun sendQuicBinary(id: String, lane: String, data: ByteArray) {
        quicConnections[id]?.sendBinary(data, EnsoQuicLane.fromWire(lane))
    }

    override fun closeQuic(id: String, code: Int, reason: String) {
        quicConnections.remove(id)?.close(code, reason)
        quicBatcher.clear(id)
    }

    override fun openWs(params: WsOpenParams) {
        val dialConfig = HedgedDialConfig(
            staggerMs = params.staggerMs ?: HedgedDialConfig.DEFAULT_STAGGER_MS,
            overallDeadlineMs = params.deadlineMs ?: HedgedDialConfig.DEFAULT_DEADLINE_MS,
        )
        val conn = HedgedRelayWebSocket(
            id = params.id,
            urlString = params.url,
            config = dialConfig,
            listener = object : HedgedRelayWebSocketListener {
                override fun onWsOpen(id: String) {
                    callbacksRef.get()?.onWsOpen(id)
                }

                override fun onWsText(id: String, text: String) {
                    callbacksRef.get()?.onWsText(id, text)
                }

                override fun onWsBinaryBatch(id: String, framesBase64: List<String>) {
                    callbacksRef.get()?.onWsBinaryBatch(id, framesBase64)
                }

                override fun onWsClose(id: String, code: Int, reason: String) {
                    wsConnections.remove(id)
                    callbacksRef.get()?.onWsClose(id, code, reason)
                }

                override fun onWsDiag(id: String, detail: String) {
                    callbacksRef.get()?.onWsDiag(id, detail)
                }
            },
        )
        wsConnections.put(params.id, conn)?.close(1000, "replaced-local")
        conn.start()
    }

    override fun sendWsText(id: String, text: String) {
        wsConnections[id]?.sendText(text)
    }

    override fun sendWsBinary(id: String, data: ByteArray) {
        wsConnections[id]?.sendBinary(data)
    }

    override fun closeWs(id: String, code: Int, reason: String) {
        wsConnections.remove(id)?.close(code, reason)
    }

    override fun closeAllWs(code: Int, reason: String) {
        val snapshot = wsConnections.keys.toList()
        for (id in snapshot) {
            wsConnections.remove(id)?.close(code, reason)
        }
    }

    override fun setKeepAlive(enabled: Boolean) {
        prefs.edit().putBoolean(KEY_KEEPALIVE_ENABLED, enabled).apply()
        if (enabled) {
            val s = summaryRef.get()
            KeepAliveForegroundService.startOrUpdate(appContext, s.title, s.detail, s.activeWork)
        } else {
            KeepAliveForegroundService.stop(appContext)
        }
    }

    override fun getKeepAliveStatus(): KeepAliveStatus = KeepAliveStatus(
        enabled = isKeepAliveEnabled(),
        running = KeepAliveForegroundService.isRunning(),
        ignoringBatteryOptimizations = KeepAliveForegroundService.isIgnoringBatteryOptimizations(appContext),
    )

    override fun requestIgnoreBatteryOptimizations() {
        KeepAliveForegroundService.requestIgnoreBatteryOptimizations(appContext)
    }

    override fun updateKeepAliveSummary(title: String, detail: String, activeWork: Boolean) {
        val next = SummaryState(
            title = title.ifBlank { "EnsoCode 后台连接中" },
            detail = detail.ifBlank { "保持实时连接" },
            activeWork = activeWork,
        )
        summaryRef.set(next)
        if (isKeepAliveEnabled()) {
            KeepAliveForegroundService.updateNotificationIfRunning(
                appContext,
                next.title,
                next.detail,
                next.activeWork,
            )
        }
    }

    override fun postLocalNotification(payload: LocalNotifyPayload) {
        EnsoNotificationManager.postAlertNotification(appContext, payload)
    }

    override fun clearLocalNotifications(sessionId: String?) {
        EnsoNotificationManager.clearAlerts(appContext, sessionId)
    }

    override fun enqueueShareHandoff(itemJson: String, onDone: (Boolean) -> Unit) {
        val handoff = PendingShareHandoff.fromItemJson(itemJson)
        if (handoff == null) {
            onDone(false)
            return
        }
        systemActionQueue.enqueueShareHandoff(handoff) { result ->
            onDone(result.ok)
        }
    }

    override fun ackSystemAction(id: String, ok: Boolean, error: String?) {
        systemActionQueue.acknowledge(id = id, ok = ok, error = error)
    }

    internal fun enqueueNotificationAction(
        payload: NativeNotificationActionPayload,
        timeoutMs: Long,
        onAck: (SystemActionAckResult) -> Unit,
    ) {
        systemActionQueue.enqueueNotificationAction(payload, timeoutMs = timeoutMs, onAck = onAck)
    }

    internal fun wakeForBackgroundAction() {
        if (isKeepAliveEnabled() && !KeepAliveForegroundService.isRunning()) {
            val s = summaryRef.get()
            KeepAliveForegroundService.startOrUpdate(appContext, s.title, s.detail, activeWork = true)
        }
        callbacksRef.get()?.onWakeWebShell()
    }

    internal fun currentSummary(): SummaryState = summaryRef.get()

    internal fun onKeepAliveStoppedFromNotification() {
        prefs.edit().putBoolean(KEY_KEEPALIVE_ENABLED, false).apply()
    }

    private fun isKeepAliveEnabled(): Boolean = prefs.getBoolean(KEY_KEEPALIVE_ENABLED, false)

    companion object {
        private const val PREFS_NAME = "enso_keepalive_prefs"
        private const val KEY_KEEPALIVE_ENABLED = "enabled"

        @Volatile
        private var instance: AndroidTransportBackend? = null

        @JvmStatic
        fun getInstance(context: Context): AndroidTransportBackend {
            return instance ?: synchronized(this) {
                instance ?: AndroidTransportBackend(context.applicationContext).also { instance = it }
            }
        }
    }
}
