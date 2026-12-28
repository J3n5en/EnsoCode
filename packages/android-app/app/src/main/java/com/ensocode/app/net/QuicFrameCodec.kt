package com.ensocode.app.net

import org.json.JSONObject
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream

/**
 * EnsoCode QUIC (`enso-pair/1`) stream kind header byte.
 * Byte-for-byte compatible with `packages/relay-go/quic.go` and `QuicFrameCodec.swift`.
 */
enum class EnsoQuicStreamKind(val byte: Byte) {
    CONTROL(0x00),
    CTRL(0x01),
    BULK(0x02);

    companion object {
        fun fromByte(value: Byte): EnsoQuicStreamKind? = entries.firstOrNull { it.byte == value }
    }
}

enum class EnsoQuicLane(val wireName: String) {
    CTRL("ctrl"),
    BULK("bulk");

    companion object {
        fun fromWire(value: String): EnsoQuicLane = if (value == BULK.wireName) BULK else CTRL
    }
}

data class EnsoQuicHello(
    val pairId: String,
    val role: String,
    val token: String,
    val relayEpoch: String? = null,
    val sinceRelaySeq: Long? = null,
) {
    fun toJsonString(): String {
        val obj = JSONObject()
        obj.put("pairId", pairId)
        obj.put("role", role)
        obj.put("token", token)
        if (!relayEpoch.isNullOrEmpty()) {
            obj.put("relayEpoch", relayEpoch)
        }
        if (sinceRelaySeq != null && sinceRelaySeq >= 0L) {
            obj.put("sinceRelaySeq", sinceRelaySeq)
        }
        return obj.toString()
    }

    fun toJsonBytes(): ByteArray = toJsonString().toByteArray(Charsets.UTF_8)

    companion object {
        fun fromJsonString(json: String): EnsoQuicHello {
            val obj = JSONObject(json)
            val pairId = obj.getString("pairId")
            val role = obj.getString("role")
            val token = obj.getString("token")
            val relayEpoch = if (obj.has("relayEpoch") && !obj.isNull("relayEpoch")) {
                obj.getString("relayEpoch")
            } else {
                null
            }
            val sinceRelaySeq = if (obj.has("sinceRelaySeq") && !obj.isNull("sinceRelaySeq")) {
                obj.getLong("sinceRelaySeq")
            } else {
                null
            }
            return EnsoQuicHello(
                pairId = pairId,
                role = role,
                token = token,
                relayEpoch = relayEpoch,
                sinceRelaySeq = sinceRelaySeq,
            )
        }
    }
}

sealed class QuicCodecException(message: String) : IOException(message) {
    class FrameTooLargeException(val length: Long) :
        QuicCodecException("Frame length $length exceeds max ${QuicFrameCodec.MAX_FRAME_BYTES}")

    class InvalidHeaderException(val length: Int) :
        QuicCodecException("Frame header must be at least 4 bytes, got $length")

    class UnexpectedEofException(message: String) : QuicCodecException(message)
}

/**
 * 4-byte big-endian unsigned length-prefixed framing with 1 MiB ceiling,
 * matching `packages/relay-go/quic.go` (`writeQuicFrame` / `readQuicFrame`)
 * and `packages/ios-app/Sources/EnsoCore/QuicFrameCodec.swift`.
 */
object QuicFrameCodec {
    const val ALPN = "enso-pair/1"
    const val MAX_FRAME_BYTES = 1_048_576
    const val BULK_THRESHOLD_BYTES = 16 * 1024

    @Throws(QuicCodecException::class)
    fun encodeFrame(payload: ByteArray): ByteArray {
        if (payload.size > MAX_FRAME_BYTES) {
            throw QuicCodecException.FrameTooLargeException(payload.size.toLong())
        }
        val length = payload.size
        val out = ByteArray(4 + length)
        out[0] = ((length ushr 24) and 0xFF).toByte()
        out[1] = ((length ushr 16) and 0xFF).toByte()
        out[2] = ((length ushr 8) and 0xFF).toByte()
        out[3] = (length and 0xFF).toByte()
        if (length > 0) {
            System.arraycopy(payload, 0, out, 4, length)
        }
        return out
    }

    @Throws(QuicCodecException::class)
    fun decodeLengthPrefix(header: ByteArray, offset: Int = 0): Int {
        val available = header.size - offset
        if (offset < 0 || available < 4) {
            throw QuicCodecException.InvalidHeaderException(available.coerceAtLeast(0))
        }
        val b0 = (header[offset].toInt() and 0xFF).toLong() shl 24
        val b1 = (header[offset + 1].toInt() and 0xFF).toLong() shl 16
        val b2 = (header[offset + 2].toInt() and 0xFF).toLong() shl 8
        val b3 = (header[offset + 3].toInt() and 0xFF).toLong()
        val length = b0 or b1 or b2 or b3
        if (length > MAX_FRAME_BYTES.toLong()) {
            throw QuicCodecException.FrameTooLargeException(length)
        }
        return length.toInt()
    }

    @Throws(QuicCodecException::class)
    fun encodeControlHeaderAndHello(hello: EnsoQuicHello): ByteArray {
        val framed = encodeFrame(hello.toJsonBytes())
        val combined = ByteArray(1 + framed.size)
        combined[0] = EnsoQuicStreamKind.CONTROL.byte
        System.arraycopy(framed, 0, combined, 1, framed.size)
        return combined
    }

    @Throws(IOException::class)
    fun writeFrame(output: OutputStream, payload: ByteArray) {
        val framed = encodeFrame(payload)
        output.write(framed)
        output.flush()
    }

    /**
     * Reads one length-prefixed frame from [input], handling arbitrarily chunked reads.
     * Returns `null` on clean EOF at a frame boundary; throws [QuicCodecException.UnexpectedEofException]
     * if EOF occurs mid-header or mid-body.
     */
    @Throws(IOException::class)
    fun readFrame(input: InputStream): ByteArray? {
        val header = ByteArray(4)
        var hdrRead = 0
        while (hdrRead < 4) {
            val n = input.read(header, hdrRead, 4 - hdrRead)
            if (n < 0) {
                if (hdrRead == 0) return null
                throw QuicCodecException.UnexpectedEofException("EOF after $hdrRead/4 header bytes")
            }
            if (n == 0) continue
            hdrRead += n
        }
        val payloadLen = decodeLengthPrefix(header, 0)
        if (payloadLen == 0) {
            return ByteArray(0)
        }
        val body = ByteArray(payloadLen)
        var bodyRead = 0
        while (bodyRead < payloadLen) {
            val n = input.read(body, bodyRead, payloadLen - bodyRead)
            if (n < 0) {
                throw QuicCodecException.UnexpectedEofException(
                    "EOF after $bodyRead/$payloadLen body bytes"
                )
            }
            if (n == 0) continue
            bodyRead += n
        }
        return body
    }
}
