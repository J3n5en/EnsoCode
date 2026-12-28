package com.ensocode.app.web

import android.content.Context
import android.net.Uri
import android.util.Base64
import android.webkit.WebResourceResponse
import androidx.webkit.WebViewAssetLoader
import com.ensocode.app.share.ShareInboxStore
import java.io.ByteArrayInputStream
import java.io.File
import java.net.URLDecoder
import java.nio.charset.StandardCharsets
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

/**
 * Intercepts `https://appassets.androidplatform.net/` requests via [WebViewAssetLoader]:
 * 1. `/__enso-share/<itemId>/<fileName>` -> [ShareInboxStore]
 * 2. `/desk/r/<pairId>/<version>/<rest>` & `/desk/li/<pairId>/<rest>` -> [DeskProxyCache] + blocking bridge to JS tunnel
 * 3. All other paths -> bundled `assets/webapp/` static files with SPA fallback to `index.html`
 */
class EnsoAssetServer(
    context: Context,
    private val shareInbox: ShareInboxStore,
    private val dispatchDeskFetchToWeb: (reqId: String, tunnelPath: String) -> Unit,
) {
    private val assetManager = context.assets
    private val cache = DeskProxyCache(File(context.cacheDir, "EnsoDeskCache"))
    private val reqSeq = AtomicLong(0)
    private val pendingByReqId = ConcurrentHashMap<String, CompletableFuture<DeskProxyAsset>>()
    private val inFlightByKey = ConcurrentHashMap<String, CompletableFuture<DeskProxyAsset>>()

    private val loader: WebViewAssetLoader = WebViewAssetLoader.Builder()
        .setDomain(APP_DOMAIN)
        .addPathHandler("/", UnifiedPathHandler())
        .build()

    fun shouldInterceptRequest(uri: Uri): WebResourceResponse? {
        if (!APP_DOMAIN.equals(uri.host, ignoreCase = true)) return null
        return loader.shouldInterceptRequest(uri)
    }

    fun replyDeskAsset(reqId: String, status: Int, mime: String, bodyBase64: String) {
        val future = pendingByReqId.remove(reqId) ?: return
        val bytes = if (bodyBase64.isEmpty()) {
            ByteArray(0)
        } else {
            try {
                Base64.decode(bodyBase64, Base64.DEFAULT)
            } catch (_: Throwable) {
                ByteArray(0)
            }
        }
        future.complete(DeskProxyAsset(status = status, mime = mime, body = bytes))
    }

    fun cancelAllPending() {
        val timeoutAsset = DeskProxyAsset(503, "text/plain", "cancelled".toByteArray(StandardCharsets.UTF_8))
        for ((id, fut) in pendingByReqId) {
            pendingByReqId.remove(id)
            fut.complete(timeoutAsset)
        }
        inFlightByKey.clear()
    }

    private inner class UnifiedPathHandler : WebViewAssetLoader.PathHandler {
        override fun handle(path: String): WebResourceResponse {
            val normalized = "/${path.removePrefix("/")}"
            val decoded = try {
                URLDecoder.decode(normalized, "UTF-8")
            } catch (_: Throwable) {
                normalized
            }
            if (normalized.contains("..") || decoded.contains("..")) {
                return textResponse(400, "Bad Request", "invalid path", "no-store")
            }

            // 1. Share inbox attachment route
            if (normalized.startsWith(ShareInboxStore.LOCAL_ROUTE_PREFIX)) {
                return handleShareAsset(normalized)
            }

            // 2. Desk encrypted tunnel proxy route
            val tunnelPath = DeskProxyCache.extractDeskTunnelPath(normalized)
            if (tunnelPath != null) {
                return handleDeskProxy(normalized, tunnelPath)
            }

            // 3. Static bundled webapp asset
            return handleStaticAsset(decoded)
        }
    }

    private fun handleShareAsset(pathOnly: String): WebResourceResponse {
        val parsed = ShareInboxStore.parseLocalAssetPath(pathOnly)
            ?: return textResponse(404, "Not Found", "not found", "no-store")
        val (itemId, fileName) = parsed
        val bytes = shareInbox.loadAttachmentData(itemId, fileName)
            ?: return textResponse(404, "Not Found", "not found", "no-store")
        val manifestMime = shareInbox.load(itemId)
            ?.attachments
            ?.firstOrNull { it.fileName == fileName }
            ?.mimeType
        val mime = manifestMime ?: DeskProxyCache.mimeTypeForExtension(fileName.substringAfterLast('.', ""))
        return binaryResponse(200, mime, bytes, "no-store")
    }

    private fun handleDeskProxy(rawPath: String, tunnelPath: String): WebResourceResponse {
        val fpKey = DeskProxyCache.extractFingerprintedAssetKey(tunnelPath)
        val cached = cache.get(rawPath) ?: fpKey?.let { cache.get(it) }
        if (cached != null) {
            return binaryResponse(200, cached.mime, cached.body, IMMUTABLE_CACHE)
        }

        val dedupeKey = fpKey ?: rawPath
        val created = CompletableFuture<DeskProxyAsset>()
        val existing = inFlightByKey.putIfAbsent(dedupeKey, created)
        val future = existing ?: created

        if (existing == null) {
            val reqId = "d-${reqSeq.incrementAndGet()}"
            val reqFuture = CompletableFuture<DeskProxyAsset>()
            pendingByReqId[reqId] = reqFuture
            dispatchDeskFetchToWeb(reqId, tunnelPath)

            val asset = try {
                reqFuture.get(FETCH_TIMEOUT_SECONDS, TimeUnit.SECONDS)
            } catch (_: Throwable) {
                pendingByReqId.remove(reqId)
                DeskProxyAsset(504, "text/plain", "desk fetch timeout".toByteArray(StandardCharsets.UTF_8))
            }

            if (asset.status == 200 && asset.body.isNotEmpty()) {
                cache.put(rawPath, asset.mime, asset.body)
                if (fpKey != null) {
                    cache.put(fpKey, asset.mime, asset.body)
                }
            }
            inFlightByKey.remove(dedupeKey, created)
            created.complete(asset)
        }

        val resolved = try {
            future.get(FETCH_TIMEOUT_SECONDS, TimeUnit.SECONDS)
        } catch (_: Throwable) {
            DeskProxyAsset(504, "text/plain", "desk fetch timeout".toByteArray(StandardCharsets.UTF_8))
        }
        val cc = if (resolved.status == 200) IMMUTABLE_CACHE else "no-store"
        return binaryResponse(resolved.status, resolved.mime, resolved.body, cc)
    }

    private fun handleStaticAsset(decodedPath: String): WebResourceResponse {
        var rel = decodedPath.removePrefix("/")
        if (rel.isEmpty()) rel = "index.html"
        var assetPath = "$WEBAPP_ASSET_PREFIX/$rel"

        var bytes = readAssetOrNull(assetPath)
        if (bytes == null) {
            if (!rel.contains(".") || rel == "desk.html") {
                rel = "index.html"
                assetPath = "$WEBAPP_ASSET_PREFIX/index.html"
                bytes = readAssetOrNull(assetPath)
            }
        }
        if (bytes == null) {
            return textResponse(404, "Not Found", "not found", "no-store")
        }
        val ext = rel.substringAfterLast('.', "")
        val mime = DeskProxyCache.mimeTypeForExtension(ext)
        val cc = if (rel.startsWith("assets/")) IMMUTABLE_CACHE else "no-cache"
        return binaryResponse(200, mime, bytes, cc)
    }

    private fun readAssetOrNull(assetPath: String): ByteArray? = try {
        assetManager.open(assetPath).use { it.readBytes() }
    } catch (_: Throwable) {
        null
    }

    private fun textResponse(status: Int, reason: String, body: String, cacheControl: String): WebResourceResponse {
        return WebResourceResponse(
            "text/plain",
            "utf-8",
            status,
            reason,
            mapOf("Cache-Control" to cacheControl),
            ByteArrayInputStream(body.toByteArray(StandardCharsets.UTF_8)),
        )
    }

    private fun binaryResponse(
        status: Int,
        rawMime: String,
        body: ByteArray,
        cacheControl: String,
    ): WebResourceResponse {
        val baseMime = rawMime.substringBefore(';').trim().ifEmpty { "application/octet-stream" }
        val encoding = if (
            baseMime.startsWith("text/") ||
            baseMime == "application/javascript" ||
            baseMime == "application/json" ||
            baseMime == "application/manifest+json" ||
            baseMime == "image/svg+xml"
        ) "utf-8" else null
        return WebResourceResponse(
            baseMime,
            encoding,
            status,
            reasonPhrase(status),
            mapOf(
                "Cache-Control" to cacheControl,
                "Access-Control-Allow-Origin" to APP_ORIGIN,
            ),
            ByteArrayInputStream(body),
        )
    }

    private fun reasonPhrase(status: Int): String = when (status) {
        200 -> "OK"
        400 -> "Bad Request"
        404 -> "Not Found"
        502 -> "Bad Gateway"
        503 -> "Service Unavailable"
        504 -> "Gateway Timeout"
        else -> "Error"
    }

    companion object {
        const val APP_DOMAIN = "appassets.androidplatform.net"
        const val APP_ORIGIN = "https://$APP_DOMAIN"
        const val INITIAL_URL = "$APP_ORIGIN/"
        private const val WEBAPP_ASSET_PREFIX = "webapp"
        private const val IMMUTABLE_CACHE = "public, max-age=31536000, immutable"
        private const val FETCH_TIMEOUT_SECONDS = 25L
    }
}
