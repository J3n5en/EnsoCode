package com.ensocode.app.web

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class DeskProxyCacheTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    @Test
    fun extractDeskTunnelPathMatchesIosSpec() {
        assertNull(DeskProxyCache.extractDeskTunnelPath("/desk"))
        assertNull(DeskProxyCache.extractDeskTunnelPath("/desk.html"))
        assertNull(DeskProxyCache.extractDeskTunnelPath("/index.html"))
        assertEquals("r/index.html", DeskProxyCache.extractDeskTunnelPath("/desk/r/pair1/v1/"))
        assertEquals("r/assets/app-a1b2c3d4.js", DeskProxyCache.extractDeskTunnelPath("/desk/r/pair1/v1/assets/app-a1b2c3d4.js"))
        assertEquals("li/foo%20bar.png", DeskProxyCache.extractDeskTunnelPath("/desk/li/pair1/foo%20bar.png"))
    }

    @Test
    fun extractFingerprintedAssetKeyMatchesHashedAssetsOnly() {
        assertEquals(
            "fp/assets/vendor-Ab12Cd34.js",
            DeskProxyCache.extractFingerprintedAssetKey("r/assets/vendor-Ab12Cd34.js"),
        )
        assertNull(DeskProxyCache.extractFingerprintedAssetKey("r/assets/short-1234.js"))
        assertNull(DeskProxyCache.extractFingerprintedAssetKey("r/index.html"))
        assertNull(DeskProxyCache.extractFingerprintedAssetKey("r/assets/sub/vendor-Ab12Cd34.js"))
    }

    @Test
    fun diskCacheEvictsLeastRecentlyUsedEntries() {
        val cache = DeskProxyCache(tempFolder.root, maxCacheBytes = 20L)
        cache.put("k1", "application/javascript", ByteArray(10) { 1 }, nowMs = 1000L)
        cache.put("k2", "application/javascript", ByteArray(10) { 2 }, nowMs = 2000L)
        // Touch k1 so k2 becomes the oldest
        val hit1 = cache.get("k1", nowMs = 3000L)
        assertNotNull(hit1)
        assertArrayEquals(ByteArray(10) { 1 }, hit1!!.body)

        cache.put("k3", "text/css", ByteArray(10) { 3 }, nowMs = 4000L)
        cache.pruneSync()

        assertNotNull(cache.get("k1", nowMs = 5000L))
        assertNull(cache.get("k2", nowMs = 5000L))
        assertNotNull(cache.get("k3", nowMs = 5000L))
    }
}
