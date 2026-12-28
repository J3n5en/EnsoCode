package com.ensocode.app.share

import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class ShareInboxStoreTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    @Test
    fun saveLoadWireJsonAndRemoveRoundTrip() {
        val store = ShareInboxStore(tempFolder.root)
        val payload = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47)
        val item = store.save(
            text = "Check this screenshot",
            urls = listOf("https://example.com/a", "https://example.com/a"),
            files = listOf(
                ShareInboxFileInput("../weird name!.png", "image/png", payload),
                ShareInboxFileInput("../weird name!.png", "image/png", payload),
            ),
            id = "share-item-1",
            nowMs = 1_700_000_000_000L,
        )

        assertEquals(1, item.urls.size)
        assertEquals(2, item.attachments.size)
        assertEquals("weird_name.png", item.attachments[0].fileName)
        assertEquals("weird_name-2.png", item.attachments[1].fileName)
        assertTrue(item.attachments[0].isImage)

        val loaded = store.load("share-item-1")
        assertNotNull(loaded)
        assertEquals("Check this screenshot", loaded!!.text)
        assertArrayEquals(payload, store.loadAttachmentData("share-item-1", "weird_name.png"))

        val wire = JSONObject(ShareInboxStore.buildShareHandoffWireJson(loaded, actionId = "act-1"))
        assertEquals("act-1", wire.getString("id"))
        assertEquals("share-handoff", wire.getString("type"))
        assertEquals("share-item-1", wire.getString("shareId"))
        assertEquals(
            "/__enso-share/share-item-1/weird_name.png",
            wire.getJSONArray("attachments").getJSONObject(0).getString("url"),
        )

        store.remove("share-item-1")
        assertNull(store.load("share-item-1"))
    }

    @Test
    fun parseLocalAssetPathRejectsTraversal() {
        assertEquals(
            "abc_1" to "photo.png",
            ShareInboxStore.parseLocalAssetPath("/__enso-share/abc_1/photo.png"),
        )
        assertNull(ShareInboxStore.parseLocalAssetPath("/__enso-share/../secret.txt"))
        assertNull(ShareInboxStore.parseLocalAssetPath("/__enso-share/abc/..hidden"))
        assertNull(ShareInboxStore.parseLocalAssetPath("/other/abc/photo.png"))
    }
}
