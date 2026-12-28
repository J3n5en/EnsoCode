package com.ensocode.app.net

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Collections
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

class HedgedDialPolicyTest {
    @Test
    fun defaultConfigMatchesSpec() {
        val cfg = HedgedDialConfig()
        assertEquals(350L, cfg.effectiveStaggerMs)
        assertEquals(10_000L, cfg.effectiveDeadlineMs)
        assertEquals(3, cfg.effectiveMaxAttempts)
    }

    @Test
    fun staggerLaunchesSecondAttemptWinnerCancelsLosersAndEmitsNativeBridgeDiagnostics() {
        val diagnostics = CopyOnWriteArrayList<String>()
        val cancelledAttempts = CopyOnWriteArrayList<Int>()
        val lateWinnersCancelled = CopyOnWriteArrayList<String>()
        val attempt1Finish = AtomicReference<((Result<String>) -> Unit)?>()
        val doneLatch = CountDownLatch(1)
        val outcomeRef = AtomicReference<Result<HedgedDialOutcome<String>>?>()

        val dial = HedgedDial<String>(
            config = HedgedDialConfig(staggerMs = 60L, overallDeadlineMs = 2_000L, maxAttempts = 3),
            startAttempt = { attemptIndex, finish ->
                if (attemptIndex == 1) {
                    attempt1Finish.set(finish)
                } else if (attemptIndex == 2) {
                    finish(Result.success("conn-2"))
                }
                val cancelAttempt: () -> Unit = { cancelledAttempts.add(attemptIndex) }
                cancelAttempt
            },
            cancelWinner = { late -> lateWinnersCancelled.add(late) },
            onDiagnostic = { diagnostics.add(it) },
            onComplete = { result ->
                outcomeRef.set(result)
                doneLatch.countDown()
            },
        )

        dial.start()
        assertTrue("Expected dial to complete", doneLatch.await(2, TimeUnit.SECONDS))

        val outcome = outcomeRef.get()!!.getOrThrow()
        assertEquals("conn-2", outcome.winner)
        assertEquals(2, outcome.attemptIndex)
        assertEquals(listOf(1), cancelledAttempts)

        // Diagnostics MUST include exact `hedged-attempt-<N>-start` strings for nativeBridge.ts
        assertTrue(diagnostics.contains("hedged-attempt-1-start"))
        assertTrue(diagnostics.contains("hedged-attempt-2-start"))
        assertTrue(diagnostics.any { it.startsWith("hedged-win(attempt=2,") })

        // Late winner arriving after completion must be immediately cancelled
        val lateLatch = CountDownLatch(1)
        attempt1Finish.get()?.invoke(Result.success("late-conn-1"))
        // Give executor a moment (note: owned executor may already be shutting down, which also triggers cancelWinner)
        lateLatch.await(50, TimeUnit.MILLISECONDS)
        assertEquals(listOf("late-conn-1"), lateWinnersCancelled)
    }

