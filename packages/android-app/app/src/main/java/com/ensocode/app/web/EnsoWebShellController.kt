package com.ensocode.app.web

import android.annotation.SuppressLint
import android.app.AlertDialog
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.webkit.JsPromptResult
import android.webkit.JsResult
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.EditText
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.ensocode.app.BuildConfig
import com.ensocode.app.bridge.LocalNotifyPayload
import com.ensocode.app.bridge.NativeTransportBackend
import com.ensocode.app.bridge.NativeTransportCallbacks
import com.ensocode.app.bridge.QuicOpenParams
import com.ensocode.app.bridge.WsOpenParams
import com.ensocode.app.share.ShareInboxStore
import com.ensocode.app.ui.NativeClipboardHelper
import com.ensocode.app.update.AppUpdater
import com.ensocode.app.widget.EnsoStatusWidgetProvider
import com.ensocode.app.widget.WidgetStateStore
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

data class SystemBarStyleRequest(
    val topColor: String? = null,
    val bottomColor: String? = null,
    val lightStatusBar: Boolean? = null,
    val lightNavBar: Boolean? = null,
    val immersive: Boolean? = null,
)

data class RemoteScreenOptions(
    val keepScreenOn: Boolean = true,
    val immersive: Boolean = false,
    val highRefreshRate: Boolean = true,
    val capturePointer: Boolean = false,
    val excludeEdgeGestures: Boolean = true,
)

data class InsetsPayload(
    val top: Float,
    val right: Float,
    val bottom: Float,
    val left: Float,
    val imeBottom: Float,
)

interface WebShellHost {
    fun onRequestScanQr(onResult: (String?) -> Unit)
    fun onSystemBarStyle(style: SystemBarStyleRequest)
    fun onSetScreenOrientation(mode: String)
    fun onSetRemoteScreenActive(active: Boolean, opts: RemoteScreenOptions)
    fun onEnterScreenPip(width: Int?, height: Int?, onResult: (Boolean) -> Unit)
    fun onExitScreenPip()
    fun onSetPipAuto(enabled: Boolean)
    fun onSetPipAspect(aspect: String)
    fun onLaunchFileChooser(
        filePathCallback: ValueCallback<Array<Uri>>,
        params: WebChromeClient.FileChooserParams,
    ): Boolean
    fun onWebPermissionRequest(request: PermissionRequest)
    fun onOpenExternalUrl(url: Uri)
    fun onWakeHost()
}

/**
 * Coordinates the Android WebView, [EnsoAssetServer], [EnsoNativeBridge], [NativeTransportBackend],
 * [AppUpdater], [WidgetStateStore], [ShareInboxStore], and [NativeClipboardHelper].
 */
