package com.ensocode.app.bridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NoOpTransportBackendTest {

    @Test
    fun queuesShareHandoffUntilWebReadyAndInvokesAck() {
        val backend = NoOpTransportBackend()
        assertFalse(backend.supportsQuic)
        assertFalse(backend.supportsHedgedWs)

        val delivered = ArrayList<String>()
        backend.attach(object : NativeTransportCallbacks {
            override fun onQuicOpen(id: String) = Unit
            override fun onQuicControl(id: String, text: String) = Unit
            override fun onQuicBinaryBatch(id: String, framesBase64: List<String>) = Unit
            override fun onQuicClose(id: String, code: Int, reason: String) = Unit
            override fun onQuicDiag(id: String, detail: String) = Unit
            override fun onWsOpen(id: String) = Unit
            override fun onWsText(id: String, text: String) = Unit
            override fun onWsBinaryBatch(id: String, framesBase64: List<String>) = Unit
            override fun onWsClose(id: String, code: Int, reason: String) = Unit
            override fun onWsDiag(id: String, detail: String) = Unit
            override fun onSystemActionJson(json: String) {
                delivered.add(json)
            }
            override fun onOpenSession(sessionId: String) = Unit
            override fun onOpenSecretary(secretaryId: String) = Unit
            override fun onWakeWebShell() = Unit
        })

        var ackedOk: Boolean? = null
        val json = """{"id":"act-42","type":"share-handoff","shareId":"s1"}"""
        backend.enqueueShareHandoff(json) { ok -> ackedOk = ok }
        assertTrue(delivered.isEmpty())

        backend.markWebReady()
        assertEquals(listOf(json), delivered)

        backend.ackSystemAction("act-42", true, null)
        assertEquals(true, ackedOk)
    }
}
