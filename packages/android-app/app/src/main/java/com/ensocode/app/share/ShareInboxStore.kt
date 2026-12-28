package com.ensocode.app.share

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.URLDecoder
import java.nio.charset.StandardCharsets
import java.util.UUID

data class ShareInboxFileInput(
    val fileName: String,
    val mimeType: String,
    val data: ByteArray,
)

data class ShareInboxAttachment(
    val id: String,
    val fileName: String,
    val mimeType: String,
    val byteSize: Int,
    val isImage: Boolean,
)

data class ShareInboxItem(
    val id: String,
    val text: String?,
    val urls: List<String>,
    val attachments: List<ShareInboxAttachment>,
    val createdAt: Long,
)

class ShareInboxException(val code: String, message: String) : IllegalArgumentException(message)

/**
 * Private disk inbox for incoming Android Share intents (`ACTION_SEND` / `ACTION_SEND_MULTIPLE`).
 * Mirrors `packages/ios-app/Sources/EnsoCore/ShareInbox.swift` routes and limits.
 */
class ShareInboxStore(
    baseDirectory: File,
    private val maxAttachmentBytes: Int = MAX_ATTACHMENT_BYTES,
    private val maxTotalBytes: Int = MAX_TOTAL_BYTES,
    private val maxItems: Int = MAX_ITEMS,
) {
    private val rootDir = File(baseDirectory, DIRECTORY_NAME)

    fun save(
        text: String? = null,
        urls: List<String> = emptyList(),
        files: List<ShareInboxFileInput> = emptyList(),
        id: String = UUID.randomUUID().toString().lowercase(),
        nowMs: Long = System.currentTimeMillis(),
    ): ShareInboxItem {
        if (!isValidItemId(id)) {
            throw ShareInboxException("invalid-item-id", "Invalid share item id: $id")
        }
        pruneStale(nowMs)
        if (files.size > MAX_ATTACHMENTS) {
            throw ShareInboxException("too-many-attachments", "Too many attachments: ${files.size}")
        }

        val cleanText = text?.trim()?.takeIf { it.isNotEmpty() }?.let { truncateUtf8(it, MAX_TEXT_BYTES) }
        val cleanUrls = LinkedHashSet<String>()
        for (raw in urls) {
            val trimmed = raw.trim()
            if (trimmed.isNotEmpty()) {
                cleanUrls.add(trimmed)
                if (cleanUrls.size >= MAX_URLS) break
            }
        }

        var totalBytes = (cleanText?.toByteArray(StandardCharsets.UTF_8)?.size ?: 0) +
            cleanUrls.sumOf { it.toByteArray(StandardCharsets.UTF_8).size }
        for (file in files) {
            if (file.data.size > maxAttachmentBytes) {
                throw ShareInboxException("file-too-large", "Attachment exceeds max bytes: ${file.data.size}")
            }
            totalBytes += file.data.size
            if (totalBytes > maxTotalBytes) {
                throw ShareInboxException("total-size-exceeded", "Share payload exceeds total bytes: $totalBytes")
            }
        }

        if (cleanText == null && cleanUrls.isEmpty() && files.isEmpty()) {
            throw ShareInboxException("empty-payload", "Empty share payload")
        }

        val itemDir = File(rootDir, id)
        val filesDir = File(itemDir, FILES_DIR_NAME)
        if (!filesDir.exists() && !filesDir.mkdirs()) {
            throw IllegalStateException("Failed to create share directory: ${filesDir.absolutePath}")
        }

        val usedNames = HashSet<String>()
        val savedAttachments = ArrayList<ShareInboxAttachment>(files.size)
        files.forEachIndexed { idx, file ->
            val mime = file.mimeType.trim().ifEmpty { "application/octet-stream" }
            var safeName = sanitizeFileName(file.fileName, idx + 1, mime)
            if (usedNames.contains(safeName)) {
                val dot = safeName.lastIndexOf('.')
                val stem = if (dot > 0) safeName.substring(0, dot) else safeName
                val ext = if (dot > 0) safeName.substring(dot + 1) else ""
                var suffix = 2
                while (usedNames.contains(safeName)) {
                    safeName = if (ext.isEmpty()) "$stem-$suffix" else "$stem-$suffix.$ext"
                    suffix += 1
                }
            }
            usedNames.add(safeName)
            File(filesDir, safeName).writeBytes(file.data)
            savedAttachments.add(
                ShareInboxAttachment(
                    id = "att-${idx + 1}",
                    fileName = safeName,
                    mimeType = mime,
                    byteSize = file.data.size,
                    isImage = isImageMimeType(mime),
                )
            )
        }

        val item = ShareInboxItem(
            id = id,
            text = cleanText,
            urls = cleanUrls.toList(),
            attachments = savedAttachments,
            createdAt = nowMs,
        )
        val manifestFile = File(itemDir, MANIFEST_FILE_NAME)
        manifestFile.writeText(encodeManifest(item), StandardCharsets.UTF_8)
        itemDir.setLastModified(nowMs)
        enforceItemCap()
        return item
    }

    fun load(id: String): ShareInboxItem? {
        if (!isValidItemId(id)) return null
        val manifestFile = File(File(rootDir, id), MANIFEST_FILE_NAME)
        if (!manifestFile.isFile) return null
        return try {
            decodeManifest(manifestFile.readText(StandardCharsets.UTF_8))
        } catch (_: Throwable) {
            null
        }
    }

    fun attachmentFile(itemId: String, fileName: String): File? {
        if (!isValidItemId(itemId) || !isValidFileName(fileName)) return null
        val file = File(File(File(rootDir, itemId), FILES_DIR_NAME), fileName)
        return if (file.isFile) file else null
    }

    fun loadAttachmentData(itemId: String, fileName: String): ByteArray? {
        return try {
            attachmentFile(itemId, fileName)?.readBytes()
        } catch (_: Throwable) {
            null
        }
    }

    fun remove(id: String) {
        if (!isValidItemId(id)) return
        File(rootDir, id).deleteRecursively()
    }

    fun listItemIds(): List<String> {
        val children = rootDir.listFiles() ?: return emptyList()
        return children
            .filter { it.isDirectory && isValidItemId(it.name) }
            .map { it.name }
            .sorted()
    }

    fun pruneStale(nowMs: Long = System.currentTimeMillis(), maxAgeMs: Long = DEFAULT_STALE_AGE_MS) {
        val children = rootDir.listFiles() ?: return
        val cutoff = nowMs - maxAgeMs
        for (dir in children) {
            if (!dir.isDirectory) continue
            val item = load(dir.name)
            if (item != null) {
                if (item.createdAt < cutoff) dir.deleteRecursively()
            } else if (dir.lastModified() < cutoff) {
                dir.deleteRecursively()
            }
        }
    }

    private fun enforceItemCap() {
        val children = rootDir.listFiles()?.filter { it.isDirectory } ?: return
        if (children.size <= maxItems) return
        val sorted = children.sortedBy { dir ->
            load(dir.name)?.createdAt ?: dir.lastModified()
        }
        val excess = sorted.size - maxItems
        for (dir in sorted.take(excess)) {
            dir.deleteRecursively()
        }
    }

    companion object {
        const val DIRECTORY_NAME = "ShareInbox"
        const val MANIFEST_FILE_NAME = "manifest.json"
        const val FILES_DIR_NAME = "files"
        const val LOCAL_ROUTE_PREFIX = "/__enso-share/"

        const val MAX_TEXT_BYTES = 256 * 1024
        const val MAX_URLS = 10
        const val MAX_ATTACHMENTS = 10
        const val MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
        const val MAX_TOTAL_BYTES = 32 * 1024 * 1024
        const val MAX_ITEMS = 12
        const val DEFAULT_STALE_AGE_MS = 24L * 3600L * 1000L

        fun isValidItemId(id: String): Boolean {
            if (id.isEmpty() || id.length > 64) return false
            return id.all { ch ->
                ch in '0'..'9' || ch in 'A'..'Z' || ch in 'a'..'z' || ch == '-' || ch == '_'
            }
        }

        fun isValidFileName(fileName: String): Boolean {
            if (fileName.isEmpty() || fileName.length > 128) return false
            if (fileName.startsWith(".") || fileName.contains("..") || fileName.contains("/") || fileName.contains("\\")) {
                return false
            }
            return fileName.all { ch ->
                ch in '0'..'9' || ch in 'A'..'Z' || ch in 'a'..'z' || ch == '-' || ch == '.' || ch == '_'
            }
        }

        fun isImageMimeType(mimeType: String): Boolean =
            mimeType.trim().lowercase().startsWith("image/")

        fun localAssetPath(itemId: String, fileName: String): String =
            "$LOCAL_ROUTE_PREFIX$itemId/$fileName"

        fun parseLocalAssetPath(path: String): Pair<String, String>? {
            if (!path.startsWith(LOCAL_ROUTE_PREFIX)) return null
            val rest = path.removePrefix(LOCAL_ROUTE_PREFIX)
            val parts = rest.split("/")
            if (parts.size != 2) return null
            val itemId = parts[0]
            val fileName = try {
                URLDecoder.decode(parts[1], "UTF-8")
            } catch (_: Throwable) {
                parts[1]
            }
            if (!isValidItemId(itemId) || !isValidFileName(fileName)) return null
            return itemId to fileName
        }

        fun sanitizeFileName(raw: String, fallbackIndex: Int, mimeType: String): String {
            val base = raw.substringAfterLast('/').substringAfterLast('\\')
            val dot = base.lastIndexOf('.')
            val rawExt = if (dot > 0 && dot < base.length - 1) base.substring(dot + 1) else ""
            val rawStem = if (dot > 0) base.substring(0, dot) else base

            var ext = rawExt.lowercase().filter { it in 'a'..'z' || it in '0'..'9' }
            if (ext.length > 10) ext = ext.substring(0, 10)
            if (ext.isEmpty()) ext = defaultExtension(mimeType)

            var stem = rawStem.map { ch ->
                if (ch in '0'..'9' || ch in 'A'..'Z' || ch in 'a'..'z' || ch == '-' || ch == '_') ch else '_'
            }.joinToString("").trim('.', '_', '-')
            if (stem.isEmpty()) {
                stem = if (isImageMimeType(mimeType)) "image-$fallbackIndex" else "file-$fallbackIndex"
            }
            if (stem.length > 80) stem = stem.substring(0, 80)

            val candidate = if (ext.isEmpty()) stem else "$stem.$ext"
            return if (isValidFileName(candidate)) candidate else "file-$fallbackIndex.bin"
        }

        fun buildShareHandoffWireJson(
            item: ShareInboxItem,
            actionId: String = UUID.randomUUID().toString().lowercase(),
        ): String {
            val obj = JSONObject()
            obj.put("id", actionId)
            obj.put("type", "share-handoff")
            obj.put("shareId", item.id)
            if (item.text != null) obj.put("text", item.text)
            obj.put("urls", JSONArray(item.urls))
            val attArray = JSONArray()
            for (att in item.attachments) {
                val attObj = JSONObject()
                attObj.put("fileName", att.fileName)
                attObj.put("mimeType", att.mimeType)
                attObj.put("byteSize", att.byteSize)
                attObj.put("isImage", att.isImage)
                attObj.put("url", localAssetPath(item.id, att.fileName))
                attArray.put(attObj)
            }
            obj.put("attachments", attArray)
            obj.put("createdAt", item.createdAt)
            return obj.toString()
        }

        private fun defaultExtension(mimeType: String): String = when (mimeType.lowercase()) {
            "image/png" -> "png"
            "image/jpeg", "image/jpg" -> "jpg"
            "image/webp" -> "webp"
            "image/gif" -> "gif"
            "image/heic" -> "heic"
            "application/pdf" -> "pdf"
            "text/plain" -> "txt"
            "text/markdown" -> "md"
            "application/json" -> "json"
            else -> "bin"
        }

        private fun truncateUtf8(text: String, maxBytes: Int): String {
            val bytes = text.toByteArray(StandardCharsets.UTF_8)
            if (bytes.size <= maxBytes) return text
            var end = maxBytes
            while (end > 0 && (bytes[end].toInt() and 0xC0) == 0x80) {
                end -= 1
            }
            return String(bytes, 0, end, StandardCharsets.UTF_8)
        }

        private fun encodeManifest(item: ShareInboxItem): String {
            val obj = JSONObject()
            obj.put("id", item.id)
            if (item.text != null) obj.put("text", item.text)
            obj.put("urls", JSONArray(item.urls))
            val arr = JSONArray()
            for (att in item.attachments) {
                val a = JSONObject()
                a.put("id", att.id)
                a.put("fileName", att.fileName)
                a.put("mimeType", att.mimeType)
                a.put("byteSize", att.byteSize)
                a.put("isImage", att.isImage)
                arr.put(a)
            }
            obj.put("attachments", arr)
            obj.put("createdAt", item.createdAt)
            return obj.toString()
        }

        private fun decodeManifest(json: String): ShareInboxItem {
            val obj = JSONObject(json)
            val id = obj.getString("id")
            val text = if (obj.has("text") && !obj.isNull("text")) obj.getString("text") else null
            val urlsJson = obj.optJSONArray("urls") ?: JSONArray()
            val urls = List(urlsJson.length()) { urlsJson.getString(it) }
            val attsJson = obj.optJSONArray("attachments") ?: JSONArray()
            val atts = List(attsJson.length()) { idx ->
                val a = attsJson.getJSONObject(idx)
                ShareInboxAttachment(
                    id = a.getString("id"),
                    fileName = a.getString("fileName"),
                    mimeType = a.getString("mimeType"),
                    byteSize = a.getInt("byteSize"),
                    isImage = a.getBoolean("isImage"),
                )
            }
            val createdAt = obj.getLong("createdAt")
            return ShareInboxItem(id, text, urls, atts, createdAt)
        }
    }
}
