package com.ensocode.app.net

import org.json.JSONArray
import org.json.JSONObject
import java.net.URI
import java.net.URLDecoder
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

object EnsoNotificationActionIdentifiers {
    const val ALLOW = "enso.action.allow"
    const val DENY = "enso.action.deny"
    const val REPLY = "enso.action.reply"
}

enum class NativeNotificationActionKind(val wireValue: String) {
    ALLOW("allow"),
    DENY("deny"),
    REPLY("reply");

    companion object {
        fun fromActionIdentifier(actionIdentifier: String?): NativeNotificationActionKind? = when (actionIdentifier) {
            EnsoNotificationActionIdentifiers.ALLOW, ALLOW.wireValue -> ALLOW
            EnsoNotificationActionIdentifiers.DENY, DENY.wireValue -> DENY
            EnsoNotificationActionIdentifiers.REPLY, REPLY.wireValue -> REPLY
            else -> null
        }
    }
}

/**
 * Push / local notification kind.
 * Wire JSON MUST use `turn_end` to match `packages/phone/src/systemActions.ts` (`PUSH_KINDS`).
 * Accepts both `turn-end` (local notification API) and `turn_end` (push/wire format) on input.
 */
enum class PushNotificationKind(val wireValue: String) {
    APPROVAL("approval"),
    ASK("ask"),
    TURN_END("turn_end");

    companion object {
        fun fromRaw(raw: String?): PushNotificationKind? = when (raw?.trim()?.lowercase()) {
            "approval" -> APPROVAL
            "ask" -> ASK
            "turn_end", "turn-end" -> TURN_END
            else -> null
        }
    }
}

data class NativeNotificationActionPayload(
    val id: String = UUID.randomUUID().toString().lowercase(),
    val action: NativeNotificationActionKind,
    val sessionId: String,
    val kind: PushNotificationKind,
    val actionId: String? = null,
    val text: String? = null,
    val actionSummary: String? = null,
    val createdAt: Long = System.currentTimeMillis(),
) {
    val cleanSessionId: String = sessionId.trim()
    val cleanActionId: String? = actionId?.trim()?.ifEmpty { null }
    val cleanText: String? = text?.trim()?.ifEmpty { null }
    val cleanActionSummary: String? = actionSummary?.trim()?.ifEmpty { null }

    /**
     * Exact safety guard matching `SystemActionQueue.swift` & `packages/phone/src/systemActions.ts`:
     * approvals and asks MUST carry a non-empty `actionId`; replies MUST carry non-empty `text`.
     */
    val isExecutable: Boolean
        get() {
            if (cleanSessionId.isEmpty()) return false
            return when (action) {
                NativeNotificationActionKind.ALLOW,
                NativeNotificationActionKind.DENY -> kind == PushNotificationKind.APPROVAL && cleanActionId != null
                NativeNotificationActionKind.REPLY -> {
                    if (cleanText == null) return false
                    when (kind) {
                        PushNotificationKind.ASK -> cleanActionId != null
                        PushNotificationKind.TURN_END -> true
                        PushNotificationKind.APPROVAL -> false
                    }
                }
            }
        }
}

enum class EnsoAppIntentKind(val wireValue: String) {
    OPEN_SECRETARY("open-secretary"),
    NEW_CHAT("new-chat"),
    OPEN_APPROVALS("open-approvals"),
    SEND_MESSAGE("send-message");

    companion object {
        fun fromRaw(raw: String?): EnsoAppIntentKind? = entries.firstOrNull { it.wireValue == raw }
    }
}

