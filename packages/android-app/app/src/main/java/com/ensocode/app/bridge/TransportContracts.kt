package com.ensocode.app.bridge

import android.content.Context
import java.util.concurrent.CopyOnWriteArrayList

data class QuicOpenParams(
    val id: String,
    val host: String,
    val port: Int,
    val alpn: String,
    val pairId: String,
    val role: String,
    val token: String,
    val relayEpoch: String? = null,
    val sinceRelaySeq: Long? = null,
)

data class WsOpenParams(
    val id: String,
    val url: String,
    val staggerMs: Long? = null,
    val deadlineMs: Long? = null,
)

data class LocalNotifyPayload(
    val id: String? = null,
    val sessionId: String,
    val kind: String,
    val title: String,
    val body: String,
    val actionId: String? = null,
    val actionSummary: String? = null,
)

data class KeepAliveStatus(
    val enabled: Boolean,
    val running: Boolean,
    val ignoringBatteryOptimizations: Boolean,
)

interface NativeTransportCallbacks {
    fun onQuicOpen(id: String)
    fun onQuicControl(id: String, text: String)
    fun onQuicBinaryBatch(id: String, framesBase64: List<String>)
    fun onQuicClose(id: String, code: Int, reason: String)
    fun onQuicDiag(id: String, detail: String)
    fun onWsOpen(id: String)
    fun onWsText(id: String, text: String)
    fun onWsBinaryBatch(id: String, framesBase64: List<String>)
    fun onWsClose(id: String, code: Int, reason: String)
    fun onWsDiag(id: String, detail: String)
    fun onSystemActionJson(json: String)
    fun onOpenSession(sessionId: String)
    fun onOpenSecretary(secretaryId: String)
    fun onWakeWebShell()
}

interface NativeTransportBackend {
    val supportsQuic: Boolean
    val supportsHedgedWs: Boolean
    val supportsKeepAlive: Boolean
    val supportsLocalNotify: Boolean
    fun attach(callbacks: NativeTransportCallbacks)
    fun detach()
    fun markWebReady()
    fun markWebUnloaded()
    fun openQuic(params: QuicOpenParams)
    fun sendQuicText(id: String, text: String)
    fun sendQuicBinary(id: String, lane: String, data: ByteArray)
    fun closeQuic(id: String, code: Int, reason: String)
    fun openWs(params: WsOpenParams)
    fun sendWsText(id: String, text: String)
    fun sendWsBinary(id: String, data: ByteArray)
    fun closeWs(id: String, code: Int, reason: String)
    fun closeAllWs(code: Int, reason: String)
    fun setKeepAlive(enabled: Boolean)
    fun getKeepAliveStatus(): KeepAliveStatus
    fun requestIgnoreBatteryOptimizations()
    fun updateKeepAliveSummary(title: String, detail: String, activeWork: Boolean)
    fun postLocalNotification(payload: LocalNotifyPayload)
    fun clearLocalNotifications(sessionId: String?)
    fun enqueueShareHandoff(itemJson: String, onDone: (Boolean) -> Unit)
    fun ackSystemAction(id: String, ok: Boolean, error: String?)
}

/**
 * Resolves the active [NativeTransportBackend].
 * Automatically discovers `com.ensocode.app.service.AndroidTransportBackend` when present,
 * falling back to [NoOpTransportBackend] for standalone shell builds/tests.
 */
object EnsoTransportRegistry {
    private const val IMPL_CLASS = "com.ensocode.app.service.AndroidTransportBackend"

    @Volatile
    private var instance: NativeTransportBackend? = null

    fun register(backend: NativeTransportBackend) {
        instance = backend
    }

    fun resolve(context: Context): NativeTransportBackend {
        instance?.let { return it }
        synchronized(this) {
            instance?.let { return it }
            val appCtx = context.applicationContext
            val discovered = discoverBackend(appCtx) ?: NoOpTransportBackend()
            instance = discovered
            return discovered
        }
    }

