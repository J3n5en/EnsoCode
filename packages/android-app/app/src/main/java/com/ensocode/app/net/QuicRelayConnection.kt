package com.ensocode.app.net

import tech.kwik.core.ConnectionListener
import tech.kwik.core.ConnectionTerminatedEvent
import tech.kwik.core.QuicClientConnection
import tech.kwik.core.QuicStream
import tech.kwik.core.log.NullLogger
import java.io.IOException
import java.net.ConnectException
import java.net.NoRouteToHostException
import java.net.SocketException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.security.KeyStore
import java.time.Duration
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.SSLException
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager

data class EnsoQuicConfig(
    val id: String,
    val host: String,
    val port: Int,
    val alpn: String = QuicFrameCodec.ALPN,
    val hello: EnsoQuicHello,
    val allowInsecureSelfSigned: Boolean = false,
    val startupDeadlineMs: Long = DEFAULT_STARTUP_DEADLINE_MS,
) {
    companion object {
        const val DEFAULT_STARTUP_DEADLINE_MS = 5_000L
    }
}

interface QuicRelayConnectionListener {
    fun onQuicOpen(id: String)
    fun onQuicControl(id: String, text: String)
    fun onQuicBinary(id: String, data: ByteArray, lane: EnsoQuicLane)
    fun onQuicClose(id: String, code: Int, reason: String)
    fun onQuicDiag(id: String, detail: String) {}
}

/**
 * Pure JVM / Android multi-stream QUIC relay client powered by `tech.kwik:kwik`
 * (zero GMS, zero native `.so`, works across all Android ABIs).
 *
 * Mirrors `packages/ios-app/Sources/EnsoCore/QuicRelayConnection.swift` and `packages/relay-go/quic.go`:
 * - ALPN `enso-pair/1`
 * - 3 bidirectional streams: `control (0x00)`, `ctrl (0x01)`, `bulk (0x02)`
 * - Per-stream independent write executors so bulk congestion never head-of-line blocks control/ctrl
 * - Bulk stream failures degrade gracefully onto `ctrl` without tearing down the connection
 */