data class PendingAppIntent(
    val id: String = UUID.randomUUID().toString().lowercase(),
    val kind: EnsoAppIntentKind,
    val secretaryId: String? = null,
    val text: String? = null,
    val autoSend: Boolean = false,
    val createdAt: Long = System.currentTimeMillis(),
) {
    val cleanSecretaryId: String? = secretaryId?.trim()?.ifEmpty { null }
    val cleanText: String? = text?.trim()?.ifEmpty { null }

    companion object {
        fun fromDeepLinkUrl(urlString: String): PendingAppIntent? {
            val uri = runCatching { URI(urlString) }.getOrNull() ?: return null
            if (!uri.scheme.equals("enso", ignoreCase = true)) return null
            if (!uri.host.equals("intent", ignoreCase = true)) return null
            val params = parseQueryParams(uri.rawQuery)
            val kind = EnsoAppIntentKind.fromRaw(params["kind"]) ?: return null
            val secretaryId = params["secretary"]?.trim()?.ifEmpty { null }
            val text = params["text"]?.trim()?.ifEmpty { null }
            if (kind == EnsoAppIntentKind.SEND_MESSAGE && text == null) return null
            // Deep links are untrusted; never honor autoSend from external URIs.
            return PendingAppIntent(
                kind = kind,
                secretaryId = secretaryId,
                text = text,
                autoSend = false,
            )
        }

        private fun parseQueryParams(rawQuery: String?): Map<String, String> {
            if (rawQuery.isNullOrEmpty()) return emptyMap()
            val map = LinkedHashMap<String, String>()
            for (pair in rawQuery.split('&')) {
                if (pair.isEmpty()) continue
                val eq = pair.indexOf('=')
                val key = decodePart(if (eq >= 0) pair.substring(0, eq) else pair)
                val value = if (eq >= 0) decodePart(pair.substring(eq + 1)) else ""
                if (key.isNotEmpty() && !map.containsKey(key)) {
                    map[key] = value
                }
            }
            return map
        }

        private fun decodePart(part: String): String =
            runCatching { URLDecoder.decode(part, "UTF-8") }.getOrDefault(part)
    }
}

data class NativeShareAttachmentRef(
    val fileName: String,
    val mimeType: String,
    val byteSize: Long,
    val isImage: Boolean,
    val url: String,
)

data class PendingShareHandoff(
    val id: String = UUID.randomUUID().toString().lowercase(),
    val shareId: String,
    val text: String? = null,
    val urls: List<String> = emptyList(),
    val attachments: List<NativeShareAttachmentRef> = emptyList(),
    val createdAt: Long = System.currentTimeMillis(),
) {
    val cleanText: String? = text?.trim()?.ifEmpty { null }

    companion object {
        /**
         * Parses either a raw ShareInboxItem JSON (`{ id, text, urls, attachments, createdAt }`)
         * or an already-enveloped share handoff JSON (`{ id, shareId, text, urls, attachments, createdAt }`).
         */
        fun fromItemJson(itemJson: String): PendingShareHandoff? {
            val obj = runCatching { JSONObject(itemJson) }.getOrNull() ?: return null
            val rawShareId = obj.optString("shareId").trim().ifEmpty { obj.optString("id").trim() }
            if (rawShareId.isEmpty() || rawShareId.contains("..") || rawShareId.contains('/')) return null
            val actionId = if (obj.has("shareId") && obj.optString("id").trim().isNotEmpty()) {
                obj.optString("id").trim()
            } else {
                UUID.randomUUID().toString().lowercase()
            }
            val text = if (obj.has("text") && !obj.isNull("text")) {
                obj.optString("text").trim().ifEmpty { null }
            } else {
                null
            }
            val urls = ArrayList<String>()
            val urlsArr = obj.optJSONArray("urls")
            if (urlsArr != null) {
                for (i in 0 until urlsArr.length()) {
                    val u = urlsArr.optString(i).trim()
                    if (u.isNotEmpty()) urls.add(u)
                }
            }
            val attachments = ArrayList<NativeShareAttachmentRef>()
            val attArr = obj.optJSONArray("attachments")
            if (attArr != null) {
                for (i in 0 until attArr.length()) {
                    val attObj = attArr.optJSONObject(i) ?: continue
                    val fileName = attObj.optString("fileName").trim()
                    val mimeType = attObj.optString("mimeType").trim()
                    if (fileName.isEmpty() || mimeType.isEmpty()) continue
                    val rawUrl = attObj.optString("url").trim().ifEmpty {
                        "/__enso-share/$rawShareId/$fileName"
                    }
                    if (!rawUrl.startsWith("/__enso-share/") || rawUrl.contains("..")) continue
                    val byteSize = attObj.optLong("byteSize", 0L).coerceAtLeast(0L)
                    val isImage = attObj.optBoolean("isImage", mimeType.lowercase().startsWith("image/"))
                    attachments.add(
                        NativeShareAttachmentRef(
                            fileName = fileName,
                            mimeType = mimeType,
                            byteSize = byteSize,
                            isImage = isImage,
                            url = rawUrl,
                        )
                    )
                }
            }
            if (text == null && urls.isEmpty() && attachments.isEmpty()) return null
            val createdAt = obj.optLong("createdAt", System.currentTimeMillis())
            return PendingShareHandoff(
                id = actionId,
                shareId = rawShareId,
                text = text,
                urls = urls,
                attachments = attachments,
                createdAt = createdAt,
            )
        }
    }
}

sealed class NativeSystemAction {
    abstract val id: String

    data class NotificationAction(val payload: NativeNotificationActionPayload) : NativeSystemAction() {
        override val id: String get() = payload.id
    }