    private fun discoverBackend(appContext: Context): NativeTransportBackend? {
        val clazz = try {
            Class.forName(IMPL_CLASS)
        } catch (_: Throwable) {
            return null
        }

        // 1. Companion / static getInstance(Context)
        try {
            val method = clazz.getMethod("getInstance", Context::class.java)
            val result = method.invoke(null, appContext)
            if (result is NativeTransportBackend) return result
        } catch (_: Throwable) {
        }

        // 2. Kotlin Companion.getInstance(Context)
        try {
            val companionField = clazz.getField("Companion")
            val companion = companionField.get(null)
            val method = companion.javaClass.getMethod("getInstance", Context::class.java)
            val result = method.invoke(companion, appContext)
            if (result is NativeTransportBackend) return result
        } catch (_: Throwable) {
        }

        // 3. Constructor(Context)
        try {
            val ctor = clazz.getConstructor(Context::class.java)
            val result = ctor.newInstance(appContext)
            if (result is NativeTransportBackend) return result
        } catch (_: Throwable) {
        }

        // 4. Kotlin object INSTANCE or no-arg constructor
        try {
            val field = clazz.getField("INSTANCE")
            val result = field.get(null)
            if (result is NativeTransportBackend) return result
        } catch (_: Throwable) {
        }

        try {
            val result = clazz.getDeclaredConstructor().newInstance()
            if (result is NativeTransportBackend) return result
        } catch (_: Throwable) {
        }

        return null
    }
}

/**
 * Standalone fallback backend when `android-net` is not merged yet.
 * Still supports local share-handoff queuing and delivery to the WebView.
 */
class NoOpTransportBackend : NativeTransportBackend {
    override val supportsQuic: Boolean = false
    override val supportsHedgedWs: Boolean = false
    override val supportsKeepAlive: Boolean = false
    override val supportsLocalNotify: Boolean = false

    @Volatile
    private var callbacks: NativeTransportCallbacks? = null

    @Volatile
    private var webReady: Boolean = false

    private data class PendingShare(
        val id: String,
        val json: String,
        val onDone: (Boolean) -> Unit,
    )

    private val pendingShares = CopyOnWriteArrayList<PendingShare>()
    private val inFlightAcks = java.util.concurrent.ConcurrentHashMap<String, (Boolean) -> Unit>()

    override fun attach(callbacks: NativeTransportCallbacks) {
        this.callbacks = callbacks
        flushIfReady()
    }

    override fun detach() {
        this.callbacks = null
    }

    override fun markWebReady() {
        webReady = true
        flushIfReady()
    }

    override fun markWebUnloaded() {
        webReady = false
    }

    override fun openQuic(params: QuicOpenParams) {
        callbacks?.onQuicClose(params.id, 1006, "quic-unavailable")
    }

    override fun sendQuicText(id: String, text: String) = Unit
    override fun sendQuicBinary(id: String, lane: String, data: ByteArray) = Unit
    override fun closeQuic(id: String, code: Int, reason: String) = Unit

    override fun openWs(params: WsOpenParams) {
        callbacks?.onWsClose(params.id, 1006, "hedged-ws-unavailable")
    }

    override fun sendWsText(id: String, text: String) = Unit
    override fun sendWsBinary(id: String, data: ByteArray) = Unit
    override fun closeWs(id: String, code: Int, reason: String) = Unit
    override fun closeAllWs(code: Int, reason: String) = Unit

    override fun setKeepAlive(enabled: Boolean) = Unit
    override fun getKeepAliveStatus(): KeepAliveStatus =
        KeepAliveStatus(enabled = false, running = false, ignoringBatteryOptimizations = false)

    override fun requestIgnoreBatteryOptimizations() = Unit
    override fun updateKeepAliveSummary(title: String, detail: String, activeWork: Boolean) = Unit
    override fun postLocalNotification(payload: LocalNotifyPayload) = Unit
    override fun clearLocalNotifications(sessionId: String?) = Unit

    override fun enqueueShareHandoff(itemJson: String, onDone: (Boolean) -> Unit) {
        val actionId = extractJsonStringField(itemJson, "id") ?: java.util.UUID.randomUUID().toString()
        val entry = PendingShare(actionId, itemJson, onDone)
        val cb = callbacks
        if (webReady && cb != null) {
            inFlightAcks[entry.id] = entry.onDone
            cb.onSystemActionJson(entry.json)
        } else {
            pendingShares.add(entry)
        }
    }

    override fun ackSystemAction(id: String, ok: Boolean, error: String?) {
        pendingShares.removeAll { it.id == id }
        inFlightAcks.remove(id)?.invoke(ok)
    }

    private fun flushIfReady() {
        val cb = callbacks ?: return
        if (!webReady || pendingShares.isEmpty()) return
        val snapshot = ArrayList(pendingShares)
        pendingShares.clear()
        for (entry in snapshot) {
            inFlightAcks[entry.id] = entry.onDone
            cb.onSystemActionJson(entry.json)
        }
    }

    private fun extractJsonStringField(json: String, field: String): String? {
        val regex = Regex("\"$field\"\\s*:\\s*\"([^\"]+)\"")
        return regex.find(json)?.groupValues?.getOrNull(1)
    }
}