class EnsoWebShellController(
    private val context: Context,
    val webView: WebView,
    private val backend: NativeTransportBackend,
    private val shareInbox: ShareInboxStore,
    private val host: WebShellHost,
) : NativeTransportCallbacks {

    private val mainHandler = Handler(Looper.getMainLooper())
    private val ioExecutor: ExecutorService = Executors.newCachedThreadPool()
    private val widgetStore = WidgetStateStore(context)
    private val clipboard = NativeClipboardHelper(context)
    private val activeShareIds = ConcurrentHashMap.newKeySet<String>()

    private val updater = AppUpdater(context) { progress ->
        runOnMain {
            evalJs("window.__ensoNativeInternal?.onAppUpdateProgress(${progress.toJson()});")
        }
    }

    private val assetServer = EnsoAssetServer(
        context = context,
        shareInbox = shareInbox,
        dispatchDeskFetchToWeb = { reqId, tunnelPath ->
            runOnMain {
                val idLit = JSONObject.quote(reqId)
                val pathLit = JSONObject.quote(tunnelPath)
                evalJs(
                    "if (typeof window.__ensoDeskNativeFetch === 'function') { " +
                        "window.__ensoDeskNativeFetch($idLit, $pathLit); " +
                        "} else { " +
                        "window.__ensoNative?.replyDeskAsset($idLit, 503, 'text/plain', ''); " +
                        "}"
                )
            }
        },
    )

    private val bootstrapJs = EnsoNativeBridge.buildBootstrapJavaScript(
        NativeBridgeCapabilities(
            quic = backend.supportsQuic,
            hedgedWs = backend.supportsHedgedWs,
            keepAlive = backend.supportsKeepAlive,
            localNotify = backend.supportsLocalNotify,
        )
    )

    private var webPageLoaded = false
    private var documentStartScriptInstalled = false
    private var lastInsets = InsetsPayload(0f, 0f, 0f, 0f, 0f)
    private var pendingSessionId: String? = null
    private var pendingSecretaryId: String? = null
    private var pipActive = false
    private var pipAuto = false
    private var pipAspect = "portrait"

    @SuppressLint("SetJavaScriptEnabled")
    fun initialize() {
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        webView.setBackgroundColor(Color.TRANSPARENT)
        webView.overScrollMode = WebView.OVER_SCROLL_NEVER

        with(webView.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            setSupportMultipleWindows(false)
            useWideViewPort = true
            loadWithOverviewMode = true
        }

        val jsBridge = EnsoNativeBridge { rawJson ->
            mainHandler.post { handleBridgeMessage(rawJson) }
        }
        webView.addJavascriptInterface(jsBridge, EnsoNativeBridge.JS_OBJECT_NAME)

        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            WebViewCompat.addDocumentStartJavaScript(
                webView,
                bootstrapJs,
                setOf(EnsoAssetServer.APP_ORIGIN),
            )
            documentStartScriptInstalled = true
        }

        webView.webViewClient = ShellWebViewClient()
        webView.webChromeClient = ShellWebChromeClient()

        backend.attach(this)
        shareInbox.pruneStale()
    }

    fun loadInitialPage() {
        var target = Uri.parse(EnsoAssetServer.INITIAL_URL)
        val builder = target.buildUpon()
        pendingSecretaryId?.let {
            builder.appendQueryParameter("secretary", it)
            pendingSecretaryId = null
        } ?: pendingSessionId?.let {
            builder.appendQueryParameter("session", it)
            pendingSessionId = null
        }
        target = builder.build()
        webView.loadUrl(target.toString())
    }

    fun destroy() {
        backend.markWebUnloaded()
        backend.detach()
        assetServer.cancelAllPending()
        ioExecutor.shutdownNow()
        webView.removeJavascriptInterface(EnsoNativeBridge.JS_OBJECT_NAME)
        webView.destroy()
    }

    fun onForeground() {
        webView.onResume()
        webView.resumeTimers()
        evalJs("window.dispatchEvent(new Event('enso:foreground'));")
        handOffPendingShares()
    }

    fun onBackground() {
        evalJs("window.dispatchEvent(new Event('enso:background'));")
        // Keep timers/JS alive when keep-alive foreground service is enabled
        val keepAliveEnabled = backend.supportsKeepAlive && backend.getKeepAliveStatus().enabled
        if (!keepAliveEnabled && !pipActive) {
            webView.onPause()
        }
    }

    fun updateInsets(insets: InsetsPayload) {
        lastInsets = insets
        if (webPageLoaded) {
            pushInsetsToWeb(insets)
        }
    }

    fun publishPipState(active: Boolean, auto: Boolean = pipAuto, aspect: String = pipAspect, error: String? = null) {
        pipActive = active
        pipAuto = auto
        pipAspect = aspect
        val obj = JSONObject().apply {
            put("supported", true)
            put("active", active)
            put("auto", auto)
            put("aspect", aspect)
            if (error != null) put("error", error) else put("error", JSONObject.NULL)
        }
        evalJs("window.__ensoNativeInternal?.onPipState($obj);")
        evalJs("window.__ensoNativeInternal?.onScreenPipState(${if (active) "true" else "false"});")
    }

    fun dispatchNativePointer(
        kind: String,
        dx: Float? = null,
        dy: Float? = null,
        button: Int? = null,
        deltaX: Float? = null,
        deltaY: Float? = null,
    ) {
        val ev = JSONObject().apply {
            put("kind", kind)
            dx?.let { put("dx", it.toDouble()) }
            dy?.let { put("dy", it.toDouble()) }
            button?.let { put("button", it) }
            deltaX?.let { put("deltaX", it.toDouble()) }
            deltaY?.let { put("deltaY", it.toDouble()) }
        }
        evalJs("window.__ensoNativeInternal?.onNativePointer($ev);")
    }

    fun dispatchNativeKey(
        type: String,
        code: String,
        key: String,
        ctrl: Boolean,
        alt: Boolean,
        shift: Boolean,
        meta: Boolean,
    ) {
        val ev = JSONObject().apply {
            put("type", type)
            put("code", code)
            put("key", key)
            put("ctrl", ctrl)
            put("alt", alt)
            put("shift", shift)
            put("meta", meta)
        }
        evalJs("window.__ensoNativeInternal?.onNativeKey($ev);")
    }

    fun dispatchBackPressed(onResult: (handled: Boolean) -> Unit) {
        val js = """
            (() => {
              let prevented = false;
              const fire = (win) => {
                try {
                  const ev = new CustomEvent('enso:back-pressed', { cancelable: true });
                  win.dispatchEvent(ev);
                  if (ev.defaultPrevented) prevented = true;
                } catch {}
              };
              const frames = document.querySelectorAll('#frames iframe');
              for (let i = frames.length - 1; i >= 0; i -= 1) {
                const cw = frames[i] && frames[i].contentWindow;
                if (cw) fire(cw);
              }
              if (!prevented) fire(window);
              return prevented ? 'prevented' : 'unhandled';
            })();
        """.trimIndent()
        webView.evaluateJavascript(js) { raw ->
            onResult(raw == "\"prevented\"")
        }
    }

    fun handleIncomingDeepLink(uri: Uri) {
        if (!"enso".equals(uri.scheme, ignoreCase = true)) {
            if (uri.fragment?.contains("pk=") == true) {
                val target = Uri.parse(EnsoAssetServer.INITIAL_URL).buildUpon()
                    .fragment(uri.fragment)
                    .build()
                webView.loadUrl(target.toString())
            }
            return
        }

        when (uri.host?.lowercase()) {
            "open" -> {
                val secretaryId = uri.getQueryParameter("secretary")?.takeIf { it.isNotBlank() }
                if (secretaryId != null) {
                    onOpenSecretary(secretaryId)
                    return
                }
                val sessionId = uri.getQueryParameter("session")?.takeIf { it.isNotBlank() }
                if (sessionId != null) {
                    onOpenSession(sessionId)
                    return
                }
            }
            "intent" -> {
                val kind = uri.getQueryParameter("kind")?.takeIf { it.isNotBlank() } ?: return
                val obj = JSONObject().apply {
                    put("id", java.util.UUID.randomUUID().toString().lowercase())
                    put("type", "app-intent")
                    put("intent", kind)
                    uri.getQueryParameter("secretary")?.takeIf { it.isNotBlank() }?.let { put("secretaryId", it) }
                    uri.getQueryParameter("text")?.takeIf { it.isNotBlank() }?.let { put("text", it) }
                    put("createdAt", System.currentTimeMillis())
                }
                onSystemActionJson(obj.toString())
            }
            else -> {
                val fragment = uri.fragment ?: uri.query
                if (!fragment.isNullOrBlank()) {
                    val target = Uri.parse(EnsoAssetServer.INITIAL_URL).buildUpon()
                        .fragment(fragment)
                        .build()
                    webView.loadUrl(target.toString())
                }
            }
        }
    }

    fun enqueueShareItem(itemId: String) {
        if (!activeShareIds.add(itemId)) return
        val item = shareInbox.load(itemId)
        if (item == null) {
            activeShareIds.remove(itemId)
            return
        }
        val wireJson = ShareInboxStore.buildShareHandoffWireJson(item)
        backend.enqueueShareHandoff(wireJson) { ok ->
            if (ok) {
                shareInbox.remove(item.id)
            }
            activeShareIds.remove(itemId)
        }
    }

    fun handOffPendingShares() {
        for (id in shareInbox.listItemIds()) {
            enqueueShareItem(id)
        }
    }

    // --- NativeTransportCallbacks ---

    override fun onQuicOpen(id: String) = runOnMain {
        evalJs("window.__ensoNativeInternal?.onOpen(${JSONObject.quote(id)});")
    }

    override fun onQuicControl(id: String, text: String) = runOnMain {
        evalJs("window.__ensoNativeInternal?.onControl(${JSONObject.quote(id)}, ${JSONObject.quote(text)});")
    }

    override fun onQuicBinaryBatch(id: String, framesBase64: List<String>) {
        if (framesBase64.isEmpty()) return
        val arrJson = JSONArray(framesBase64).toString()
        runOnMain {
            evalJs("window.__ensoNativeInternal?.onBinaryBatch(${JSONObject.quote(id)}, $arrJson);")
        }
    }

    override fun onQuicClose(id: String, code: Int, reason: String) = runOnMain {
        evalJs("window.__ensoNativeInternal?.onClose(${JSONObject.quote(id)}, $code, ${JSONObject.quote(reason)});")
    }

    override fun onQuicDiag(id: String, detail: String) = runOnMain {
        evalJs("window.__ensoNativeInternal?.onDiag(${JSONObject.quote(id)}, ${JSONObject.quote(detail)});")
    }

    override fun onWsOpen(id: String) = runOnMain {
        evalJs("window.__ensoNativeInternal?.onWsOpen(${JSONObject.quote(id)});")
    }

    override fun onWsText(id: String, text: String) = runOnMain {
        evalJs("window.__ensoNativeInternal?.onWsText(${JSONObject.quote(id)}, ${JSONObject.quote(text)});")
    }

    override fun onWsBinaryBatch(id: String, framesBase64: List<String>) {
        if (framesBase64.isEmpty()) return
        val arrJson = JSONArray(framesBase64).toString()
        runOnMain {
            evalJs("window.__ensoNativeInternal?.onWsBinaryBatch(${JSONObject.quote(id)}, $arrJson);")
        }
    }

    override fun onWsClose(id: String, code: Int, reason: String) = runOnMain {
        evalJs("window.__ensoNativeInternal?.onWsClose(${JSONObject.quote(id)}, $code, ${JSONObject.quote(reason)});")
    }

    override fun onWsDiag(id: String, detail: String) = runOnMain {
        evalJs("window.__ensoNativeInternal?.onWsDiag(${JSONObject.quote(id)}, ${JSONObject.quote(detail)});")
    }

    override fun onSystemActionJson(json: String) = runOnMain {
        evalJs("window.__ensoNativeInternal?.onSystemAction($json);")
    }

    override fun onOpenSession(sessionId: String) = runOnMain {
        if (webPageLoaded) {
            evalJs(
                "window.dispatchEvent(new CustomEvent('enso:open-session', { detail: { sessionId: ${JSONObject.quote(sessionId)} } }));"
            )
        } else {
            pendingSessionId = sessionId
        }
    }

    override fun onOpenSecretary(secretaryId: String) = runOnMain {
        if (webPageLoaded) {
            evalJs(
                "window.dispatchEvent(new CustomEvent('enso:open-secretary', { detail: { secretaryId: ${JSONObject.quote(secretaryId)} } }));"
            )
        } else {
            pendingSecretaryId = secretaryId
        }
    }

    override fun onWakeWebShell() = runOnMain {
        host.onWakeHost()
    }

    // --- Bridge message router ---

    private fun handleBridgeMessage(rawJson: String) {
        val msg = try {
            JSONObject(rawJson)
        } catch (_: Throwable) {
            return
        }
        when (msg.optString("type")) {
            "quic-open" -> {
                val p = msg.optJSONObject("params") ?: return
                val id = p.optString("id", "").takeIf { it.isNotEmpty() } ?: return
                val hostName = p.optString("host", "").takeIf { it.isNotEmpty() }
                val port = p.optInt("port", -1)
                val pairId = p.optString("pairId", "").takeIf { it.isNotEmpty() }
                val role = p.optString("role", "").takeIf { it.isNotEmpty() }
                val token = p.optString("token", "").takeIf { it.isNotEmpty() }
                if (hostName == null || port !in 1..65535 || pairId == null || role == null || token == null) {
                    onQuicClose(id, 1006, "bad-params")
                    return
                }
                backend.openQuic(
                    QuicOpenParams(
                        id = id,
                        host = hostName,
                        port = port,
                        alpn = p.optString("alpn", "enso-pair/1").ifBlank { "enso-pair/1" },
                        pairId = pairId,
                        role = role,
                        token = token,
                        relayEpoch = p.optString("relayEpoch", "").takeIf { p.has("relayEpoch") && !p.isNull("relayEpoch") && it.isNotEmpty() },
                        sinceRelaySeq = if (p.has("sinceRelaySeq") && !p.isNull("sinceRelaySeq")) p.optLong("sinceRelaySeq") else null,
                    )
                )
            }

            "quic-send-text" -> {
                val id = msg.optString("id", "").takeIf { it.isNotEmpty() } ?: return
                val text = msg.optString("text", "")
                backend.sendQuicText(id, text)
            }

            "quic-send-binary" -> {
                val id = msg.optString("id", "").takeIf { it.isNotEmpty() } ?: return
                val lane = msg.optString("lane", "ctrl")
                val b64 = msg.optString("base64", "")
                val bytes = try {
                    Base64.decode(b64, Base64.DEFAULT)
                } catch (_: Throwable) {
                    return
                }
                backend.sendQuicBinary(id, lane, bytes)
            }

            "quic-close" -> {
                val id = msg.optString("id", "").takeIf { it.isNotEmpty() } ?: return
                backend.closeQuic(id, msg.optInt("code", 1000), msg.optString("reason", ""))
            }

            "ws-open" -> {
                val p = msg.optJSONObject("params") ?: return
                val id = p.optString("id", "").takeIf { it.isNotEmpty() } ?: return
                val url = p.optString("url", "").takeIf { it.isNotEmpty() }
                if (url == null) {
                    onWsClose(id, 1006, "bad-params")
                    return
                }
                backend.openWs(
                    WsOpenParams(
                        id = id,
                        url = url,
                        staggerMs = if (p.has("staggerMs") && !p.isNull("staggerMs")) p.optLong("staggerMs") else null,
                        deadlineMs = if (p.has("deadlineMs") && !p.isNull("deadlineMs")) p.optLong("deadlineMs") else null,
                    )
                )
            }

            "ws-send-text" -> {
                val id = msg.optString("id", "").takeIf { it.isNotEmpty() } ?: return
                backend.sendWsText(id, msg.optString("text", ""))
            }

            "ws-send-binary" -> {
                val id = msg.optString("id", "").takeIf { it.isNotEmpty() } ?: return
                val b64 = msg.optString("base64", "")
                val bytes = try {
                    Base64.decode(b64, Base64.DEFAULT)
                } catch (_: Throwable) {
                    return
                }
                backend.sendWsBinary(id, bytes)
            }

            "ws-close" -> {
                val id = msg.optString("id", "").takeIf { it.isNotEmpty() } ?: return
                backend.closeWs(id, msg.optInt("code", 1000), msg.optString("reason", ""))
            }

            "desk-asset-reply" -> {
                val reqId = msg.optString("reqId", "").takeIf { it.isNotEmpty() } ?: return
                assetServer.replyDeskAsset(
                    reqId = reqId,
                    status = msg.optInt("status", 502),
                    mime = msg.optString("mime", "application/octet-stream"),
                    bodyBase64 = msg.optString("bodyBase64", ""),
                )
            }

            "scan-qr" -> {
                val cbId = msg.optString("cbId", "").takeIf { it.isNotEmpty() } ?: return
                host.onRequestScanQr { payload ->
                    runOnMain {
                        val valJs = if (payload != null) JSONObject.quote(payload) else "null"
                        resolveAsync(cbId, valJs)
                    }
                }
            }

            "system-bar-style" -> {
                val s = msg.optJSONObject("style") ?: JSONObject()
                host.onSystemBarStyle(
                    SystemBarStyleRequest(
                        topColor = s.optString("topColor", "").takeIf { it.isNotBlank() },
                        bottomColor = s.optString("bottomColor", "").takeIf { it.isNotBlank() },
                        lightStatusBar = if (s.has("lightStatusBar") && !s.isNull("lightStatusBar")) s.optBoolean("lightStatusBar") else null,
                        lightNavBar = if (s.has("lightNavBar") && !s.isNull("lightNavBar")) s.optBoolean("lightNavBar") else null,
                        immersive = if (s.has("immersive") && !s.isNull("immersive")) s.optBoolean("immersive") else null,
                    )
                )
            }

            "keep-alive-set" -> backend.setKeepAlive(msg.optBoolean("enabled", false))

            "keep-alive-status" -> {
                val cbId = msg.optString("cbId", "").takeIf { it.isNotEmpty() } ?: return
                val status = backend.getKeepAliveStatus()
                val json = JSONObject().apply {
                    put("enabled", status.enabled)
                    put("running", status.running)
                    put("ignoringBatteryOptimizations", status.ignoringBatteryOptimizations)
                }
                resolveAsync(cbId, json.toString())
            }

            "battery-ignore-request" -> backend.requestIgnoreBatteryOptimizations()

            "local-notify-post" -> {
                val p = msg.optJSONObject("payload") ?: return
                val sessionId = p.optString("sessionId", "")
                val kind = p.optString("kind", "info")
                val title = p.optString("title", "EnsoCode")
                val body = p.optString("body", "")
                backend.postLocalNotification(
                    LocalNotifyPayload(
                        id = p.optString("id", "").takeIf { it.isNotEmpty() },
                        sessionId = sessionId,
                        kind = kind,
                        title = title,
                        body = body,
                        actionId = p.optString("actionId", "").takeIf { it.isNotEmpty() },
                        actionSummary = p.optString("actionSummary", "").takeIf { it.isNotEmpty() },
                    )
                )
            }

            "local-notify-clear" -> {
                val sid = if (msg.has("sessionId") && !msg.isNull("sessionId")) msg.optString("sessionId") else null
                backend.clearLocalNotifications(sid)
            }

            "widget-update" -> {
                val snapshot = msg.optJSONObject("snapshot") ?: return
                val raw = snapshot.toString()
                ioExecutor.execute {
                    val summary = widgetStore.saveSnapshotJson(raw)
                    if (summary != null) {
                        EnsoStatusWidgetProvider.updateAll(context, summary)
                        val activeWork = summary.runningCount > 0 || summary.pendingCount > 0
                        val title = summary.activeTitle ?: summary.deviceLabel
                        val detail = when {
                            summary.pendingCount > 0 -> "待审批 ${summary.pendingCount} 项"
                            summary.runningCount > 0 -> "运行中 ${summary.runningCount} 个会话"
                            summary.connectionState == "online" || summary.connectionState == "connected" -> "已连接"
                            else -> "等待连接"
                        }
                        backend.updateKeepAliveSummary(title, detail, activeWork)
                    }
                }
            }

            "widget-avatar-save" -> {
                val fileName = msg.optString("fileName", "")
                val b64 = msg.optString("base64", "")
                ioExecutor.execute {
                    widgetStore.saveAvatar(fileName, b64)
                }
            }

            "pip-start" -> host.onEnterScreenPip(null, null) {}
            "pip-stop" -> host.onExitScreenPip()
            "pip-set-auto" -> {
                pipAuto = msg.optBoolean("enabled", false)
                host.onSetPipAuto(pipAuto)
                publishPipState(pipActive, pipAuto, pipAspect)
            }
            "pip-set-aspect" -> {
                pipAspect = msg.optString("aspect", "portrait")
                host.onSetPipAspect(pipAspect)
                publishPipState(pipActive, pipAuto, pipAspect)
            }
            "pip-update" -> {
                // Keep-alive summary can also stay fresh when PiP snapshot updates
                val snap = msg.optJSONObject("snapshot") ?: return
                val active = snap.optInt("runningCount", 0) > 0 || snap.optInt("pendingCount", 0) > 0
                backend.updateKeepAliveSummary(
                    snap.optString("title", "EnsoCode").ifBlank { "EnsoCode" },
                    snap.optString("pendingHint", "").ifBlank { snap.optString("status", "") },
                    active,
                )
            }

            "screen-orientation" -> host.onSetScreenOrientation(msg.optString("mode", "auto"))

            "remote-screen-active" -> {
                val active = msg.optBoolean("active", false)
                val o = msg.optJSONObject("opts") ?: JSONObject()
                host.onSetRemoteScreenActive(
                    active,
                    RemoteScreenOptions(
                        keepScreenOn = o.optBoolean("keepScreenOn", true),
                        immersive = o.optBoolean("immersive", false),
                        highRefreshRate = o.optBoolean("highRefreshRate", true),
                        capturePointer = o.optBoolean("capturePointer", false),
                        excludeEdgeGestures = o.optBoolean("excludeEdgeGestures", true),
                    ),
                )
            }

            "screen-pip-enter" -> {
                val cbId = msg.optString("cbId", "").takeIf { it.isNotEmpty() } ?: return
                val aspect = msg.optJSONObject("aspect")
                val w = aspect?.optInt("width", 0)?.takeIf { it > 0 }
                val h = aspect?.optInt("height", 0)?.takeIf { it > 0 }
                host.onEnterScreenPip(w, h) { ok ->
                    runOnMain { resolveAsync(cbId, if (ok) "true" else "false") }
                }
            }

            "screen-pip-exit" -> host.onExitScreenPip()

            "clipboard-read" -> {
                val cbId = msg.optString("cbId", "").takeIf { it.isNotEmpty() } ?: return
                val result = clipboard.read()
                resolveAsync(cbId, result?.toString() ?: "null")
            }

            "clipboard-write" -> {
                val cbId = msg.optString("cbId", "").takeIf { it.isNotEmpty() } ?: return
                val payload = msg.optJSONObject("payload") ?: JSONObject()
                val text = if (payload.has("text") && !payload.isNull("text")) payload.optString("text") else null
                val img = if (payload.has("imagePngBase64") && !payload.isNull("imagePngBase64")) payload.optString("imagePngBase64") else null
                val ok = clipboard.write(text, img)
                resolveAsync(cbId, if (ok) "true" else "false")
            }

            "system-action-ack" -> {
                val id = msg.optString("id", "").takeIf { it.isNotEmpty() } ?: return
                val ok = msg.optBoolean("ok", false)
                val error = if (msg.has("error") && !msg.isNull("error")) msg.optString("error") else null
                backend.ackSystemAction(id, ok, error)
            }

            "app-version-get" -> {
                val cbId = msg.optString("cbId", "").takeIf { it.isNotEmpty() } ?: return
                resolveAsync(cbId, updater.getAppVersionJson().toString())
            }

            "app-update-channel" -> {
                updater.setChannel(msg.optString("channel", "stable"))
            }

            "app-update-check" -> {
                val cbId = msg.optString("cbId", "").takeIf { it.isNotEmpty() } ?: return
                ioExecutor.execute {
                    val result = updater.checkUpdate()
                    runOnMain { resolveAsync(cbId, result.toJson().toString()) }
                }
            }

            "app-update-install" -> {
                val cbId = msg.optString("cbId", "").takeIf { it.isNotEmpty() } ?: return
                val opts = msg.optJSONObject("opts")
                val mirrorPrefix = opts?.optString("mirrorPrefix", "")?.takeIf { it.isNotBlank() }
                ioExecutor.execute {
                    val (ok, err) = updater.downloadAndInstall(mirrorPrefix)
                    val res = JSONObject().apply {
                        put("ok", ok)
                        if (err != null) put("error", err)
                    }
                    runOnMain { resolveAsync(cbId, res.toString()) }
                }
            }
        }
    }

    private fun pushInsetsToWeb(insets: InsetsPayload) {
        val js = """
            (() => {
              const s = document.documentElement.style;
              s.setProperty('--enso-inset-top', '${insets.top}px');
              s.setProperty('--enso-inset-right', '${insets.right}px');
              s.setProperty('--enso-inset-bottom', '${insets.bottom}px');
              s.setProperty('--enso-inset-left', '${insets.left}px');
              s.setProperty('--enso-ime-bottom', '${insets.imeBottom}px');
              window.dispatchEvent(new CustomEvent('enso:insets', {
                detail: {
                  top: ${insets.top},
                  right: ${insets.right},
                  bottom: ${insets.bottom},
                  left: ${insets.left},
                  imeBottom: ${insets.imeBottom}
                }
              }));
            })();
        """.trimIndent()
        evalJs(js)
    }

    private fun resolveAsync(cbId: String, jsValueExpr: String) {
        evalJs("window.__ensoNativeInternal?.resolveAsync(${JSONObject.quote(cbId)}, $jsValueExpr);")
    }

    private fun evalJs(script: String) {
        webView.evaluateJavascript(script, null)
    }

    private fun runOnMain(block: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            block()
        } else {
            mainHandler.post(block)
        }
    }

    private inner class ShellWebViewClient : WebViewClient() {
        override fun shouldInterceptRequest(
            view: WebView,
            request: WebResourceRequest,
        ): WebResourceResponse? {
            return assetServer.shouldInterceptRequest(request.url)
        }

        override fun shouldOverrideUrlLoading(
            view: WebView,
            request: WebResourceRequest,
        ): Boolean {
            val uri = request.url
            val scheme = uri.scheme?.lowercase().orEmpty()
            if (scheme == "enso") {
                handleIncomingDeepLink(uri)
                return true
            }
            if ((scheme == "http" || scheme == "https") &&
                !EnsoAssetServer.APP_DOMAIN.equals(uri.host, ignoreCase = true)
            ) {
                if (request.isForMainFrame) {
                    host.onOpenExternalUrl(uri)
                    return true
                }
            }
            return false
        }

        override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
            webPageLoaded = false
            backend.markWebUnloaded()
            backend.closeAllWs(1001, "page-unloaded")
            if (!documentStartScriptInstalled) {
                evalJs(bootstrapJs)
            }
        }

        override fun onPageFinished(view: WebView, url: String?) {
            webPageLoaded = true
            pushInsetsToWeb(lastInsets)
            publishPipState(pipActive, pipAuto, pipAspect)
            backend.markWebReady()
            handOffPendingShares()

            pendingSecretaryId?.let { secId ->
                val path = url?.let { Uri.parse(it).path }.orEmpty()
                if (path == "/desk" || path == "/desk.html") {
                    pendingSecretaryId = null
                    evalJs(
                        "window.dispatchEvent(new CustomEvent('enso:open-secretary', { detail: { secretaryId: ${JSONObject.quote(secId)} } }));"
                    )
                }
            }
            pendingSessionId?.let { sid ->
                pendingSessionId = null
                evalJs(
                    "window.dispatchEvent(new CustomEvent('enso:open-session', { detail: { sessionId: ${JSONObject.quote(sid)} } }));"
                )
            }
        }
    }

    private inner class ShellWebChromeClient : WebChromeClient() {
        override fun onShowFileChooser(
            webView: WebView,
            filePathCallback: ValueCallback<Array<Uri>>,
            fileChooserParams: FileChooserParams,
        ): Boolean {
            return host.onLaunchFileChooser(filePathCallback, fileChooserParams)
        }

        override fun onPermissionRequest(request: PermissionRequest) {
            host.onWebPermissionRequest(request)
        }

        override fun onJsAlert(
            view: WebView,
            url: String?,
            message: String?,
            result: JsResult,
        ): Boolean {
            AlertDialog.Builder(context)
                .setMessage(message ?: "")
                .setPositiveButton("确定") { _, _ -> result.confirm() }
                .setOnCancelListener { result.cancel() }
                .show()
            return true
        }

        override fun onJsConfirm(
            view: WebView,
            url: String?,
            message: String?,
            result: JsResult,
        ): Boolean {
            AlertDialog.Builder(context)
                .setMessage(message ?: "")
                .setPositiveButton("确定") { _, _ -> result.confirm() }
                .setNegativeButton("取消") { _, _ -> result.cancel() }
                .setOnCancelListener { result.cancel() }
                .show()
            return true
        }

        override fun onJsPrompt(
            view: WebView,
            url: String?,
            message: String?,
            defaultValue: String?,
            result: JsPromptResult,
        ): Boolean {
            val input = EditText(context).apply { setText(defaultValue ?: "") }
            AlertDialog.Builder(context)
                .setMessage(message ?: "")
                .setView(input)
                .setPositiveButton("确定") { _, _ -> result.confirm(input.text?.toString() ?: "") }
                .setNegativeButton("取消") { _, _ -> result.cancel() }
                .setOnCancelListener { result.cancel() }
                .show()
            return true
        }
    }
}
