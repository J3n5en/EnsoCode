package com.ensocode.app.ui

import android.Manifest
import android.app.PictureInPictureParams
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Rect
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.OpenableColumns
import android.provider.Settings
import android.util.Rational
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.widget.FrameLayout
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.ensocode.app.bridge.EnsoTransportRegistry
import com.ensocode.app.bridge.NativeTransportBackend
import com.ensocode.app.qr.QrScannerActivity
import com.ensocode.app.share.ShareInboxFileInput
import com.ensocode.app.share.ShareInboxStore
import com.ensocode.app.web.EnsoWebShellController
import com.ensocode.app.web.InsetsPayload
import com.ensocode.app.web.RemoteScreenOptions
import com.ensocode.app.web.SystemBarStyleRequest
import com.ensocode.app.web.WebShellHost
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity(), WebShellHost {

    private lateinit var rootContainer: FrameLayout
    private lateinit var webView: WebView
    private lateinit var backend: NativeTransportBackend
    private lateinit var shareInbox: ShareInboxStore
    private lateinit var controller: EnsoWebShellController

    private val shareExecutor = Executors.newSingleThreadExecutor()

    private var pendingQrCallback: ((String?) -> Unit)? = null
    private var pendingFileChooserCallback: ValueCallback<Array<Uri>>? = null
    private var pendingWebPermissionRequest: PermissionRequest? = null
    private var pendingNotificationPermissionCallback: ((Boolean) -> Unit)? = null

    private val notificationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { _ ->
        val cb = pendingNotificationPermissionCallback
        pendingNotificationPermissionCallback = null
        cb?.invoke(onGetNotificationPermission())
    }

    private var remoteScreenActive = false
    private var remoteScreenOpts = RemoteScreenOptions()
    private var pipAutoEnabled = false
    private var pipAspectWidth = 16
    private var pipAspectHeight = 9
    private var lastPointerButtons = 0

    private val qrLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val cb = pendingQrCallback
        pendingQrCallback = null
        val payload = if (result.resultCode == RESULT_OK) {
            result.data?.getStringExtra(QrScannerActivity.EXTRA_QR_RESULT)
        } else {
            null
        }
        cb?.invoke(payload)
    }

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val cb = pendingFileChooserCallback
        pendingFileChooserCallback = null
        if (cb == null) return@registerForActivityResult
        val data = result.data
        val uris = if (result.resultCode == RESULT_OK && data != null) {
            val clip = data.clipData
            if (clip != null && clip.itemCount > 0) {
                Array(clip.itemCount) { clip.getItemAt(it).uri }
            } else {
                WebChromeClient.FileChooserParams.parseResult(result.resultCode, data)
            }
        } else {
            null
        }
        cb.onReceiveValue(uris)
    }

    private val runtimePermissionsLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { grants ->
        val req = pendingWebPermissionRequest
        pendingWebPermissionRequest = null
        if (req == null) return@registerForActivityResult
        val allowed = req.resources.filter { res ->
            when (res) {
                PermissionRequest.RESOURCE_AUDIO_CAPTURE -> grants[Manifest.permission.RECORD_AUDIO] == true
                PermissionRequest.RESOURCE_VIDEO_CAPTURE -> grants[Manifest.permission.CAMERA] == true
                else -> true
            }
        }
        if (allowed.isNotEmpty()) {
            req.grant(allowed.toTypedArray())
        } else {
            req.deny()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        WindowCompat.setDecorFitsSystemWindows(window, false)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            window.attributes = window.attributes.apply {
                layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
            }
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            window.attributes = window.attributes.apply {
                layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            }
        }

        rootContainer = FrameLayout(this).apply {
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
            setBackgroundColor(Color.parseColor("#18181B"))
        }
        webView = WebView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            )
            isFocusable = true
            isFocusableInTouchMode = true
        }
        rootContainer.addView(webView)
        setContentView(rootContainer)

        setupInsetsListener()
        setupCapturedPointerListener()
        setupBackPressedHandler()

        shareInbox = ShareInboxStore(filesDir)
        backend = EnsoTransportRegistry.resolve(applicationContext)
        controller = EnsoWebShellController(
            context = this,
            webView = webView,
            backend = backend,
            shareInbox = shareInbox,
            host = this,
        )
        controller.initialize()

        handleIntent(intent)
        controller.loadInitialPage()
        requestNotificationPermissionIfNeeded()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        controller.onForeground()
        if (remoteScreenActive && remoteScreenOpts.capturePointer) {
            webView.requestFocus()
            webView.requestPointerCapture()
        }
    }

    override fun onPause() {
        super.onPause()
        if (!isInPictureInPictureMode) {
            controller.onBackground()
        }
    }

    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        if (pipAutoEnabled && Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            tryEnterPictureInPicture()
        }
    }

    override fun onPictureInPictureModeChanged(
        isInPictureInPictureMode: Boolean,
        newConfig: Configuration,
    ) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
        controller.publishPipState(active = isInPictureInPictureMode)
    }

    override fun onDestroy() {
        shareExecutor.shutdownNow()
        controller.destroy()
        super.onDestroy()
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (remoteScreenActive) {
            val action = event.action
            if (action == KeyEvent.ACTION_DOWN || action == KeyEvent.ACTION_UP) {
                val ctrl = event.isCtrlPressed
                val alt = event.isAltPressed
                val shift = event.isShiftPressed
                val meta = event.isMetaPressed
                if (HardwareKeyMapper.shouldInterceptForRemoteScreen(event.keyCode, ctrl, alt, meta)) {
                    val mapped = HardwareKeyMapper.mapKeyCode(event.keyCode, shift, event.unicodeChar)
                    if (mapped != null) {
                        controller.dispatchNativeKey(
                            type = if (action == KeyEvent.ACTION_DOWN) "down" else "up",
                            code = mapped.code,
                            key = mapped.key,
                            ctrl = ctrl,
                            alt = alt,
                            shift = shift,
                            meta = meta,
                        )
                        return true
                    }
                }
            }
        }
        return super.dispatchKeyEvent(event)
    }

    // --- WebShellHost ---

    override fun onRequestScanQr(onResult: (String?) -> Unit) {
        pendingQrCallback = onResult
        qrLauncher.launch(Intent(this, QrScannerActivity::class.java))
    }

    override fun onSystemBarStyle(style: SystemBarStyleRequest) {
        val insetsCtrl = WindowInsetsControllerCompat(window, window.decorView)
        style.lightStatusBar?.let { insetsCtrl.isAppearanceLightStatusBars = it }
        style.lightNavBar?.let { insetsCtrl.isAppearanceLightNavigationBars = it }
        style.topColor?.let { raw ->
            parseCssColor(raw)?.let { rootContainer.setBackgroundColor(it) }
        }
    }

    override fun onSetScreenOrientation(mode: String) {
        requestedOrientation = when (mode.lowercase()) {
            "landscape" -> ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
            "portrait" -> ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT
            else -> ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        }
    }

    override fun onSetRemoteScreenActive(active: Boolean, opts: RemoteScreenOptions) {
        remoteScreenActive = active
        remoteScreenOpts = if (active) opts else RemoteScreenOptions(
            keepScreenOn = false,
            immersive = false,
            highRefreshRate = false,
            capturePointer = false,
            excludeEdgeGestures = false,
        )

        if (active && opts.keepScreenOn) {
            window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        } else {
            window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }

        applyImmersiveMode(active && opts.immersive)
        applyHighRefreshRate(active && opts.highRefreshRate)
        applyEdgeGestureExclusion(active && opts.excludeEdgeGestures)

        if (active && opts.capturePointer) {
            webView.requestFocus()
            webView.requestPointerCapture()
        } else if (webView.hasPointerCapture()) {
            webView.releasePointerCapture()
        }
    }

    override fun onEnterScreenPip(width: Int?, height: Int?, onResult: (Boolean) -> Unit) {
        if (width != null && height != null && width > 0 && height > 0) {
            pipAspectWidth = width
            pipAspectHeight = height
        }
        val ok = tryEnterPictureInPicture()
        onResult(ok)
    }

    override fun onExitScreenPip() {
        if (isInPictureInPictureMode) {
            val intent = Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_REORDER_TO_FRONT or Intent.FLAG_ACTIVITY_SINGLE_TOP
            }
            startActivity(intent)
        }
    }

    override fun onSetPipAuto(enabled: Boolean) {
        pipAutoEnabled = enabled
        updatePipParamsIfSupported()
    }

    override fun onSetPipAspect(aspect: String) {
        when (aspect.lowercase()) {
            "square" -> {
                pipAspectWidth = 1
                pipAspectHeight = 1
            }
            "landscape" -> {
                pipAspectWidth = 16
                pipAspectHeight = 9
            }
            else -> {
                pipAspectWidth = 9
                pipAspectHeight = 16
            }
        }
        updatePipParamsIfSupported()
    }

    override fun onLaunchFileChooser(
        filePathCallback: ValueCallback<Array<Uri>>,
        params: WebChromeClient.FileChooserParams,
    ): Boolean {
        pendingFileChooserCallback?.onReceiveValue(null)
        pendingFileChooserCallback = filePathCallback
        return try {
            val intent = params.createIntent()
            if (params.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) {
                intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
            }
            fileChooserLauncher.launch(intent)
            true
        } catch (_: Throwable) {
            pendingFileChooserCallback = null
            false
        }
    }

    override fun onWebPermissionRequest(request: PermissionRequest) {
        val needed = ArrayList<String>()
        for (res in request.resources) {
            if (res == PermissionRequest.RESOURCE_AUDIO_CAPTURE &&
                ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED
            ) {
                needed.add(Manifest.permission.RECORD_AUDIO)
            }
            if (res == PermissionRequest.RESOURCE_VIDEO_CAPTURE &&
                ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED
            ) {
                needed.add(Manifest.permission.CAMERA)
            }
        }
        if (needed.isEmpty()) {
            request.grant(request.resources)
        } else {
            pendingWebPermissionRequest?.deny()
            pendingWebPermissionRequest = request
            runtimePermissionsLauncher.launch(needed.toTypedArray())
        }
    }

    override fun onOpenExternalUrl(url: Uri) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, url).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (_: Throwable) {
        }
    }

    override fun onWakeHost() {
        webView.onResume()
        webView.resumeTimers()
    }

    override fun onGetNotificationPermission(): Boolean {
        val enabled = NotificationManagerCompat.from(this).areNotificationsEnabled()
        if (!enabled) return false
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.POST_NOTIFICATIONS,
            ) == PackageManager.PERMISSION_GRANTED
        } else {
            true
        }
    }

    override fun onRequestNotificationPermission(onResult: (Boolean) -> Unit) {
        if (onGetNotificationPermission()) {
            onResult(true)
            return
        }
        val prefs = getSharedPreferences("enso_shell_prefs", MODE_PRIVATE)
        val askedBefore = prefs.getBoolean("asked_post_notifications", false)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.POST_NOTIFICATIONS,
            ) != PackageManager.PERMISSION_GRANTED &&
            (!askedBefore || shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS))
        ) {
            prefs.edit().putBoolean("asked_post_notifications", true).apply()
            pendingNotificationPermissionCallback = onResult
            notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            return
        }
        try {
            val intent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
            }
            startActivity(intent)
        } catch (_: Throwable) {
        }
        onResult(onGetNotificationPermission())
    }

    // --- Internals ---

    private fun setupInsetsListener() {
        ViewCompat.setOnApplyWindowInsetsListener(rootContainer) { _, windowInsets ->
            val density = resources.displayMetrics.density.coerceAtLeast(1f)
            val bars = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            )
            val ime = windowInsets.getInsets(WindowInsetsCompat.Type.ime())
            controller.updateInsets(
                InsetsPayload(
                    top = bars.top / density,
                    right = bars.right / density,
                    bottom = bars.bottom / density,
                    left = bars.left / density,
                    imeBottom = ime.bottom / density,
                )
            )
            if (remoteScreenActive && remoteScreenOpts.excludeEdgeGestures) {
                applyEdgeGestureExclusion(true)
            }
            windowInsets
        }
    }

    private fun setupCapturedPointerListener() {
        webView.setOnCapturedPointerListener { _, event ->
            when (event.actionMasked) {
                MotionEvent.ACTION_MOVE -> {
                    val dx = event.x
                    val dy = event.y
                    if (dx != 0f || dy != 0f) {
                        controller.dispatchNativePointer(kind = "move", dx = dx, dy = dy)
                    }
                    syncPointerButtonChanges(event.buttonState)
                    true
                }
                MotionEvent.ACTION_BUTTON_PRESS, MotionEvent.ACTION_DOWN -> {
                    val btn = mapAndroidMouseButton(event.actionButton, event.buttonState)
                    lastPointerButtons = event.buttonState
                    controller.dispatchNativePointer(kind = "down", button = btn)
                    true
                }
                MotionEvent.ACTION_BUTTON_RELEASE, MotionEvent.ACTION_UP -> {
                    val btn = mapAndroidMouseButton(event.actionButton, lastPointerButtons xor event.buttonState)
                    lastPointerButtons = event.buttonState
                    controller.dispatchNativePointer(kind = "up", button = btn)
                    true
                }
                MotionEvent.ACTION_SCROLL -> {
                    val vScroll = event.getAxisValue(MotionEvent.AXIS_VSCROLL)
                    val hScroll = event.getAxisValue(MotionEvent.AXIS_HSCROLL)
                    controller.dispatchNativePointer(
                        kind = "wheel",
                        deltaX = hScroll * -120f,
                        deltaY = vScroll * -120f,
                    )
                    true
                }
                else -> false
            }
        }
    }

    private fun syncPointerButtonChanges(currentButtons: Int) {
        val diff = currentButtons xor lastPointerButtons
        if (diff == 0) return
        val masks = listOf(
            MotionEvent.BUTTON_PRIMARY to 0,
            MotionEvent.BUTTON_TERTIARY to 1,
            MotionEvent.BUTTON_SECONDARY to 2,
        )
        for ((mask, jsBtn) in masks) {
            if ((diff and mask) != 0) {
                val down = (currentButtons and mask) != 0
                controller.dispatchNativePointer(kind = if (down) "down" else "up", button = jsBtn)
            }
        }
        lastPointerButtons = currentButtons
    }

    private fun mapAndroidMouseButton(actionButton: Int, mask: Int): Int = when {
        actionButton == MotionEvent.BUTTON_SECONDARY || (mask and MotionEvent.BUTTON_SECONDARY) != 0 -> 2
        actionButton == MotionEvent.BUTTON_TERTIARY || (mask and MotionEvent.BUTTON_TERTIARY) != 0 -> 1
        else -> 0
    }

    private fun setupBackPressedHandler() {
        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    controller.dispatchBackPressed { handled ->
                        if (handled) return@dispatchBackPressed
                        if (webView.canGoBack()) {
                            webView.goBack()
                        } else {
                            val keepAliveOn = backend.supportsKeepAlive && backend.getKeepAliveStatus().enabled
                            if (keepAliveOn) {
                                moveTaskToBack(true)
                            } else {
                                finish()
                            }
                        }
                    }
                }
            },
        )
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus && remoteScreenActive && remoteScreenOpts.immersive) {
            applyImmersiveMode(true)
        }
    }

    private fun applyImmersiveMode(immersive: Boolean) {
        val ctrl = WindowInsetsControllerCompat(window, window.decorView)
        if (immersive) {
            ctrl.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            ctrl.hide(WindowInsetsCompat.Type.systemBars())
        } else {
            ctrl.show(WindowInsetsCompat.Type.systemBars())
        }
    }

    private fun applyHighRefreshRate(enable: Boolean) {
        val attrs = window.attributes
        if (!enable) {
            if (attrs.preferredDisplayModeId != 0) {
                attrs.preferredDisplayModeId = 0
                window.attributes = attrs
            }
            return
        }
        val currentDisplay = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            display
        } else {
            @Suppress("DEPRECATION")
            windowManager.defaultDisplay
        } ?: return
        val currentMode = currentDisplay.mode ?: return
        val bestMode = currentDisplay.supportedModes
            .filter {
                it.physicalWidth == currentMode.physicalWidth &&
                    it.physicalHeight == currentMode.physicalHeight
            }
            .maxByOrNull { it.refreshRate }
            ?: return
        if (attrs.preferredDisplayModeId != bestMode.modeId) {
            attrs.preferredDisplayModeId = bestMode.modeId
            window.attributes = attrs
        }
    }

    private fun applyEdgeGestureExclusion(enable: Boolean) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return
        if (!enable) {
            ViewCompat.setSystemGestureExclusionRects(rootContainer, emptyList())
            return
        }
        rootContainer.post {
            val w = rootContainer.width
            val h = rootContainer.height
            if (w <= 0 || h <= 0) return@post
            val density = resources.displayMetrics.density
            val edgeWidth = (24 * density).toInt()
            // Android enforces a 200dp vertical exclusion cap per edge
            val bandHeight = minOf(h, (200 * density).toInt())
            val top = (h - bandHeight) / 2
            val bottom = top + bandHeight
            val rects = listOf(
                Rect(0, top, edgeWidth, bottom),
                Rect(w - edgeWidth, top, w, bottom),
            )
            ViewCompat.setSystemGestureExclusionRects(rootContainer, rects)
        }
    }

    private fun buildPipParams(): PictureInPictureParams {
        val aspect = clampedPipRatio(pipAspectWidth, pipAspectHeight)
        val builder = PictureInPictureParams.Builder().setAspectRatio(aspect)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setAutoEnterEnabled(pipAutoEnabled)
            builder.setSeamlessResizeEnabled(true)
        }
        return builder.build()
    }

    private fun updatePipParamsIfSupported() {
        if (!packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)) return
        try {
            setPictureInPictureParams(buildPipParams())
        } catch (_: Throwable) {
        }
    }

    private fun tryEnterPictureInPicture(): Boolean {
        if (!packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)) return false
        return try {
            enterPictureInPictureMode(buildPipParams())
        } catch (_: Throwable) {
            false
        }
    }

    private fun clampedPipRatio(width: Int, height: Int): Rational {
        val w = width.coerceAtLeast(1).toFloat()
        val h = height.coerceAtLeast(1).toFloat()
        val ratio = (w / h).coerceIn(0.45f, 2.35f)
        return Rational((ratio * 1000).toInt(), 1000)
    }

    private fun handleIntent(intent: Intent?) {
        if (intent == null) return
        when (intent.action) {
            Intent.ACTION_VIEW -> {
                intent.data?.let { controller.handleIncomingDeepLink(it) }
            }
            Intent.ACTION_SEND -> handleShareIntent(intent, multiple = false)
            Intent.ACTION_SEND_MULTIPLE -> handleShareIntent(intent, multiple = true)
            else -> {
                intent.getStringExtra("enso_session_id")?.takeIf { it.isNotBlank() }?.let {
                    controller.onOpenSession(it)
                }
            }
        }
    }

    private fun handleShareIntent(intent: Intent, multiple: Boolean) {
        val rawText = intent.getStringExtra(Intent.EXTRA_TEXT)
        val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT)
        val uris = ArrayList<Uri>()
        if (multiple) {
            @Suppress("DEPRECATION")
            val list = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
            } else {
                intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM)
            }
            if (list != null) uris.addAll(list)
        } else {
            @Suppress("DEPRECATION")
            val single = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
            } else {
                intent.getParcelableExtra(Intent.EXTRA_STREAM)
            }
            if (single != null) uris.add(single)
        }

        val mimeHint = intent.type ?: "application/octet-stream"
        shareExecutor.execute {
            val urls = ArrayList<String>()
            val cleanedText = rawText?.trim()?.takeIf { it.isNotEmpty() }
            if (cleanedText != null && (cleanedText.startsWith("http://") || cleanedText.startsWith("https://")) && !cleanedText.contains(" ")) {
                urls.add(cleanedText)
            }
            val finalText = when {
                urls.isNotEmpty() -> subject?.trim()?.takeIf { it.isNotEmpty() }
                cleanedText != null && !subject.isNullOrBlank() && !cleanedText.contains(subject) -> "$subject\n$cleanedText"
                else -> cleanedText ?: subject?.trim()?.takeIf { it.isNotEmpty() }
            }

            val files = ArrayList<ShareInboxFileInput>()
            var remainingBudget = ShareInboxStore.MAX_TOTAL_BYTES
            for ((idx, uri) in uris.take(ShareInboxStore.MAX_ATTACHMENTS).withIndex()) {
                val resolvedMime = contentResolver.getType(uri) ?: mimeHint
                val name = queryDisplayName(uri) ?: "shared-${idx + 1}"
                val bytes = try {
                    contentResolver.openInputStream(uri)?.use { input ->
                        val data = input.readBytes()
                        if (data.size <= ShareInboxStore.MAX_ATTACHMENT_BYTES && data.size <= remainingBudget) {
                            remainingBudget -= data.size
                            data
                        } else null
                    }
                } catch (_: Throwable) {
                    null
                }
                if (bytes != null && bytes.isNotEmpty()) {
                    files.add(ShareInboxFileInput(fileName = name, mimeType = resolvedMime, data = bytes))
                }
            }

            if (finalText == null && urls.isEmpty() && files.isEmpty()) return@execute
            try {
                val item = shareInbox.save(text = finalText, urls = urls, files = files)
                runOnUiThread { controller.enqueueShareItem(item.id) }
            } catch (_: Throwable) {
            }
        }
    }

    private fun queryDisplayName(uri: Uri): String? {
        return try {
            contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
                if (cursor.moveToFirst()) cursor.getString(0) else null
            }
        } catch (_: Throwable) {
            null
        }
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            runtimePermissionsLauncher.launch(arrayOf(Manifest.permission.POST_NOTIFICATIONS))
        }
    }

    private fun parseCssColor(raw: String): Int? {
        val trimmed = raw.trim()
        if (trimmed.startsWith("#")) {
            return try {
                Color.parseColor(trimmed)
            } catch (_: Throwable) {
                null
            }
        }
        val rgbMatch = Regex("rgba?\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)").find(trimmed)
        if (rgbMatch != null) {
            val r = rgbMatch.groupValues[1].toIntOrNull()?.coerceIn(0, 255) ?: return null
            val g = rgbMatch.groupValues[2].toIntOrNull()?.coerceIn(0, 255) ?: return null
            val b = rgbMatch.groupValues[3].toIntOrNull()?.coerceIn(0, 255) ?: return null
            return Color.rgb(r, g, b)
        }
        return null
    }
}
