package com.ensocode.app.net

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class SystemActionQueueTest {
    @Test
    fun queuesBeforeWebReadyDedupesEvictsAndFlushesFifo() {
        val queue = SystemActionQueue(maxQueued = 2)
        val delivered = ArrayList<NativeSystemAction>()
        val acks = HashMap<String, SystemActionAckResult>()

        try {
            val i1 = PendingAppIntent(id = "i-1", kind = EnsoAppIntentKind.OPEN_SECRETARY, secretaryId = "sec-1", createdAt = 1L)
            val i2 = PendingAppIntent(id = "i-2", kind = EnsoAppIntentKind.NEW_CHAT, createdAt = 2L)
            val i3 = PendingAppIntent(id = "i-3", kind = EnsoAppIntentKind.OPEN_APPROVALS, createdAt = 3L)

            queue.enqueueIntent(i1) { acks["i-1"] = it }
            queue.enqueueIntent(i2) { acks["i-2"] = it }
            // Duplicate id must not enqueue twice
            queue.enqueueIntent(i2)
            assertEquals(2, queue.pendingCount())

            // Exceeding maxQueued=2 evicts oldest i-1 with error="evicted"
            queue.enqueueIntent(i3) { acks["i-3"] = it }
            assertEquals(SystemActionAckResult(ok = false, error = "evicted"), acks["i-1"])
            assertEquals(2, queue.pendingCount())

            // Installing handler before webReady does not flush
            queue.setDeliveryHandler { delivered.add(it) }
            assertTrue(delivered.isEmpty())

            // markWebReady flushes in FIFO order
            queue.markWebReady()
            assertEquals(listOf("i-2", "i-3"), delivered.map { it.id })
            assertEquals(0, queue.pendingCount())

            // Ack fires callback exactly once
            assertTrue(queue.acknowledge("i-2", ok = true))
            assertEquals(SystemActionAckResult(ok = true), acks["i-2"])
            assertFalse(queue.acknowledge("i-2", ok = false, error = "dup"))
        } finally {
            queue.shutdown()
        }
    }

    @Test
    fun timedOutActionIsRemovedAndNeverDeliveredLater() {
        val queue = SystemActionQueue()
        val delivered = ArrayList<String>()
        val ackLatch = CountDownLatch(1)
        var ackResult: SystemActionAckResult? = null

        try {
            queue.setDeliveryHandler { delivered.add(it.id) }
            val payload = NativeNotificationActionPayload(
                id = "allow-timeout-1",
                action = NativeNotificationActionKind.ALLOW,
                sessionId = "s-1",
                kind = PushNotificationKind.APPROVAL,
                actionId = "apr-9",
            )
            queue.enqueueNotificationAction(payload, timeoutMs = 40L) { res ->
                ackResult = res
                ackLatch.countDown()
            }

            assertTrue("Expected timeout ack", ackLatch.await(1, TimeUnit.SECONDS))
            assertEquals(SystemActionAckResult(ok = false, error = "timeout"), ackResult)
            assertEquals(0, queue.pendingCount())

            // Once timed out and user was notified, subsequent webReady MUST NOT deliver it
            queue.markWebReady()
            assertTrue(delivered.isEmpty())
        } finally {
            queue.shutdown()
        }
    }

    @Test
    fun unacknowledgedSharesAndIntentsReplayAfterReloadButNotificationActionsDoNot() {
        val queue = SystemActionQueue()
        val delivered = ArrayList<String>()

        try {
            queue.setDeliveryHandler { delivered.add(it.id) }
            queue.markWebReady()

            queue.enqueueIntent(PendingAppIntent(id = "done", kind = EnsoAppIntentKind.NEW_CHAT))
            queue.enqueueIntent(PendingAppIntent(id = "lost-intent", kind = EnsoAppIntentKind.OPEN_SECRETARY))
            queue.enqueueShareHandoff(
                PendingShareHandoff(id = "lost-share", shareId = "sh-1", text = "hello")
            )
            queue.enqueueNotificationAction(
                NativeNotificationActionPayload(
                    id = "allow-1",
                    action = NativeNotificationActionKind.ALLOW,
                    sessionId = "s-1",
                    kind = PushNotificationKind.APPROVAL,
                    actionId = "apr-1",
                )
            )
            queue.acknowledge("done", ok = true)
            delivered.clear()

            queue.markWebUnloaded()
            queue.markWebReady()
            assertEquals(listOf("lost-intent", "lost-share"), delivered)

            queue.acknowledge("lost-intent", ok = true)
            queue.acknowledge("lost-share", ok = true)
            delivered.clear()
            queue.markWebUnloaded()
            queue.markWebReady()
            assertTrue(delivered.isEmpty())
        } finally {
            queue.shutdown()
        }
    }

    @Test
    fun notificationExecutableGuardsAndWireJsonMatchFrontendContract() {
        assertTrue(
            NativeNotificationActionPayload(
                action = NativeNotificationActionKind.ALLOW,
                sessionId = "s1",
                kind = PushNotificationKind.APPROVAL,
                actionId = "apr-1",
            ).isExecutable
        )
        assertFalse(
            NativeNotificationActionPayload(
                action = NativeNotificationActionKind.ALLOW,
                sessionId = "s1",
                kind = PushNotificationKind.APPROVAL,
                actionId = null,
            ).isExecutable
        )
        assertFalse(
            NativeNotificationActionPayload(
                action = NativeNotificationActionKind.DENY,
                sessionId = "s1",
                kind = PushNotificationKind.ASK,
                actionId = "ask-1",
            ).isExecutable
        )
        assertTrue(
            NativeNotificationActionPayload(
                action = NativeNotificationActionKind.REPLY,
                sessionId = "s1",
                kind = PushNotificationKind.ASK,
                actionId = "ask-1",
                text = "选 A",
            ).isExecutable
        )
        assertFalse(
            NativeNotificationActionPayload(
                action = NativeNotificationActionKind.REPLY,
                sessionId = "s1",
                kind = PushNotificationKind.ASK,
                actionId = null,
                text = "选 A",
            ).isExecutable
        )
        assertTrue(
            NativeNotificationActionPayload(
                action = NativeNotificationActionKind.REPLY,
                sessionId = "s1",
                kind = PushNotificationKind.TURN_END,
                text = "继续",
            ).isExecutable
        )
        assertFalse(
            NativeNotificationActionPayload(
                action = NativeNotificationActionKind.REPLY,
                sessionId = "s1",
                kind = PushNotificationKind.TURN_END,
                text = "   ",
            ).isExecutable
        )

        // Both hyphenated "turn-end" (localNotify API) and "turn_end" normalize to wire "turn_end"
        assertEquals(PushNotificationKind.TURN_END, PushNotificationKind.fromRaw("turn-end"))
        assertEquals(PushNotificationKind.TURN_END, PushNotificationKind.fromRaw("turn_end"))

        val notifWire = JSONObject(
            NativeSystemAction.NotificationAction(
                NativeNotificationActionPayload(
                    id = "na-1",
                    action = NativeNotificationActionKind.REPLY,
                    sessionId = "sess-42",
                    kind = PushNotificationKind.TURN_END,
                    text = "继续执行",
                    createdAt = 1_700_000_000_000L,
                )
            ).toWireJsonString()
        )
        assertEquals("notification-action", notifWire.getString("type"))
        assertEquals("reply", notifWire.getString("action"))
        assertEquals("sess-42", notifWire.getString("sessionId"))
        assertEquals("turn_end", notifWire.getString("kind"))
        assertEquals("继续执行", notifWire.getString("text"))

        // Deep link never honors autoSend=true
        val parsedIntent = PendingAppIntent.fromDeepLinkUrl("enso://intent?kind=send-message&text=hi&autoSend=true")
        assertNotNull(parsedIntent)
        assertFalse(parsedIntent!!.autoSend)
        assertEquals("hi", parsedIntent.cleanText)
        assertNull(PendingAppIntent.fromDeepLinkUrl("enso://intent?kind=send-message"))
    }

    @Test
    fun shareHandoffParsingBuildsLocalShareUrlAndRejectsPathTraversal() {
        val rawItemJson = """
            {
              "id": "share-99",
              "text": "看看报错",
              "urls": ["https://example.com/a"],
              "attachments": [
                {"fileName": "shot.png", "mimeType": "image/png", "byteSize": 1024, "isImage": true},
                {"fileName": "evil.txt", "mimeType": "text/plain", "byteSize": 10, "url": "/__enso-share/../secret"}
              ],
              "createdAt": 1700000000000
            }
        """.trimIndent()

        val handoff = PendingShareHandoff.fromItemJson(rawItemJson)
        assertNotNull(handoff)
        assertEquals("share-99", handoff!!.shareId)
        assertEquals("看看报错", handoff.cleanText)
        assertEquals(listOf("https://example.com/a"), handoff.urls)
        assertEquals(1, handoff.attachments.size)
        assertEquals("/__enso-share/share-99/shot.png", handoff.attachments[0].url)

        val wire = JSONObject(NativeSystemAction.ShareHandoff(handoff).toWireJsonString())
        assertEquals("share-handoff", wire.getString("type"))
        assertEquals("share-99", wire.getString("shareId"))
        assertEquals(1, wire.getJSONArray("attachments").length())

        assertNull(PendingShareHandoff.fromItemJson("""{"id":"../escape","text":"bad"}"""))
        assertNull(PendingShareHandoff.fromItemJson("""{"id":"empty-1","text":"   ","urls":[],"attachments":[]}"""))
    }
}
