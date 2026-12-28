package com.ensocode.app.net

import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class QuicFrameCodecTest {
    @Test
    fun streamKindBytesAndAlpnMatchRelayGoAndIos() {
        assertEquals("enso-pair/1", QuicFrameCodec.ALPN)
        assertEquals(1_048_576, QuicFrameCodec.MAX_FRAME_BYTES)
        assertEquals(0x00.toByte(), EnsoQuicStreamKind.CONTROL.byte)
        assertEquals(0x01.toByte(), EnsoQuicStreamKind.CTRL.byte)
        assertEquals(0x02.toByte(), EnsoQuicStreamKind.BULK.byte)
        assertEquals(EnsoQuicStreamKind.CONTROL, EnsoQuicStreamKind.fromByte(0x00))
        assertEquals(EnsoQuicStreamKind.CTRL, EnsoQuicStreamKind.fromByte(0x01))
        assertEquals(EnsoQuicStreamKind.BULK, EnsoQuicStreamKind.fromByte(0x02))
        assertNull(EnsoQuicStreamKind.fromByte(0x03))
        assertEquals(EnsoQuicLane.BULK, EnsoQuicLane.fromWire("bulk"))
        assertEquals(EnsoQuicLane.CTRL, EnsoQuicLane.fromWire("ctrl"))
        assertEquals(EnsoQuicLane.CTRL, EnsoQuicLane.fromWire("unknown"))
    }

    @Test
    fun encodeAndDecodeFrameRoundTripAndBigEndianHeader() {
        val payload = "hello enso quic 🚀".toByteArray(Charsets.UTF_8)
        val encoded = QuicFrameCodec.encodeFrame(payload)
        assertEquals(4 + payload.size, encoded.size)
        assertEquals(0.toByte(), encoded[0])
        assertEquals(0.toByte(), encoded[1])
        assertEquals(0.toByte(), encoded[2])
        assertEquals(payload.size.toByte(), encoded[3])
        assertEquals(payload.size, QuicFrameCodec.decodeLengthPrefix(encoded))

        val decoded = QuicFrameCodec.readFrame(ByteArrayInputStream(encoded))
        assertArrayEquals(payload, decoded)
    }

    @Test
    fun emptyFrameAndMaxSizeFrameRoundTrip() {
        val emptyEncoded = QuicFrameCodec.encodeFrame(ByteArray(0))
        assertArrayEquals(byteArrayOf(0, 0, 0, 0), emptyEncoded)
        assertArrayEquals(ByteArray(0), QuicFrameCodec.readFrame(ByteArrayInputStream(emptyEncoded)))

        val maxPayload = ByteArray(QuicFrameCodec.MAX_FRAME_BYTES) { (it and 0xFF).toByte() }
        val maxEncoded = QuicFrameCodec.encodeFrame(maxPayload)
        assertEquals(0x00.toByte(), maxEncoded[0])
        assertEquals(0x10.toByte(), maxEncoded[1])
        assertEquals(0x00.toByte(), maxEncoded[2])
        assertEquals(0x00.toByte(), maxEncoded[3])
        assertArrayEquals(maxPayload, QuicFrameCodec.readFrame(ByteArrayInputStream(maxEncoded)))
    }

    @Test
    fun rejectsOversizedAndUnsignedHighBitAndShortHeaders() {
        try {
            QuicFrameCodec.encodeFrame(ByteArray(QuicFrameCodec.MAX_FRAME_BYTES + 1))
            fail("Expected FrameTooLargeException")
        } catch (e: QuicCodecException.FrameTooLargeException) {
            assertEquals(QuicFrameCodec.MAX_FRAME_BYTES + 1L, e.length)
        }

        // 0x00100001 = 1_048_577
        try {
            QuicFrameCodec.decodeLengthPrefix(byteArrayOf(0x00, 0x10, 0x00, 0x01))
            fail("Expected FrameTooLargeException")
        } catch (e: QuicCodecException.FrameTooLargeException) {
            assertEquals(1_048_577L, e.length)
        }

        // 0x80000000 = 2_147_483_648 (must NOT wrap to negative int!)
        try {
            QuicFrameCodec.decodeLengthPrefix(byteArrayOf(0x80.toByte(), 0x00, 0x00, 0x00))
            fail("Expected FrameTooLargeException for high-bit length")
        } catch (e: QuicCodecException.FrameTooLargeException) {
            assertEquals(0x80000000L, e.length)
        }

        try {
            QuicFrameCodec.decodeLengthPrefix(byteArrayOf(0x00, 0x01, 0x02))
            fail("Expected InvalidHeaderException")
        } catch (e: QuicCodecException.InvalidHeaderException) {
            assertEquals(3, e.length)
        }
    }

    @Test
    fun helloJsonAndControlStreamWireFormatMatchRelayGo() {
        val hello = EnsoQuicHello(
            pairId = "pair-123",
            role = "guest",
            token = "tok-secret",
            relayEpoch = "epoch-7",
            sinceRelaySeq = 42L,
        )
        val jsonStr = hello.toJsonString()
        val obj = JSONObject(jsonStr)
        assertEquals("pair-123", obj.getString("pairId"))
        assertEquals("guest", obj.getString("role"))
        assertEquals("tok-secret", obj.getString("token"))
        assertEquals("epoch-7", obj.getString("relayEpoch"))
        assertEquals(42L, obj.getLong("sinceRelaySeq"))
        assertEquals(hello, EnsoQuicHello.fromJsonString(jsonStr))

        val minimal = EnsoQuicHello(pairId = "p1", role = "host", token = "t1")
        val minObj = JSONObject(minimal.toJsonString())
        assertTrue(!minObj.has("relayEpoch"))
        assertTrue(!minObj.has("sinceRelaySeq"))
        assertEquals(minimal, EnsoQuicHello.fromJsonString(minimal.toJsonString()))

        val wire = QuicFrameCodec.encodeControlHeaderAndHello(hello)
        assertEquals(EnsoQuicStreamKind.CONTROL.byte, wire[0])
        val frameInput = ByteArrayInputStream(wire, 1, wire.size - 1)
        val decodedPayload = QuicFrameCodec.readFrame(frameInput)!!
        assertEquals(hello, EnsoQuicHello.fromJsonString(String(decodedPayload, Charsets.UTF_8)))
    }

    @Test
    fun partialChunkedReadsAndEofHandling() {
        val out = ByteArrayOutputStream()
        val f1 = byteArrayOf(1, 2, 3, 4, 5)
        val f2 = "second-frame".toByteArray(Charsets.UTF_8)
        QuicFrameCodec.writeFrame(out, f1)
        QuicFrameCodec.writeFrame(out, f2)

        val trickle = object : InputStream() {
            private val data = out.toByteArray()
            private var pos = 0
            override fun read(): Int = if (pos < data.size) data[pos++].toInt() and 0xFF else -1
            override fun read(b: ByteArray, off: Int, len: Int): Int {
                if (pos >= data.size) return -1
                val chunk = minOf(2, len, data.size - pos)
                System.arraycopy(data, pos, b, off, chunk)
                pos += chunk
                return chunk
            }
        }

        assertArrayEquals(f1, QuicFrameCodec.readFrame(trickle))
        assertArrayEquals(f2, QuicFrameCodec.readFrame(trickle))
        assertNull(QuicFrameCodec.readFrame(trickle))

        // Truncated header (2/4 bytes)
        try {
            QuicFrameCodec.readFrame(ByteArrayInputStream(byteArrayOf(0x00, 0x00)))
            fail("Expected UnexpectedEofException on truncated header")
        } catch (_: QuicCodecException.UnexpectedEofException) {
            // expected
        }

        // Truncated body (claims 10 bytes, only 3 present)
        try {
            QuicFrameCodec.readFrame(ByteArrayInputStream(byteArrayOf(0, 0, 0, 10, 1, 2, 3)))
            fail("Expected UnexpectedEofException on truncated body")
        } catch (_: QuicCodecException.UnexpectedEofException) {
            // expected
        }
    }

    @Test
    fun base64CodecAndBinaryFrameBatcherThresholdsAndFifoFlush() {
        for (len in listOf(0, 1, 2, 3, 4, 17, 255)) {
            val raw = ByteArray(len) { (it * 31 + 7).toByte() }
            val b64 = Base64Codec.encode(raw)
            assertArrayEquals("len=$len", raw, Base64Codec.decode(b64))
        }

        val delivered = ArrayList<Pair<String, List<String>>>()
        val latch = CountDownLatch(1)
        val batcher = BinaryFrameBatcher(
            onBatch = { id, frames ->
                synchronized(delivered) { delivered.add(id to frames) }
                if (frames.size == 16) latch.countDown()
            },
            maxFrames = 16,
            maxChars = 256 * 1024,
            windowMs = 200L,
        )
        try {
            // 16 frames triggers immediate flush without waiting for windowMs
            for (i in 1..16) {
                batcher.enqueue("q-1", "f$i")
            }
            assertTrue(latch.await(1, TimeUnit.SECONDS))
            assertEquals(1, delivered.size)
            assertEquals(16, delivered[0].second.size)

            // Explicit flush drains pending frames synchronously before text/close
            batcher.enqueue("q-1", "tail-1")
            batcher.enqueue("q-1", "tail-2")
            batcher.flush("q-1")
            assertEquals(2, delivered.size)
            assertEquals(listOf("tail-1", "tail-2"), delivered[1].second)
        } finally {
            batcher.shutdown()
        }
    }

    @Test
    fun quicRelayConnectionRejectsInvalidPortAndClassifiesErrors() {
        val closeCodes = ArrayList<Pair<Int, String>>()
        val conn = QuicRelayConnection(
            config = EnsoQuicConfig(
                id = "q-bad-port",
                host = "relay.example.com",
                port = 0,
                hello = EnsoQuicHello(pairId = "p1", role = "guest", token = "t1"),
            ),
            listener = object : QuicRelayConnectionListener {
                override fun onQuicOpen(id: String) {}
                override fun onQuicControl(id: String, text: String) {}
                override fun onQuicBinary(id: String, data: ByteArray, lane: EnsoQuicLane) {}
                override fun onQuicClose(id: String, code: Int, reason: String) {
                    closeCodes.add(code to reason)
                }
            },
        )
        conn.start()
        assertEquals(listOf(1006 to "invalid-port"), closeCodes)

        val timeoutDial = QuicRelayConnection.classifyThrowable(
            stage = "quic-failed",
            error = java.net.SocketTimeoutException("timed out"),
            opened = false,
        )
        assertTrue(timeoutDial.contains("cause=handshake"))

        val timeoutLive = QuicRelayConnection.classifyThrowable(
            stage = "read-body",
            error = java.net.SocketTimeoutException("stalled"),
            opened = true,
        )
        assertTrue(timeoutLive.contains("cause=stalled"))

        val dnsFail = QuicRelayConnection.classifyThrowable(
            stage = "quic-failed",
            error = java.net.UnknownHostException("no dns"),
            opened = false,
        )
        assertTrue(dnsFail.contains("cause=network-change"))
    }
}
