package com.ensocode.app.net

/**
 * Pure JVM & Android API-level-independent RFC 4648 Base64 codec (no line wraps).
 * Avoids `android.util.Base64` stubs in pure JVM JUnit tests and `java.util.Base64` API 26 gates.
 */
object Base64Codec {
    private val ENCODE_TABLE = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".toCharArray()
    private val DECODE_TABLE = IntArray(128) { -1 }.apply {
        for (i in ENCODE_TABLE.indices) {
            this[ENCODE_TABLE[i].code] = i
        }
    }

    fun encode(bytes: ByteArray): String {
        if (bytes.isEmpty()) return ""
        val out = CharArray(((bytes.size + 2) / 3) * 4)
        var i = 0
        var o = 0
        val len = bytes.size
        while (i < len) {
            val b0 = bytes[i++].toInt() and 0xFF
            val hasB1 = i < len
            val b1 = if (hasB1) bytes[i++].toInt() and 0xFF else 0
            val hasB2 = i < len
            val b2 = if (hasB2) bytes[i++].toInt() and 0xFF else 0

            val triple = (b0 shl 16) or (b1 shl 8) or b2
            out[o++] = ENCODE_TABLE[(triple ushr 18) and 0x3F]
            out[o++] = ENCODE_TABLE[(triple ushr 12) and 0x3F]
            out[o++] = if (hasB1) ENCODE_TABLE[(triple ushr 6) and 0x3F] else '='
            out[o++] = if (hasB2) ENCODE_TABLE[triple and 0x3F] else '='
        }
        return String(out)
    }

    fun decode(input: String): ByteArray {
        val cleaned = input.filter { !it.isWhitespace() }
        if (cleaned.isEmpty()) return ByteArray(0)
        val out = ByteArray((cleaned.length / 4) * 3)
        var outLen = 0
        var i = 0
        while (i + 3 < cleaned.length) {
            val c0 = decodeChar(cleaned[i])
            val c1 = decodeChar(cleaned[i + 1])
            val p2 = cleaned[i + 2] == '='
            val p3 = cleaned[i + 3] == '='
            val c2 = if (p2) 0 else decodeChar(cleaned[i + 2])
            val c3 = if (p3) 0 else decodeChar(cleaned[i + 3])
            if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) {
                throw IllegalArgumentException("Invalid base64 character")
            }
            val triple = (c0 shl 18) or (c1 shl 12) or (c2 shl 6) or c3
            out[outLen++] = ((triple ushr 16) and 0xFF).toByte()
            if (!p2) out[outLen++] = ((triple ushr 8) and 0xFF).toByte()
            if (!p3) out[outLen++] = (triple and 0xFF).toByte()
            i += 4
        }
        return if (outLen == out.size) out else out.copyOf(outLen)
    }

    private fun decodeChar(c: Char): Int {
        val code = c.code
        return if (code < DECODE_TABLE.size) DECODE_TABLE[code] else -1
    }
}
