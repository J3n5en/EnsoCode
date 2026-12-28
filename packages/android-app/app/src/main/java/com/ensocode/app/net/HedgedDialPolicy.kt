package com.ensocode.app.net

import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

/**
 * Staggered parallel hedged dial configuration.
 * Defaults match Android M2 spec (350ms stagger, 10s overall deadline, up to 3 attempts).
 */
data class HedgedDialConfig(
    val staggerMs: Long = DEFAULT_STAGGER_MS,
    val overallDeadlineMs: Long = DEFAULT_DEADLINE_MS,
    val maxAttempts: Int = DEFAULT_MAX_ATTEMPTS,
) {
    val effectiveStaggerMs: Long get() = staggerMs.coerceAtLeast(50L)
    val effectiveDeadlineMs: Long get() = overallDeadlineMs.coerceAtLeast(100L)
    val effectiveMaxAttempts: Int get() = maxAttempts.coerceAtLeast(1)

    companion object {
        const val DEFAULT_STAGGER_MS = 350L
        const val DEFAULT_DEADLINE_MS = 10_000L
        const val DEFAULT_MAX_ATTEMPTS = 3
    }
}

sealed class HedgedDialError(val reason: String) : Exception(reason) {
    data object InvalidUrl : HedgedDialError("invalid-url")
    data object DeadlineExceeded : HedgedDialError("hedged-deadline-exceeded")
    data object Cancelled : HedgedDialError("cancelled")
    data class AllAttemptsFailed(val detail: String) : HedgedDialError("hedged-failed:$detail")
}

data class HedgedDialOutcome<Winner>(
    val winner: Winner,
    val attemptIndex: Int,
    val elapsedMs: Long,
)

/**
 * Pure JVM staggered parallel hedged dialer matching `packages/ios-app/App/HedgedDial.swift`:
 * - Launches attempt 1 immediately;
 * - Launches subsequent attempts every [HedgedDialConfig.staggerMs] up to [HedgedDialConfig.maxAttempts];
 * - If all in-flight attempts fail early and attempts remain, immediately launches the next attempt without waiting;
 * - First attempt to succeed wins; all other in-flight attempts and timers are cancelled immediately;
 * - Emits exact diagnostic strings (`hedged-attempt-<N>-start`, `hedged-win(...)`, `hedged-attempt-<N>-fail:...`,
 *   `hedged-deadline(...)`) expected by `packages/phone/src/nativeBridge.ts` race-replaced grace detection.
 */
