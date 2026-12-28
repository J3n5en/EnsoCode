package com.ensocode.app.web

import org.junit.Assert.assertTrue
import org.junit.Test

class EnsoNativeBridgeTest {

    @Test
    fun bootstrapJsReflectsBackendCapabilitiesAndExposesFullContract() {
        val js = EnsoNativeBridge.buildBootstrapJavaScript(
            NativeBridgeCapabilities(
                quic = true,
                hedgedWs = true,
                keepAlive = true,
                localNotify = true,
            )
        )
        assertTrue(js.contains("platform: 'android'"))
        assertTrue(js.contains("quic: true"))
        assertTrue(js.contains("hedgedWs: true"))
        assertTrue(js.contains("keepAlive: true"))
        assertTrue(js.contains("localNotify: true"))
        assertTrue(js.contains("pip: false"))
        assertTrue(js.contains("remoteScreen: true"))
        assertTrue(js.contains("appUpdate: true"))
        assertTrue(js.contains("getNotificationPermission:"))
        assertTrue(js.contains("requestNotificationPermission:"))
        assertTrue(js.contains("setSystemBarStyle:"))
        assertTrue(js.contains("setRemoteScreenActive:"))
        assertTrue(js.contains("enterScreenPip:"))
        assertTrue(js.contains("readClipboard:"))
        assertTrue(js.contains("writeClipboard:"))
        assertTrue(js.contains("checkAppUpdate:"))
    }

    @Test
    fun backPressedDispatchTargetsTopWindowFirstAndGuardsIframeFallback() {
        val js = EnsoNativeBridge.BACK_PRESSED_DISPATCH_JS
        val topIdx = js.indexOf("fire(window);")
        val iframeIdx = js.indexOf("#frames iframe")
        assertTrue("Expected fire(window) before #frames iframe fallback", topIdx in 0 until iframeIdx)
        assertTrue("Expected !window.__deskBoot guard before iframe fallback", js.contains("!prevented && !window.__deskBoot"))
    }
}
