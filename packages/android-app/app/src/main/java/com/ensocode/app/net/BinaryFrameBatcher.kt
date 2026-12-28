package com.ensocode.app.net

import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

/**
 * Per-connection micro-batcher for inbound binary frames (Base64 encoded).
 * Caps each JS bridge batch at [maxFrames] (default 16), [maxChars] (default 256 KiB),
 * or [windowMs] (default 4 ms), matching iOS `EnsoWebShellController.swift`.
 *
 * Call [flush] synchronously before delivering any text/control/close event for the same id
 * to guarantee strict FIFO ordering across frame types.
 */
class BinaryFrameBatcher(
    private val onBatch: (id: String, framesBase64: List<String>) -> Unit,
    private val maxFrames: Int = DEFAULT_MAX_FRAMES,
    private val maxChars: Int = DEFAULT_MAX_CHARS,
    private val windowMs: Long = DEFAULT_WINDOW_MS,
    scheduler: ScheduledExecutorService? = null,
) {
    private class Bucket {
        val frames = ArrayList<String>(16)
        var totalChars: Int = 0
        var timer: ScheduledFuture<*>? = null
    }

    private val lock = Any()
    private val buckets = HashMap<String, Bucket>()
    private val ownsScheduler = scheduler == null
    private val executor: ScheduledExecutorService = scheduler ?: Executors.newSingleThreadScheduledExecutor { r ->
        Thread(r, "enso-binary-batcher").apply { isDaemon = true }
    }
    @Volatile
    private var shutdownFlag = false

    fun enqueue(id: String, base64Frame: String) {
        var immediate: List<String>? = null
        synchronized(lock) {
            if (shutdownFlag) return
            val bucket = buckets.getOrPut(id) { Bucket() }
            bucket.frames.add(base64Frame)
            bucket.totalChars += base64Frame.length
            if (bucket.frames.size >= maxFrames || bucket.totalChars >= maxChars) {
                bucket.timer?.cancel(false)
                bucket.timer = null
                immediate = ArrayList(bucket.frames)
                bucket.frames.clear()
                bucket.totalChars = 0
                buckets.remove(id)
            } else if (bucket.timer == null) {
                bucket.timer = executor.schedule(
                    { flush(id) },
                    windowMs,
                    TimeUnit.MILLISECONDS,
                )
            }
        }
        val toDeliver = immediate
        if (!toDeliver.isNullOrEmpty()) {
            onBatch(id, toDeliver)
        }
    }

    fun flush(id: String) {
        val toDeliver: List<String>? = synchronized(lock) {
            val bucket = buckets.remove(id) ?: return
            bucket.timer?.cancel(false)
            bucket.timer = null
            if (bucket.frames.isEmpty()) null else ArrayList(bucket.frames)
        }
        if (!toDeliver.isNullOrEmpty()) {
            onBatch(id, toDeliver)
        }
    }

    fun clear(id: String) {
        synchronized(lock) {
            val bucket = buckets.remove(id) ?: return
            bucket.timer?.cancel(false)
            bucket.timer = null
            bucket.frames.clear()
            bucket.totalChars = 0
        }
    }

    fun shutdown() {
        synchronized(lock) {
            shutdownFlag = true
            for (bucket in buckets.values) {
                bucket.timer?.cancel(false)
                bucket.timer = null
                bucket.frames.clear()
            }
            buckets.clear()
        }
        if (ownsScheduler) {
            executor.shutdownNow()
        }
    }

    companion object {
        const val DEFAULT_MAX_FRAMES = 16
        const val DEFAULT_MAX_CHARS = 256 * 1024
        const val DEFAULT_WINDOW_MS = 4L
    }
}