    data class AppIntent(val payload: PendingAppIntent) : NativeSystemAction() {
        override val id: String get() = payload.id
    }

    data class ShareHandoff(val payload: PendingShareHandoff) : NativeSystemAction() {
        override val id: String get() = payload.id
    }

    fun toWireJsonString(): String {
        val obj = JSONObject()
        when (this) {
            is NotificationAction -> {
                obj.put("id", payload.id)
                obj.put("type", "notification-action")
                obj.put("action", payload.action.wireValue)
                obj.put("sessionId", payload.cleanSessionId)
                obj.put("kind", payload.kind.wireValue)
                obj.put("createdAt", payload.createdAt)
                payload.cleanActionId?.let { obj.put("actionId", it) }
                payload.cleanText?.let { obj.put("text", it) }
                payload.cleanActionSummary?.let { obj.put("actionSummary", it) }
            }
            is AppIntent -> {
                obj.put("id", payload.id)
                obj.put("type", "app-intent")
                obj.put("intent", payload.kind.wireValue)
                obj.put("createdAt", payload.createdAt)
                payload.cleanSecretaryId?.let { obj.put("secretaryId", it) }
                payload.cleanText?.let { obj.put("text", it) }
                if (payload.autoSend) obj.put("autoSend", true)
            }
            is ShareHandoff -> {
                obj.put("id", payload.id)
                obj.put("type", "share-handoff")
                obj.put("shareId", payload.shareId)
                obj.put("urls", JSONArray(payload.urls))
                val attArr = JSONArray()
                for (att in payload.attachments) {
                    attArr.put(
                        JSONObject().apply {
                            put("fileName", att.fileName)
                            put("mimeType", att.mimeType)
                            put("byteSize", att.byteSize)
                            put("isImage", att.isImage)
                            put("url", att.url)
                        }
                    )
                }
                obj.put("attachments", attArr)
                obj.put("createdAt", payload.createdAt)
                payload.cleanText?.let { obj.put("text", it) }
            }
        }
        return obj.toString()
    }
}

data class SystemActionAckResult(
    val ok: Boolean,
    val error: String? = null,
)

/**
 * Thread-safe system action queue and acknowledgment coordinator.
 * Mirrors `packages/ios-app/Sources/EnsoCore/SystemActionQueue.swift` (`PendingSystemActionCoordinator`):
 * - Queues actions until both `webReady` and `deliveryHandler` are installed;
 * - Deduplicates by action id and evicts oldest entries above [maxQueued] with `"evicted"` ack;
 * - Replays unacknowledged shares & app intents on `markWebUnloaded()` -> `markWebReady()`,
 *   while NEVER replaying time-sensitive notification actions (approvals/replies);
 * - Supports optional per-action timeout that removes both queued and unacknowledged copies
 *   so a timed-out action is never executed later.
 */
