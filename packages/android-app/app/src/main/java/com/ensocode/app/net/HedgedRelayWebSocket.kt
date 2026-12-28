package com.ensocode.app.net

import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

interface HedgedRelayWebSocketListener {
    fun onWsOpen(id: String)
    fun onWsText(id: String, text: String)
    fun onWsBinaryBatch(id: String, framesBase64: List<String>)
    fun onWsClose(id: String, code: Int, reason: String)
    fun onWsDiag(id: String, detail: String) {}
}

/**
 * OkHttp-backed hedged WebSocket relay transport:
 * - Uses [HedgedDial] to race staggered attempts (default 350ms stagger, 10s deadline);
 * - Micro-batches inbound binary frames (16 frames / 256 KiB / 4 ms window) and flushes strictly
 *   before text/close delivery to preserve FIFO order;
 * - Preserves relay close codes (`1008` revoked, `4001` replaced) even when read failure races `onClosing`.
 */
class HedgedRelayWebSocket(
    val id: String,
    val urlString: String,
    val config: HedgedDialConfig = HedgedDialConfig(),
    private val listener: HedgedRelayWebSocketListener,
    private val baseClient: OkHttpClient = defaultClient,
) {
    private class AttemptHandle(
        private val onDialResult: (Result<AttemptHandle>) -> Unit,
    ) : WebSocketListener() {
        private val lock = Any()
        private var socket: WebSocket? = null
        private var dialFinished = false
        private var cancelled = false
        private var activeListener: WebSocketListener? = null
        private var bufferedText: MutableList<String>? = null
        private var bufferedBinary: MutableList<ByteArray>? = null
        private var bufferedClosing: Pair<Int, String>? = null
        private var bufferedClosed: Pair<Int, String>? = null
        private var bufferedFailure: Throwable? = null

        fun start(client: OkHttpClient, request: Request) {
            synchronized(lock) {
                if (cancelled) return
                socket = client.newWebSocket(request, this)
            }
        }

        fun attachActiveListener(listener: WebSocketListener) {
            val texts: List<String>?
            val binaries: List<ByteArray>?
            val closing: Pair<Int, String>?
            val closed: Pair<Int, String>?
            val failure: Throwable?
            val ws: WebSocket?
            synchronized(lock) {
                if (cancelled) return
                activeListener = listener
                texts = bufferedText
                binaries = bufferedBinary
                closing = bufferedClosing
                closed = bufferedClosed
                failure = bufferedFailure
                bufferedText = null
                bufferedBinary = null
                bufferedClosing = null
                bufferedClosed = null
                bufferedFailure = null
                ws = socket
            }
            if (ws != null) {
                texts?.forEach { listener.onMessage(ws, it) }
                binaries?.forEach { listener.onMessage(ws, it.toByteString()) }
                closing?.let { listener.onClosing(ws, it.first, it.second) }
                closed?.let { listener.onClosed(ws, it.first, it.second) }
                failure?.let { listener.onFailure(ws, it, null) }
            }
        }

        val webSocket: WebSocket?
            get() = synchronized(lock) { socket }

        fun close(code: Int = 1000, reason: String = "") {
            val ws: WebSocket?
            val pendingDial: ((Result<AttemptHandle>) -> Unit)?
            synchronized(lock) {
                cancelled = true
                ws = socket
                socket = null
                activeListener = null
                pendingDial = if (dialFinished) null else onDialResult
                dialFinished = true
            }
            if (ws != null) {
                val safeCode = if (code in 1000..4999 && code != 1005 && code != 1006 && code != 1015) {
                    code
                } else {
                    1000
                }
                val accepted = runCatching { ws.close(safeCode, reason.take(120)) }.getOrDefault(false)
                if (!accepted || code == 1001 || code == 1006) {
                    runCatching { ws.cancel() }
                }
            }
            pendingDial?.invoke(Result.failure(HedgedDialError.Cancelled))
        }

        override fun onOpen(webSocket: WebSocket, response: Response) {
            val shouldWin: Boolean
            synchronized(lock) {
                if (cancelled || dialFinished) {
                    shouldWin = false
                } else {
                    socket = webSocket
                    dialFinished = true
                    shouldWin = true
                }
            }
            if (!shouldWin) {
                runCatching { webSocket.close(1001, "hedged-late") }
                runCatching { webSocket.cancel() }
                return
            }
            onDialResult(Result.success(this))
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            val active = synchronized(lock) {
                if (cancelled) return
                val l = activeListener
                if (l == null) {
                    (bufferedText ?: ArrayList<String>().also { bufferedText = it }).add(text)
                }
                l
            }
            active?.onMessage(webSocket, text)
        }

        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
            val active = synchronized(lock) {
                if (cancelled) return
                val l = activeListener
                if (l == null) {
                    (bufferedBinary ?: ArrayList<ByteArray>().also { bufferedBinary = it }).add(bytes.toByteArray())
                }
                l
            }
            active?.onMessage(webSocket, bytes)
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            val active = synchronized(lock) {
                if (cancelled) return
                val l = activeListener
                if (l == null) {
                    bufferedClosing = code to reason
                }
                l
            }
            active?.onClosing(webSocket, code, reason)
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            val wasDialing: Boolean
            val active: WebSocketListener?
            synchronized(lock) {
                if (cancelled) return
                wasDialing = !dialFinished
                dialFinished = true
                active = activeListener
                if (!wasDialing && active == null) {
                    bufferedClosed = code to reason
                }
            }
            if (wasDialing) {
                onDialResult(Result.failure(IOExceptionOrReason(reason.ifEmpty { "close-$code" })))
            } else {
                active?.onClosed(webSocket, code, reason)
            }
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            val wasDialing: Boolean
            val active: WebSocketListener?
            synchronized(lock) {
                if (cancelled) return
                wasDialing = !dialFinished
                dialFinished = true
                active = activeListener
                if (!wasDialing && active == null) {
                    bufferedFailure = t
                }
            }
            if (wasDialing) {
                onDialResult(Result.failure(t))
            } else {
                active?.onFailure(webSocket, t, response)
            }
        }
    }

    private class IOExceptionOrReason(message: String) : Exception(message)

    private val closed = AtomicBoolean(false)
    private val closeDelivered = AtomicBoolean(false)
    private val serialExecutor: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { r ->
        Thread(r, "enso-hedged-ws-$id").apply { isDaemon = true }
    }
    private val batcher = BinaryFrameBatcher(
        onBatch = { connId, frames ->
            if (!closeDelivered.get()) {
                listener.onWsBinaryBatch(connId, frames)
            }
        },
        scheduler = serialExecutor,
    )

    @Volatile
    private var dialer: HedgedDial<AttemptHandle>? = null
    @Volatile
    private var activeAttempt: AttemptHandle? = null

    fun start() {
        serialExecutor.execute {
            if (closed.get()) return@execute
            val request = try {
                Request.Builder().url(urlString).build()
            } catch (_: Throwable) {
                finishClose(1006, "invalid-url")
                return@execute
            }

            val dialClient = baseClient.newBuilder()
                .connectTimeout(config.effectiveDeadlineMs, TimeUnit.MILLISECONDS)
                .readTimeout(0, TimeUnit.MILLISECONDS)
                .build()

            val dial = HedgedDial<AttemptHandle>(
                config = config,
                startAttempt = { _, finish ->
                    val attempt = AttemptHandle(finish)
                    attempt.start(dialClient, request)
                    val cancelAttempt: () -> Unit = {
                        attempt.close(1001, "hedged-loser")
                    }
                    cancelAttempt
                },
                cancelWinner = { lateAttempt ->
                    lateAttempt.close(1001, "hedged-late")
                },
                onDiagnostic = { detail ->
                    if (!closed.get()) {
                        listener.onWsDiag(id, detail)
                    }
                },
                onComplete = { result ->
                    serialExecutor.execute {
                        dialer = null
                        if (closed.get()) {
                            result.getOrNull()?.winner?.close(1000, "closed")
                            return@execute
                        }
                        if (result.isSuccess) {
                            activate(result.getOrThrow().winner)
                        } else {
                            val err = result.exceptionOrNull()
                            val reason = (err as? HedgedDialError)?.reason
                                ?: err?.message
                                ?: "hedged-failed"
                            finishClose(1006, reason)
                        }
                    }
                },
                scheduler = serialExecutor,
            )
            dialer = dial
            dial.start()
        }
    }

    fun sendText(text: String) {
        if (closed.get()) return
        runCatching {
            serialExecutor.execute {
                if (closed.get()) return@execute
                activeAttempt?.webSocket?.send(text)
            }
        }
    }

    fun sendBinary(data: ByteArray) {
        if (closed.get()) return
        val byteString = data.toByteString()
        runCatching {
            serialExecutor.execute {
                if (closed.get()) return@execute
                activeAttempt?.webSocket?.send(byteString)
            }
        }
    }

    fun close(code: Int = 1000, reason: String = "closed") {
        runCatching {
            serialExecutor.execute {
                finishClose(code, reason)
            }
        }.onFailure {
            finishClose(code, reason)
        }
    }

    private fun activate(winner: AttemptHandle) {
        activeAttempt = winner
        listener.onWsOpen(id)
        winner.attachActiveListener(object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, text: String) {
                serialExecutor.execute {
                    if (closed.get() || activeAttempt !== winner) return@execute
                    batcher.flush(id)
                    listener.onWsText(id, text)
                }
            }

            override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                val b64 = Base64Codec.encode(bytes.toByteArray())
                serialExecutor.execute {
                    if (closed.get() || activeAttempt !== winner) return@execute
                    batcher.enqueue(id, b64)
                }
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                serialExecutor.execute {
                    if (closed.get() || activeAttempt !== winner) return@execute
                    runCatching { webSocket.close(code, reason) }
                    finishClose(code, reason)
                }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                serialExecutor.execute {
                    if (closed.get() || activeAttempt !== winner) return@execute
                    finishClose(code, reason)
                }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                val detail = t.message?.takeIf { it.isNotBlank() } ?: t.javaClass.simpleName
                serialExecutor.execute {
                    if (closed.get() || activeAttempt !== winner) return@execute
                    finishClose(1006, detail)
                }
            }
        })
    }

    private fun finishClose(code: Int, reason: String) {
        if (!closed.compareAndSet(false, true)) return
        val activeDial = dialer
        dialer = null
        activeDial?.cancel()

        val current = activeAttempt
        activeAttempt = null
        current?.close(code, reason)

        batcher.flush(id)
        batcher.shutdown()
        closeDelivered.set(true)
        listener.onWsClose(id, code, reason)
        serialExecutor.shutdown()
    }

    companion object {
        val defaultClient: OkHttpClient by lazy {
            OkHttpClient.Builder()
                .readTimeout(0, TimeUnit.MILLISECONDS)
                .retryOnConnectionFailure(false)
                .build()
        }
    }
}