class HedgedDial<Winner>(
    private val config: HedgedDialConfig = HedgedDialConfig(),
    private val startAttempt: (attemptIndex: Int, finish: (Result<Winner>) -> Unit) -> () -> Unit,
    private val cancelWinner: (Winner) -> Unit,
    private val onDiagnostic: ((String) -> Unit)? = null,
    private val onComplete: (Result<HedgedDialOutcome<Winner>>) -> Unit,
    scheduler: ScheduledExecutorService? = null,
    private val clockMs: () -> Long = System::currentTimeMillis,
) {
    private val ownsScheduler = scheduler == null
    private val executor: ScheduledExecutorService = scheduler ?: Executors.newSingleThreadScheduledExecutor { r ->
        Thread(r, "enso-hedged-dial").apply { isDaemon = true }
    }

    private var started = false
    private var finished = false
    private var launchedCount = 0
    private var failedCount = 0
    private var lastErrorDescription = "dial-failed"
    private var startedAtMs = 0L
    private val activeCancellers = LinkedHashMap<Int, () -> Unit>()
    private var staggerFuture: ScheduledFuture<*>? = null
    private var deadlineFuture: ScheduledFuture<*>? = null

    fun start() {
        runCatching {
            executor.execute {
                if (started || finished) return@execute
                started = true
                startedAtMs = clockMs()
                armDeadlineTimer()
                launchNextAttempt()
            }
        }
    }

    fun cancel() {
        runCatching {
            executor.execute {
                finish(Result.failure(HedgedDialError.Cancelled))
            }
        }
    }

    private fun armDeadlineTimer() {
        val deadlineMs = config.effectiveDeadlineMs
        deadlineFuture = executor.schedule(
            {
                if (finished) return@schedule
                onDiagnostic?.invoke("hedged-deadline(${deadlineMs}ms)")
                finish(Result.failure(HedgedDialError.DeadlineExceeded))
            },
            deadlineMs,
            TimeUnit.MILLISECONDS,
        )
    }

    private fun armStaggerTimer() {
        staggerFuture?.cancel(false)
        staggerFuture = null
        if (finished || launchedCount >= config.effectiveMaxAttempts) return
        staggerFuture = executor.schedule(
            {
                if (finished) return@schedule
                staggerFuture = null
                launchNextAttempt()
            },
            config.effectiveStaggerMs,
            TimeUnit.MILLISECONDS,
        )
    }

    private fun launchNextAttempt() {
        if (finished || launchedCount >= config.effectiveMaxAttempts) return
        launchedCount += 1
        val attemptIndex = launchedCount
        onDiagnostic?.invoke("hedged-attempt-$attemptIndex-start")

        val cancelFn = startAttempt(attemptIndex) { result ->
            runCatching {
                executor.execute {
                    handleAttemptResult(attemptIndex, result)
                }
            }.onFailure {
                result.getOrNull()?.let { runCatching { cancelWinner(it) } }
            }
        }
        if (finished) {
            runCatching { cancelFn() }
            return
        }
        activeCancellers[attemptIndex] = cancelFn
        if (launchedCount < config.effectiveMaxAttempts) {
            armStaggerTimer()
        }
    }

    private fun handleAttemptResult(attemptIndex: Int, result: Result<Winner>) {
        activeCancellers.remove(attemptIndex)
        if (finished) {
            result.getOrNull()?.let { lateWinner -> runCatching { cancelWinner(lateWinner) } }
            return
        }

        if (result.isSuccess) {
            val winner = result.getOrThrow()
            val elapsedMs = (clockMs() - startedAtMs).coerceAtLeast(0L)
            onDiagnostic?.invoke("hedged-win(attempt=$attemptIndex,${elapsedMs}ms)")
            val losers = activeCancellers.values.toList()
            activeCancellers.clear()
            clearTimers()
            finished = true
            for (cancelLoser in losers) {
                runCatching { cancelLoser() }
            }
            onComplete(Result.success(HedgedDialOutcome(winner, attemptIndex, elapsedMs)))
            shutdownIfOwned()
            return
        }

        val err = result.exceptionOrNull()
        failedCount += 1
        lastErrorDescription = err?.message?.takeIf { it.isNotBlank() } ?: err?.javaClass?.simpleName ?: "dial-failed"
        onDiagnostic?.invoke("hedged-attempt-$attemptIndex-fail:$lastErrorDescription")

        if (failedCount >= config.effectiveMaxAttempts) {
            finish(Result.failure(HedgedDialError.AllAttemptsFailed(lastErrorDescription)))
            return
        }
        if (activeCancellers.isEmpty() && launchedCount < config.effectiveMaxAttempts) {
            staggerFuture?.cancel(false)
            staggerFuture = null
            launchNextAttempt()
        }
    }

    private fun clearTimers() {
        staggerFuture?.cancel(false)
        staggerFuture = null
        deadlineFuture?.cancel(false)
        deadlineFuture = null
    }

    private fun finish(result: Result<HedgedDialOutcome<Winner>>) {
        if (finished) return
        finished = true
        clearTimers()
        val inflight = activeCancellers.values.toList()
        activeCancellers.clear()
        for (cancelFn in inflight) {
            runCatching { cancelFn() }
        }
        onComplete(result)
        shutdownIfOwned()
    }

    private fun shutdownIfOwned() {
        if (ownsScheduler) {
            executor.shutdown()
        }
    }
}
