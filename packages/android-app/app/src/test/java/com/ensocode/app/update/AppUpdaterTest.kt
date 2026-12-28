package com.ensocode.app.update

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class AppUpdaterTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    @Test
    fun semverComparisonHandlesStableAndBeta() {
        assertTrue(AppUpdateLogic.compareVersions("0.3.16", "0.3.15") > 0)
        assertTrue(AppUpdateLogic.compareVersions("v0.3.16", "0.3.16") == 0)
        assertTrue(AppUpdateLogic.compareVersions("0.3.16", "0.3.16-beta.9") > 0)
        assertTrue(AppUpdateLogic.compareVersions("0.3.16-beta.10", "0.3.16-beta.2") > 0)
        assertTrue(AppUpdateLogic.compareVersions("0.3.15-beta.1", "0.3.15") < 0)
    }

    @Test
    fun isUpdateAvailableUsesSemverAndVersionCodeTieBreak() {
        assertTrue(AppUpdateLogic.isUpdateAvailable("0.3.15", 10, "0.3.16", 11))
        assertTrue(AppUpdateLogic.isUpdateAvailable("0.3.15", 10, "0.3.15", 11))
        assertFalse(AppUpdateLogic.isUpdateAvailable("0.3.15", 10, "0.3.15", 10))
        assertFalse(AppUpdateLogic.isUpdateAvailable("0.3.16", 12, "0.3.15", 15))
    }

    @Test
    fun parseFeedJsonSupportsCanonicalAndVoiceKeyFields() {
        val json = """
            {
              "versionName": "0.3.16",
              "versionCode": 42,
              "channel": "stable",
              "url": "https://github.com/J3n5en/EnsoCode/releases/download/v0.3.16/EnsoCode-0.3.16-android.apk",
              "sha256": "ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789",
              "size": 12345678,
              "releaseNotes": "Fixed edge-to-edge",
              "publishedAt": "2026-12-28T10:00:00Z"
            }
        """.trimIndent()
        val feed = AppUpdateLogic.parseFeedJson(json)
        assertNotNull(feed)
        assertEquals("0.3.16", feed!!.versionName)
        assertEquals(42, feed.versionCode)
        assertEquals("stable", feed.channel)
        assertEquals(12345678L, feed.sizeBytes)
        assertEquals("abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789", feed.sha256)
        assertEquals("Fixed edge-to-edge", feed.releaseNotes)
        assertEquals("2026-12-28T10:00:00Z", feed.publishedAt)
    }

    @Test
    fun parseGitHubReleasesFallbackRespectsChannelAndSkipsUnsigned() {
        val apiJson = """
            [
              {
                "tag_name": "v0.3.17-beta.1",
                "draft": false,
                "prerelease": true,
                "body": "Beta notes",
                "published_at": "2026-12-28T12:00:00Z",
                "assets": [
                  { "name": "EnsoCode-0.3.17-beta.1-android-unsigned.apk", "browser_download_url": "https://github.com/J3n5en/EnsoCode/releases/download/v0.3.17-beta.1/unsigned.apk", "size": 100 },
                  { "name": "EnsoCode-0.3.17-beta.1-android.apk", "browser_download_url": "https://github.com/J3n5en/EnsoCode/releases/download/v0.3.17-beta.1/signed.apk", "size": 555 }
                ]
              },
              {
                "tag_name": "v0.3.16",
                "draft": false,
                "prerelease": false,
                "body": "Stable notes",
                "published_at": "2026-12-27T12:00:00Z",
                "assets": [
                  { "name": "EnsoCode-0.3.16-android.apk", "browser_download_url": "https://github.com/J3n5en/EnsoCode/releases/download/v0.3.16/stable.apk", "size": 999 }
                ]
              }
            ]
        """.trimIndent()

        val stable = AppUpdateLogic.parseGitHubReleasesFallback(apiJson, "stable")
        assertNotNull(stable)
        assertEquals("0.3.16", stable!!.versionName)
        assertEquals("https://github.com/J3n5en/EnsoCode/releases/download/v0.3.16/stable.apk", stable.url)

        val beta = AppUpdateLogic.parseGitHubReleasesFallback(apiJson, "beta")
        assertNotNull(beta)
        assertEquals("0.3.17-beta.1", beta!!.versionName)
        assertEquals("https://github.com/J3n5en/EnsoCode/releases/download/v0.3.17-beta.1/signed.apk", beta.url)

        assertNull(AppUpdateLogic.parseFeedJson("{invalid"))
    }

    @Test
    fun mirrorPrefixAndSha256VerificationWork() {
        val raw = "https://github.com/J3n5en/EnsoCode/releases/download/v0.3.16/app.apk"
        assertEquals(
            "https://ghproxy.example.com/$raw",
            AppUpdateLogic.applyMirrorPrefix(raw, "https://ghproxy.example.com"),
        )
        assertEquals(
            "https://ghproxy.example.com/$raw",
            AppUpdateLogic.applyMirrorPrefix(raw, "https://ghproxy.example.com/"),
        )
        assertEquals(
            "https://cdn.example.com/app.apk",
            AppUpdateLogic.applyMirrorPrefix("https://cdn.example.com/app.apk", "https://ghproxy.example.com"),
        )

        val file = File(tempFolder.root, "sample.apk")
        file.writeBytes("hello-enso-apk".toByteArray())
        val hash = AppUpdateLogic.computeSha256Hex(file)
        assertEquals(64, hash.length)
        assertTrue(AppUpdateLogic.verifySha256(file, hash))
        assertTrue(AppUpdateLogic.verifySha256(file, hash.uppercase()))
        assertFalse(AppUpdateLogic.verifySha256(file, "0".repeat(64)))
    }

    @Test
    fun parseReleasesAtomTagsRespectsChannelOrderAndResolvesFeedUrl() {
        val atomXml = """
            <?xml version="1.0" encoding="UTF-8"?>
            <feed xmlns="http://www.w3.org/2005/Atom">
              <entry>
                <id>tag:github.com,2008:Repository/1347375920/v0.3.16-beta.323</id>
                <link rel="alternate" type="text/html" href="https://github.com/J3n5en/EnsoCode/releases/tag/v0.3.16-beta.323"/>
                <title>0.3.16-beta.323</title>
              </entry>
              <entry>
                <id>tag:github.com,2008:Repository/1347375920/v0.3.16-beta.322</id>
                <link rel="alternate" type="text/html" href="https://github.com/J3n5en/EnsoCode/releases/tag/v0.3.16-beta.322"/>
                <title>0.3.16-beta.322</title>
              </entry>
              <entry>
                <id>tag:github.com,2008:Repository/1347375920/v0.3.16</id>
                <link rel="alternate" type="text/html" href="https://github.com/J3n5en/EnsoCode/releases/tag/v0.3.16"/>
                <title>0.3.16</title>
              </entry>
              <entry>
                <id>tag:github.com,2008:Repository/1347375920/v0.3.15</id>
                <title>0.3.15</title>
              </entry>
            </feed>
        """.trimIndent()

        assertEquals(
            listOf("v0.3.16-beta.323", "v0.3.16-beta.322", "v0.3.16"),
            AppUpdateLogic.parseReleasesAtomTags(atomXml, "beta", limit = 3),
        )
        assertEquals(
            listOf("v0.3.16", "v0.3.15"),
            AppUpdateLogic.parseReleasesAtomTags(atomXml, "stable", limit = 5),
        )
        assertTrue(AppUpdateLogic.isPrereleaseTag("v0.3.16-beta.323"))
        assertFalse(AppUpdateLogic.isPrereleaseTag("v0.3.16"))
        assertEquals(
            "https://github.com/J3n5en/EnsoCode/releases/download/v0.3.16-beta.323/beta-android.json",
            AppUpdateLogic.feedUrlForTag("v0.3.16-beta.323"),
        )
        assertEquals(
            "https://github.com/J3n5en/EnsoCode/releases/download/v0.3.16/latest-android.json",
            AppUpdateLogic.feedUrlForTag("v0.3.16"),
        )
    }
}