    @Test
    fun earlyFailureImmediatelyLaunchesNextAttemptWithoutWaitingStagger() {
        val started = CopyOnWriteArrayList<Int>()
        val diagnostics = CopyOnWriteArrayList<String>()
        val doneLatch = CountDownLatch(1)
        val outcomeRef = AtomicReference<Result<HedgedDialOutcome<String>>?>()

        val startAt = System.nanoTime()
        val dial = HedgedDial<String>(
            config = HedgedDialConfig(staggerMs = 5_000L, overallDeadlineMs = 10_000L, maxAttempts = 3),
            startAttempt = { attemptIndex, finish ->
                started.add(attemptIndex)
                if (attemptIndex == 1) {
                    finish(Result.failure(RuntimeException("conn-refused")))
                } else if (attemptIndex == 2) {
                    finish(Result.success("fast-second"))
                }
                val cancelAttempt: () -> Unit = {}
                cancelAttempt
            },
            cancelWinner = {},
            onDiagnostic = { diagnostics.add(it) },
            onComplete = { result ->
                outcomeRef.set(result)
                doneLatch.countDown()
            },
        )

        dial.start()
        assertTrue(doneLatch.await(1, TimeUnit.SECONDS))
        val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startAt)
        assertTrue("Expected immediate launch (< 1000ms), took ${elapsedMs}ms", elapsedMs < 1_000L)
        assertEquals(listOf(1, 2), started)
        assertEquals("fast-second", outcomeRef.get()!!.getOrThrow().winner)
        assertTrue(diagnostics.any { it.startsWith("hedged-attempt-1-fail:") })
    }

    @Test
    fun allAttemptsFailedReturnsAllAttemptsFailedError() {
        val doneLatch = CountDownLatch(1)
        val outcomeRef = AtomicReference<Result<HedgedDialOutcome<String>>?>()

        val dial = HedgedDial<String>(
            config = HedgedDialConfig(staggerMs = 50L, overallDeadlineMs = 2_000L, maxAttempts = 2),
            startAttempt = { attemptIndex, finish ->
                finish(Result.failure(RuntimeException("err-$attemptIndex")))
                val cancelAttempt: () -> Unit = {}
                cancelAttempt
            },
            cancelWinner = {},
            onComplete = { result ->
                outcomeRef.set(result)
                doneLatch.countDown()
            },
        )

        dial.start()
        assertTrue(doneLatch.await(1, TimeUnit.SECONDS))
        val err = outcomeRef.get()!!.exceptionOrNull()
        assertTrue(err is HedgedDialError.AllAttemptsFailed)
        assertEquals("hedged-failed:err-2", (err as HedgedDialError.AllAttemptsFailed).reason)
    }

    @Test
    fun deadlineExceededCancelsAllInflightAttemptsAndEmitsDeadlineDiagnostic() {
        val cancelled = Collections.synchronizedList(ArrayList<Int>())
        val diagnostics = CopyOnWriteArrayList<String>()
        val doneLatch = CountDownLatch(1)
        val outcomeRef = AtomicReference<Result<HedgedDialOutcome<String>>?>()

        val dial = HedgedDial<String>(
            config = HedgedDialConfig(staggerMs = 60L, overallDeadlineMs = 150L, maxAttempts = 3),
            startAttempt = { attemptIndex, _ ->
                val cancelAttempt: () -> Unit = { cancelled.add(attemptIndex) }
                cancelAttempt
            },
            cancelWinner = {},
            onDiagnostic = { diagnostics.add(it) },
            onComplete = { result ->
                outcomeRef.set(result)
                doneLatch.countDown()
            },
        )

        dial.start()
        assertTrue(doneLatch.await(2, TimeUnit.SECONDS))
        val err = outcomeRef.get()!!.exceptionOrNull()
        assertEquals(HedgedDialError.DeadlineExceeded, err)
        assertTrue("Expected at least 2 cancelled attempts, got $cancelled", cancelled.size >= 2)
        assertTrue(diagnostics.contains("hedged-deadline(150ms)"))
    }

    @Test
    fun externalCancelStopsInflightAttempts() {
        val startedLatch = CountDownLatch(1)
        val cancelled = CopyOnWriteArrayList<Int>()
        val doneLatch = CountDownLatch(1)
        val outcomeRef = AtomicReference<Result<HedgedDialOutcome<String>>?>()

        val dial = HedgedDial<String>(
            config = HedgedDialConfig(staggerMs = 500L, overallDeadlineMs = 5_000L, maxAttempts = 3),
            startAttempt = { attemptIndex, _ ->
                startedLatch.countDown()
                val cancelAttempt: () -> Unit = { cancelled.add(attemptIndex) }
                cancelAttempt
            },
            cancelWinner = {},
            onComplete = { result ->
                outcomeRef.set(result)
                doneLatch.countDown()
            },
        )

        dial.start()
        assertTrue(startedLatch.await(1, TimeUnit.SECONDS))
        dial.cancel()
        assertTrue(doneLatch.await(1, TimeUnit.SECONDS))
        assertEquals(HedgedDialError.Cancelled, outcomeRef.get()!!.exceptionOrNull())
        assertEquals(listOf(1), cancelled)
    }
}