class QuicRelayConnection(
    val config: EnsoQuicConfig,
    private val listener: QuicRelayConnectionListener,
) {
    private val closed = AtomicBoolean(false)
    private val opened = AtomicBoolean(false)
    private val started = AtomicBoolean(false)

    @Volatile
    private var connection: QuicClientConnection? = null
    @Volatile
    private var controlStream: QuicStream? = null
    @Volatile
    private var ctrlStream: QuicStream? = null
    @Volatile
    private var bulkStream: QuicStream? = null

    private val lifecycleExecutor: ExecutorService = Executors.newSingleThreadExecutor { r ->
        Thread(r, "enso-quic-life-${config.id}").apply { isDaemon = true }
    }
    private val controlWriteExecutor: ExecutorService = Executors.newSingleThreadExecutor { r ->
        Thread(r, "enso-quic-wctl-${config.id}").apply { isDaemon = true }
    }
    private val ctrlWriteExecutor: ExecutorService = Executors.newSingleThreadExecutor { r ->
        Thread(r, "enso-quic-wctrl-${config.id}").apply { isDaemon = true }
    }
    private val bulkWriteExecutor: ExecutorService = Executors.newSingleThreadExecutor { r ->
        Thread(r, "enso-quic-wbulk-${config.id}").apply { isDaemon = true }
    }
    private val readerExecutor: ExecutorService = Executors.newCachedThreadPool { r ->
        Thread(r, "enso-quic-rd-${config.id}").apply { isDaemon = true }
    }
    private val timerExecutor: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { r ->
        Thread(r, "enso-quic-tmr-${config.id}").apply { isDaemon = true }
    }

    @Volatile
    private var startupDeadlineFuture: ScheduledFuture<*>? = null

    fun start() {
        if (!started.compareAndSet(false, true)) return
        if (config.host.isBlank()) {
            finishClose(1006, "invalid-host")
            return
        }
        if (config.port !in 1..65535) {
            finishClose(1006, "invalid-port")
            return
        }

        armStartupDeadline()

        lifecycleExecutor.execute {
            if (closed.get()) return@execute
            try {
                val builder = QuicClientConnection.newBuilder()
                    .host(config.host)
                    .port(config.port)
                    .applicationProtocol(config.alpn)
                    .connectTimeout(Duration.ofMillis(config.startupDeadlineMs.coerceAtLeast(1_000L)))
                    .maxIdleTimeout(Duration.ofSeconds(60))
                    .defaultStreamReceiveBufferSize(512L * 1024L)
                    .maxOpenPeerInitiatedBidirectionalStreams(8)
                    .logger(NullLogger())

                if (config.allowInsecureSelfSigned) {
                    builder.noServerCertificateCheck()
                } else {
                    platformDefaultTrustManager()?.let { builder.customTrustManager(it) }
                }

                val conn = builder.build()
                if (closed.get()) {
                    runCatching { conn.close() }
                    return@execute
                }
                connection = conn
                conn.setPeerInitiatedStreamCallback { incoming ->
                    runCatching { incoming.abortReading(0) }
                    runCatching { incoming.resetStream(0) }
                }
                conn.setConnectionListener(object : ConnectionListener {
                    override fun disconnected(event: ConnectionTerminatedEvent) {
                        val desc = event.errorDescription() ?: event.closeReason()?.name ?: "disconnected"
                        val code = if (event.hasError()) 1006 else 1000
                        finishClose(code, "quic-disconnected:$desc")
                    }
                })

                conn.connect()
                if (closed.get()) {
                    runCatching { conn.close() }
                    return@execute
                }

                conn.keepAlive(20)
                listener.onQuicDiag(config.id, "group-ready")

                openAllStreams(conn)
            } catch (t: Throwable) {
                if (!closed.get()) {
                    finishClose(1006, classifyThrowable("quic-failed", t, opened.get()))
                }
            }
        }
    }

    private fun openAllStreams(conn: QuicClientConnection) {
        val ctrl = conn.createStream(true)
        ctrlStream = ctrl
        ctrl.outputStream.write(byteArrayOf(EnsoQuicStreamKind.CTRL.byte))
        ctrl.outputStream.flush()

        val bulk = runCatching {
            val s = conn.createStream(true)
            s.outputStream.write(byteArrayOf(EnsoQuicStreamKind.BULK.byte))
            s.outputStream.flush()
            s
        }.getOrElse {
            listener.onQuicDiag(config.id, "bulk-dropped-fallback-ctrl")
            null
        }
        bulkStream = bulk

        val control = conn.createStream(true)
        controlStream = control
        val helloBytes = QuicFrameCodec.encodeControlHeaderAndHello(config.hello)
        control.outputStream.write(helloBytes)
        control.outputStream.flush()

        if (closed.get()) return

        cancelStartupDeadline()
        if (opened.compareAndSet(false, true)) {
            listener.onQuicOpen(config.id)
        }

        startReadLoop(control, EnsoQuicStreamKind.CONTROL)
        startReadLoop(ctrl, EnsoQuicStreamKind.CTRL)
        if (bulk != null) {
            startReadLoop(bulk, EnsoQuicStreamKind.BULK)
        }
    }

    private fun startReadLoop(stream: QuicStream, kind: EnsoQuicStreamKind) {
        readerExecutor.execute {
            val input = stream.inputStream
            try {
                while (!closed.get()) {
                    val frame = QuicFrameCodec.readFrame(input)
                    if (frame == null) {
                        if (kind == EnsoQuicStreamKind.BULK) {
                            dropBulkStream()
                        } else {
                            finishClose(1000, "eof")
                        }
                        return@execute
                    }
                    if (frame.isEmpty()) continue
                    if (closed.get()) return@execute
                    when (kind) {
                        EnsoQuicStreamKind.CONTROL -> {
                            listener.onQuicControl(config.id, String(frame, Charsets.UTF_8))
                        }
                        EnsoQuicStreamKind.CTRL -> {
                            listener.onQuicBinary(config.id, frame, EnsoQuicLane.CTRL)
                        }
                        EnsoQuicStreamKind.BULK -> {
                            listener.onQuicBinary(config.id, frame, EnsoQuicLane.BULK)
                        }
                    }
                }
            } catch (e: QuicCodecException.FrameTooLargeException) {
                finishClose(1009, "bad-frame-len")
            } catch (e: QuicCodecException.UnexpectedEofException) {
                if (kind == EnsoQuicStreamKind.BULK) {
                    dropBulkStream()
                } else {
                    finishClose(1000, "eof-body")
                }
            } catch (t: Throwable) {
                if (closed.get()) return@execute
                if (kind == EnsoQuicStreamKind.BULK) {
                    dropBulkStream()
                } else {
                    finishClose(1006, classifyThrowable("read-body", t, opened.get()))
                }
            }
        }
    }

    fun sendControlText(text: String) {
        if (closed.get()) return
        val bytes = text.toByteArray(Charsets.UTF_8)
        runCatching {
            controlWriteExecutor.execute {
                if (closed.get()) return@execute
                val stream = controlStream ?: return@execute
                writeFramed(stream, bytes, isBulk = false)
            }
        }
    }

    fun sendBinary(data: ByteArray, lane: EnsoQuicLane) {
        if (closed.get()) return
        val bulk = if (lane == EnsoQuicLane.BULK) bulkStream else null
        if (bulk != null) {
            runCatching {
                bulkWriteExecutor.execute {
                    if (closed.get()) return@execute
                    val currentBulk = bulkStream
                    if (currentBulk != null) {
                        writeFramed(currentBulk, data, isBulk = true)
                    } else {
                        ctrlStream?.let { writeFramed(it, data, isBulk = false) }
                    }
                }
            }
        } else {
            runCatching {
                ctrlWriteExecutor.execute {
                    if (closed.get()) return@execute
                    val stream = ctrlStream ?: return@execute
                    writeFramed(stream, data, isBulk = false)
                }
            }
        }
    }

    private fun writeFramed(stream: QuicStream, payload: ByteArray, isBulk: Boolean) {
        try {
            QuicFrameCodec.writeFrame(stream.outputStream, payload)
        } catch (e: QuicCodecException.FrameTooLargeException) {
            finishClose(1009, "frame-too-large")
        } catch (t: Throwable) {
            if (closed.get()) return
            if (isBulk) {
                dropBulkStream()
            } else {
                finishClose(1006, classifyThrowable("send-error", t, opened.get()))
            }
        }
    }

    private fun dropBulkStream() {
        val bulk = bulkStream ?: return
        bulkStream = null
        runCatching { bulk.abortReading(0) }
        runCatching { bulk.resetStream(0) }
        runCatching { bulk.outputStream.close() }
        if (!closed.get()) {
            listener.onQuicDiag(config.id, "bulk-dropped-fallback-ctrl")
        }
    }

    fun close(code: Int = 1000, reason: String = "closed") {
        finishClose(code, reason)
    }

    private fun armStartupDeadline() {
        val deadlineMs = config.startupDeadlineMs
        if (deadlineMs <= 0L) return
        startupDeadlineFuture = timerExecutor.schedule(
            {
                if (!closed.get() && !opened.get()) {
                    val reason = "startup-deadline:cause=handshake,detail=timeout(${deadlineMs}ms)"
                    listener.onQuicDiag(config.id, reason)
                    finishClose(1006, reason)
                }
            },
            deadlineMs,
            TimeUnit.MILLISECONDS,
        )
    }

    private fun cancelStartupDeadline() {
        startupDeadlineFuture?.cancel(false)
        startupDeadlineFuture = null
    }

    private fun finishClose(code: Int, reason: String) {
        if (!closed.compareAndSet(false, true)) return
        cancelStartupDeadline()

        val c = connection
        val sControl = controlStream
        val sCtrl = ctrlStream
        val sBulk = bulkStream
        connection = null
        controlStream = null
        ctrlStream = null
        bulkStream = null

        runCatching { sBulk?.abortReading(0) }
        runCatching { sCtrl?.abortReading(0) }
        runCatching { sControl?.abortReading(0) }
        runCatching { c?.close() }

        controlWriteExecutor.shutdownNow()
        ctrlWriteExecutor.shutdownNow()
        bulkWriteExecutor.shutdownNow()
        readerExecutor.shutdownNow()
        lifecycleExecutor.shutdownNow()
        timerExecutor.shutdownNow()

        listener.onQuicClose(config.id, code, reason)
    }

    companion object {
        private fun platformDefaultTrustManager(): X509TrustManager? {
            return runCatching {
                val factory = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
                factory.init(null as KeyStore?)
                factory.trustManagers.filterIsInstance<X509TrustManager>().firstOrNull()
            }.getOrNull()
        }

        fun classifyThrowable(stage: String, error: Throwable, opened: Boolean): String {
            val root = unwrapCause(error)
            val msg = (root.message ?: root.javaClass.simpleName).take(120)
            val cause = when (root) {
                is SocketTimeoutException -> if (opened) "stalled" else "handshake"
                is SSLException -> "handshake"
                is UnknownHostException, is NoRouteToHostException, is ConnectException -> "network-change"
                is SocketException -> if (opened) "socket-error" else "network-change"
                else -> if (opened) "socket-error" else "dial-failed"
            }
            return "$stage:cause=$cause,detail=$msg"
        }

        private fun unwrapCause(t: Throwable): Throwable {
            var cur = t
            var depth = 0
            while (cur.cause != null && cur.cause !== cur && depth < 6) {
                cur = cur.cause!!
                depth++
            }
            return cur
        }
    }
}