class SystemActionQueue(
    maxQueued: Int = 32,
    scheduler: ScheduledExecutorService? = null,
) {
    private val lock = Any()
    private val maxQueued: Int = maxQueued.coerceAtLeast(1)
    private val ownsScheduler = scheduler == null
    private val timeoutExecutor: ScheduledExecutorService = scheduler ?: Executors.newSingleThreadScheduledExecutor { r ->
        Thread(r, "enso-action-timeout").apply { isDaemon = true }
    }

    private var webReady = false
    private var deliveryHandler: ((NativeSystemAction) -> Unit)? = null
    private val queue = ArrayDeque<NativeSystemAction>()
    private val unacknowledged = ArrayDeque<NativeSystemAction>()
    private val ackCallbacks = HashMap<String, (SystemActionAckResult) -> Unit>()
    private val timeoutFutures = HashMap<String, ScheduledFuture<*>>()

    fun enqueue(
        action: NativeSystemAction,
        timeoutMs: Long? = null,
        onAck: ((SystemActionAckResult) -> Unit)? = null,
    ) {
        var toDeliver: NativeSystemAction? = null
        var delivery: ((NativeSystemAction) -> Unit)? = null
        var evictedCallback: ((SystemActionAckResult) -> Unit)? = null

        synchronized(lock) {
            if (onAck != null) {
                ackCallbacks[action.id] = onAck
            }
            if (timeoutMs != null && timeoutMs > 0L) {
                timeoutFutures.remove(action.id)?.cancel(false)
                timeoutFutures[action.id] = timeoutExecutor.schedule(
                    { acknowledge(action.id, ok = false, error = "timeout") },
                    timeoutMs,
                    TimeUnit.MILLISECONDS,
                )
            }
            val handler = deliveryHandler
            if (webReady && handler != null) {
                toDeliver = action
                delivery = handler
                trackUnacknowledgedLocked(listOf(action))
            } else {
                if (queue.none { it.id == action.id }) {
                    if (queue.size >= maxQueued) {
                        val dropped = queue.removeFirst()
                        timeoutFutures.remove(dropped.id)?.cancel(false)
                        evictedCallback = ackCallbacks.remove(dropped.id)
                    }
                    queue.addLast(action)
                }
            }
        }

        evictedCallback?.invoke(SystemActionAckResult(ok = false, error = "evicted"))
        if (toDeliver != null && delivery != null) {
            delivery.invoke(toDeliver)
        }
    }

    fun enqueueNotificationAction(
        payload: NativeNotificationActionPayload,
        timeoutMs: Long? = null,
        onAck: ((SystemActionAckResult) -> Unit)? = null,
    ) = enqueue(NativeSystemAction.NotificationAction(payload), timeoutMs = timeoutMs, onAck = onAck)

    fun enqueueIntent(
        intent: PendingAppIntent,
        timeoutMs: Long? = null,
        onAck: ((SystemActionAckResult) -> Unit)? = null,
    ) = enqueue(NativeSystemAction.AppIntent(intent), timeoutMs = timeoutMs, onAck = onAck)

    fun enqueueShareHandoff(
        handoff: PendingShareHandoff,
        timeoutMs: Long? = null,
        onAck: ((SystemActionAckResult) -> Unit)? = null,
    ) = enqueue(NativeSystemAction.ShareHandoff(handoff), timeoutMs = timeoutMs, onAck = onAck)

    fun setDeliveryHandler(handler: ((NativeSystemAction) -> Unit)?) {
        val toFlush: List<NativeSystemAction>
        synchronized(lock) {
            deliveryHandler = handler
            if (webReady && handler != null && queue.isNotEmpty()) {
                toFlush = ArrayList(queue)
                queue.clear()
                trackUnacknowledgedLocked(toFlush)
            } else {
                toFlush = emptyList()
            }
        }
        if (handler != null) {
            for (item in toFlush) {
                handler(item)
            }
        }
    }

    fun markWebReady() {
        val toFlush: List<NativeSystemAction>
        val delivery: ((NativeSystemAction) -> Unit)?
        synchronized(lock) {
            webReady = true
            val handler = deliveryHandler
            if (handler != null && queue.isNotEmpty()) {
                toFlush = ArrayList(queue)
                queue.clear()
                trackUnacknowledgedLocked(toFlush)
                delivery = handler
            } else {
                toFlush = emptyList()
                delivery = null
            }
        }
        if (delivery != null) {
            for (item in toFlush) {
                delivery(item)
            }
        }
    }

    fun markWebUnloaded() {
        synchronized(lock) {
            webReady = false
            if (unacknowledged.isNotEmpty()) {
                val combined = ArrayList<NativeSystemAction>(unacknowledged.size + queue.size)
                combined.addAll(unacknowledged)
                for (queued in queue) {
                    if (combined.none { it.id == queued.id }) {
                        combined.add(queued)
                    }
                }
                unacknowledged.clear()
                queue.clear()
                for (item in combined) {
                    queue.addLast(item)
                }
            }
        }
    }

    fun acknowledge(id: String, ok: Boolean, error: String? = null): Boolean {
        val callback: ((SystemActionAckResult) -> Unit)?
        synchronized(lock) {
            queue.removeAll { it.id == id }
            unacknowledged.removeAll { it.id == id }
            timeoutFutures.remove(id)?.cancel(false)
            callback = ackCallbacks.remove(id)
        }
        if (callback == null) return false
        callback(SystemActionAckResult(ok = ok, error = error))
        return true
    }

    fun pendingCount(): Int = synchronized(lock) { queue.size }

    fun awaitingAckCount(): Int = synchronized(lock) { ackCallbacks.size }

    fun shutdown() {
        synchronized(lock) {
            for (future in timeoutFutures.values) {
                future.cancel(false)
            }
            timeoutFutures.clear()
        }
        if (ownsScheduler) {
            timeoutExecutor.shutdownNow()
        }
    }

    private fun trackUnacknowledgedLocked(actions: List<NativeSystemAction>) {
        for (action in actions) {
            if (action is NativeSystemAction.NotificationAction) continue
            if (unacknowledged.none { it.id == action.id }) {
                unacknowledged.addLast(action)
            }
        }
        while (unacknowledged.size > maxQueued) {
            unacknowledged.removeFirst()
        }
    }
}
