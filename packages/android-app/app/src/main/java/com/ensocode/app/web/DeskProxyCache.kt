package com.ensocode.app.web

import java.io.File
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicInteger

data class DeskProxyAsset(
    val status: Int,
    val mime: String,
    val body: ByteArray,
)

/**
 * Pure SHA-256 disk LRU cache and Desk tunnel path parser.
 * Mirrors `packages/ios-app/Sources/EnsoCore/LocalWebServer.swift` path routing,
 * fingerprinted cross-version asset reuse, and 150MB LRU quota.
 */
class DeskProxyCache(
    private val cacheRoot: File,
    private val maxCacheBytes: Long = DEFAULT_MAX_CACHE_BYTES,
) {
    private val writesSincePrune = AtomicInteger(0)

    init {
        if (!cacheRoot.exists()) {
            cacheRoot.mkdirs()
        }
    }

    fun get(key: String, nowMs: Long = System.currentTimeMillis()): DeskProxyAsset? {
        val dataFile = cacheFileFor(key)
        val metaFile = metaFileFor(dataFile)
        if (!dataFile.isFile || !metaFile.isFile) return null
        return try {
            val bytes = dataFile.readBytes()
            val mime = metaFile.readText(StandardCharsets.UTF_8).trim().ifEmpty { "application/octet-stream" }
            dataFile.setLastModified(nowMs)
            DeskProxyAsset(status = 200, mime = mime, body = bytes)
        } catch (_: Throwable) {
            null
        }
    }

    fun put(key: String, mime: String, body: ByteArray, nowMs: Long = System.currentTimeMillis()) {
        if (body.isEmpty()) return
        if (!cacheRoot.exists()) cacheRoot.mkdirs()
        val dataFile = cacheFileFor(key)
        val metaFile = metaFileFor(dataFile)
        val tmpData = File(cacheRoot, "${dataFile.name}.tmp")
        val tmpMeta = File(cacheRoot, "${metaFile.name}.tmp")
        try {
            tmpData.writeBytes(body)
            tmpData.setLastModified(nowMs)
            if (!tmpData.renameTo(dataFile)) {
                dataFile.writeBytes(body)
                dataFile.setLastModified(nowMs)
                tmpData.delete()
            }
            tmpMeta.writeText(mime, StandardCharsets.UTF_8)
            if (!tmpMeta.renameTo(metaFile)) {
                metaFile.writeText(mime, StandardCharsets.UTF_8)
                tmpMeta.delete()
            }
        } catch (_: Throwable) {
            tmpData.delete()
            tmpMeta.delete()
            return
        }
        if (maxCacheBytes > 0 && writesSincePrune.incrementAndGet() >= PRUNE_EVERY_N_WRITES) {
            writesSincePrune.set(0)
            pruneSync()
        }
    }

    @Synchronized
    fun pruneSync() {
        if (maxCacheBytes <= 0) return
        val files = cacheRoot.listFiles() ?: return
        data class Entry(val file: File, val size: Long, val mtime: Long)

        val entries = ArrayList<Entry>()
        var total = 0L
        for (file in files) {
            if (!file.isFile) continue
            val name = file.name
            if (name.endsWith(".mime") || name.endsWith(".tmp")) continue
            val size = file.length()
            total += size
            entries.add(Entry(file, size, file.lastModified()))
        }
        if (total <= maxCacheBytes) return
        entries.sortBy { it.mtime }
        for (entry in entries) {
            if (total <= maxCacheBytes) break
            entry.file.delete()
            metaFileFor(entry.file).delete()
            total -= entry.size
        }
    }

    private fun cacheFileFor(key: String): File {
        val digest = MessageDigest.getInstance("SHA-256")
            .digest(key.toByteArray(StandardCharsets.UTF_8))
        val hex = buildString(digest.size * 2) {
            for (b in digest) {
                val v = b.toInt() and 0xFF
                append(HEX_CHARS[v ushr 4])
                append(HEX_CHARS[v and 0x0F])
            }
        }
        return File(cacheRoot, hex)
    }

    private fun metaFileFor(dataFile: File): File = File(dataFile.parentFile, "${dataFile.name}.mime")

    companion object {
        const val DEFAULT_MAX_CACHE_BYTES: Long = 150L * 1024L * 1024L
        private const val PRUNE_EVERY_N_WRITES = 16
        private val HEX_CHARS = "0123456789abcdef".toCharArray()

        /**
         * Maps `/desk/li/<pairId>/<rest>` -> `li/<rest>` and `/desk/r/<pairId>/<version>/<rest>` -> `r/<rest>`.
         * Returns null for `/desk` or `/desk.html` shell routes so they serve static assets.
         */
        fun extractDeskTunnelPath(path: String): String? {
            val trimmed = path.removePrefix("/")
            if (!trimmed.startsWith("desk/")) return null
            val sub = trimmed.removePrefix("desk/")
            if (sub.startsWith("li/")) {
                val parts = sub.split("/", limit = 3)
                if (parts.size != 3 || parts[1].isEmpty() || parts[2].isEmpty()) return null
                return "li/${parts[2]}"
            }
            if (sub.startsWith("r/")) {
                val parts = sub.split("/", limit = 4)
                if (parts.size != 4 || parts[1].isEmpty() || parts[2].isEmpty()) return null
                val rest = parts[3].ifEmpty { "index.html" }
                return "r/$rest"
            }
            return null
        }

        /**
         * Identifies fingerprinted bundle assets `r/assets/<name>-<hash8+>.<ext>` for cross-version cache reuse.
         */
        fun extractFingerprintedAssetKey(tunnelPath: String): String? {
            if (!tunnelPath.startsWith("r/assets/")) return null
            val file = tunnelPath.removePrefix("r/assets/")
            if (file.isEmpty() || file.contains("/") || file.contains("..")) return null
            val dot = file.lastIndexOf('.')
            if (dot <= 0 || dot == file.length - 1) return null
            val ext = file.substring(dot + 1)
            if (ext.isEmpty() || !ext.all { it in 'a'..'z' || it in '0'..'9' }) return null
            val stem = file.substring(0, dot)
            val dash = stem.lastIndexOf('-')
            if (dash < 0) return null
            val hash = stem.substring(dash + 1)
            if (hash.length < 8 || !hash.all { it in 'a'..'z' || it in 'A'..'Z' || it in '0'..'9' || it == '_' || it == '-' }) {
                return null
            }
            return "fp/assets/$file"
        }

        fun mimeTypeForExtension(ext: String): String = when (ext.lowercase()) {
            "html", "htm" -> "text/html"
            "js", "mjs" -> "application/javascript"
            "css" -> "text/css"
            "json" -> "application/json"
            "webmanifest" -> "application/manifest+json"
            "svg" -> "image/svg+xml"
            "png" -> "image/png"
            "jpg", "jpeg" -> "image/jpeg"
            "webp" -> "image/webp"
            "gif" -> "image/gif"
            "woff2" -> "font/woff2"
            "woff" -> "font/woff"
            "ttf" -> "font/ttf"
            "wasm" -> "application/wasm"
            "ico" -> "image/x-icon"
            "txt" -> "text/plain"
            "pdf" -> "application/pdf"
            else -> "application/octet-stream"
        }
    }
}
