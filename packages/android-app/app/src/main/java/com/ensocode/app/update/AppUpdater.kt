package com.ensocode.app.update

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import com.ensocode.app.BuildConfig
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.URLDecoder
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

data class AndroidUpdateFeed(
    val versionName: String,
    val versionCode: Int,
    val channel: String,
    val url: String,
    val sha256: String?,
    val sizeBytes: Long,
    val releaseNotes: String,
    val publishedAt: String?,
)

data class AppUpdateCheckResult(
    val available: Boolean,
    val versionName: String? = null,
    val versionCode: Int? = null,
    val releaseNotes: String? = null,
    val sizeBytes: Long? = null,
    val apkUrl: String? = null,
    val sha256: String? = null,
    val error: String? = null,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("available", available)
        versionName?.let { put("versionName", it) }
        versionCode?.let { put("versionCode", it) }
        releaseNotes?.let { put("releaseNotes", it) }
        sizeBytes?.let { put("sizeBytes", it) }
        apkUrl?.let { put("apkUrl", it) }
        sha256?.let { put("sha256", it) }
        error?.let { put("error", it) }
    }
}

data class AppUpdateProgress(
    val phase: String,
    val progress: Double? = null,
    val message: String? = null,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("phase", phase)
        progress?.let { put("progress", it) }
        message?.let { put("message", it) }
    }
}

/**
 * Pure version parsing, feed parsing, mirror resolution, and SHA-256 verification helpers.
 */
object AppUpdateLogic {
    const val REPO_OWNER = "J3n5en"
    const val REPO_NAME = "EnsoCode"
    const val STABLE_FEED_URL =
        "https://github.com/$REPO_OWNER/$REPO_NAME/releases/latest/download/latest-android.json"
    const val RELEASES_ATOM_URL =
        "https://github.com/$REPO_OWNER/$REPO_NAME/releases.atom"
    const val GITHUB_RELEASES_API_URL =
        "https://api.github.com/repos/$REPO_OWNER/$REPO_NAME/releases?per_page=15"

    private val ATOM_ENTRY_REGEX = Regex("<entry\\b[^>]*>(.*?)</entry>", setOf(RegexOption.DOT_MATCHES_ALL, RegexOption.IGNORE_CASE))
    private val ATOM_TAG_HREF_REGEX = Regex("""href=["']https?://[^"']+/releases/tag/([^"'/?#]+)["']""", RegexOption.IGNORE_CASE)
    private val ATOM_TAG_ID_REGEX = Regex("""<id>\s*tag:github\.com,2008:Repository/[^/]+/([^<\s]+)\s*</id>""", RegexOption.IGNORE_CASE)

    data class ParsedSemver(
        val major: Int,
        val minor: Int,
        val patch: Int,
        val prerelease: List<String>,
    ) : Comparable<ParsedSemver> {
        override fun compareTo(other: ParsedSemver): Int {
            if (major != other.major) return major.compareTo(other.major)
            if (minor != other.minor) return minor.compareTo(other.minor)
            if (patch != other.patch) return patch.compareTo(other.patch)
            if (prerelease.isEmpty() && other.prerelease.isEmpty()) return 0
            if (prerelease.isEmpty()) return 1 // release > prerelease
            if (other.prerelease.isEmpty()) return -1
            val len = maxOf(prerelease.size, other.prerelease.size)
            for (i in 0 until len) {
                val a = prerelease.getOrNull(i) ?: return -1
                val b = other.prerelease.getOrNull(i) ?: return 1
                val aNum = a.toLongOrNull()
                val bNum = b.toLongOrNull()
                val cmp = when {
                    aNum != null && bNum != null -> aNum.compareTo(bNum)
                    aNum != null -> -1 // numeric identifiers have lower precedence than non-numeric
                    bNum != null -> 1
                    else -> a.compareTo(b)
                }
                if (cmp != 0) return cmp
            }
            return 0
        }
    }

    fun parseSemver(raw: String): ParsedSemver? {
        val cleaned = raw.trim().removePrefix("v").removePrefix("V").substringBefore('+')
        if (cleaned.isEmpty()) return null
        val corePart = cleaned.substringBefore('-')
        val prePart = if (cleaned.contains('-')) cleaned.substringAfter('-') else ""
        val nums = corePart.split('.')
        if (nums.isEmpty()) return null
        val major = nums.getOrNull(0)?.toIntOrNull() ?: return null
        val minor = nums.getOrNull(1)?.toIntOrNull() ?: 0
        val patch = nums.getOrNull(2)?.toIntOrNull() ?: 0
        val pre = if (prePart.isEmpty()) emptyList() else prePart.split('.').filter { it.isNotEmpty() }
        return ParsedSemver(major, minor, patch, pre)
    }

    fun compareVersions(a: String, b: String): Int {
        val pa = parseSemver(a)
        val pb = parseSemver(b)
        if (pa != null && pb != null) return pa.compareTo(pb)
        return a.trim().compareTo(b.trim())
    }

    fun isPrereleaseTag(tag: String): Boolean =
        parseSemver(tag)?.prerelease?.isNotEmpty() == true

    fun feedUrlForTag(tag: String): String {
        val fileName = if (isPrereleaseTag(tag)) "beta-android.json" else "latest-android.json"
        return "https://github.com/$REPO_OWNER/$REPO_NAME/releases/download/$tag/$fileName"
    }

    /**
     * Parses release tags in publish order from GitHub's public `releases.atom` feed
     * (served on github.com without the 60 req/hr unauthenticated API rate limit).
     */
    fun parseReleasesAtomTags(xml: String, channel: String, limit: Int = 5): List<String> {
        if (xml.isBlank() || limit <= 0) return emptyList()
        val wantPrerelease = channel == "beta"
        val tags = LinkedHashSet<String>()
        for (entryMatch in ATOM_ENTRY_REGEX.findAll(xml)) {
            val entry = entryMatch.groupValues[1]
            val rawTag = ATOM_TAG_HREF_REGEX.find(entry)?.groupValues?.getOrNull(1)
                ?: ATOM_TAG_ID_REGEX.find(entry)?.groupValues?.getOrNull(1)
                ?: continue
            val tag = try {
                URLDecoder.decode(rawTag, "UTF-8").trim()
            } catch (_: Throwable) {
                rawTag.trim()
            }
            if (tag.isEmpty()) continue
            if (!wantPrerelease && isPrereleaseTag(tag)) continue
            tags.add(tag)
            if (tags.size >= limit) break
        }
        return tags.toList()
    }

    fun isUpdateAvailable(
        currentVersionName: String,
        currentVersionCode: Int,
        remoteVersionName: String,
        remoteVersionCode: Int,
    ): Boolean {
        if (remoteVersionCode > 0 && currentVersionCode > 0 && remoteVersionCode != currentVersionCode) {
            val semverCmp = compareVersions(remoteVersionName, currentVersionName)
            if (semverCmp != 0) return semverCmp > 0
            return remoteVersionCode > currentVersionCode
        }
        return compareVersions(remoteVersionName, currentVersionName) > 0
    }

    fun parseFeedJson(json: String, defaultChannel: String = "stable"): AndroidUpdateFeed? {
        val obj = try {
            JSONObject(json)
        } catch (_: Throwable) {
            return null
        }
        val versionName = obj.optString("versionName", "").ifBlank {
            obj.optString("version", "")
        }.trim()
        val url = obj.optString("url", "").ifBlank {
            obj.optString("apkUrl", "")
        }.trim()
        if (versionName.isEmpty() || url.isEmpty()) return null
        val versionCode = obj.optInt("versionCode", 0)
        val channel = obj.optString("channel", defaultChannel).trim().ifEmpty { defaultChannel }
        val sha256 = obj.optString("sha256", "").trim().lowercase().takeIf { it.isNotEmpty() }
        val size = when {
            obj.has("size") -> obj.optLong("size", 0L)
            obj.has("sizeBytes") -> obj.optLong("sizeBytes", 0L)
            else -> 0L
        }
        val notes = obj.optString("releaseNotes", "").ifBlank { obj.optString("body", "") }
        val publishedAt = obj.optString("publishedAt", "").trim().takeIf { it.isNotEmpty() }
        return AndroidUpdateFeed(
            versionName = versionName,
            versionCode = versionCode,
            channel = channel,
            url = url,
            sha256 = sha256,
            sizeBytes = size,
            releaseNotes = notes,
            publishedAt = publishedAt,
        )
    }

    fun parseGitHubReleasesFallback(json: String, channel: String): AndroidUpdateFeed? {
        val releases = try {
            JSONArray(json)
        } catch (_: Throwable) {
            return null
        }
        val wantPrerelease = channel == "beta"
        for (i in 0 until releases.length()) {
            val rel = releases.optJSONObject(i) ?: continue
            if (rel.optBoolean("draft", false)) continue
            val isPre = rel.optBoolean("prerelease", false)
            if (!wantPrerelease && isPre) continue
            val assets = rel.optJSONArray("assets") ?: continue
            var apkAsset: JSONObject? = null
            for (j in 0 until assets.length()) {
                val asset = assets.optJSONObject(j) ?: continue
                val name = asset.optString("name", "")
                if (name.endsWith(".apk", ignoreCase = true) && !name.contains("unsigned", ignoreCase = true)) {
                    apkAsset = asset
                }
            }
            val chosen = apkAsset ?: continue
            val downloadUrl = chosen.optString("browser_download_url", "").trim()
            if (downloadUrl.isEmpty()) continue
            val tag = rel.optString("tag_name", "").trim().removePrefix("v")
            if (tag.isEmpty()) continue
            val shaFromDigest = chosen.optString("digest", "")
                .removePrefix("sha256:")
                .trim()
                .lowercase()
                .takeIf { it.length == 64 }
            return AndroidUpdateFeed(
                versionName = tag,
                versionCode = 0,
                channel = if (isPre) "beta" else "stable",
                url = downloadUrl,
                sha256 = shaFromDigest,
                sizeBytes = chosen.optLong("size", 0L),
                releaseNotes = rel.optString("body", ""),
                publishedAt = rel.optString("published_at", "").takeIf { it.isNotEmpty() },
            )
        }
        return null
    }

    fun applyMirrorPrefix(rawUrl: String, mirrorPrefix: String?): String {
        val trimmedUrl = rawUrl.trim()
        val prefix = mirrorPrefix?.trim().orEmpty()
        if (prefix.isEmpty() || !trimmedUrl.startsWith("https://github.com/")) {
            return trimmedUrl
        }
        val normalizedPrefix = if (prefix.endsWith("/")) prefix else "$prefix/"
        return normalizedPrefix + trimmedUrl
    }

    fun computeSha256Hex(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        val buf = ByteArray(16 * 1024)
        FileInputStream(file).use { input ->
            while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                digest.update(buf, 0, n)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    fun verifySha256(file: File, expectedSha256: String?): Boolean {
        val expected = expectedSha256?.trim()?.lowercase().orEmpty()
        if (expected.isEmpty()) return true
        return computeSha256Hex(file).equals(expected, ignoreCase = true)
    }
}

class AppUpdater(
    private val context: Context,
    private val onProgress: (AppUpdateProgress) -> Unit,
) {
    private val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val client = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .followRedirects(true)
        .build()

    @Volatile
    private var latestFeed: AndroidUpdateFeed? = null

    fun getChannel(): String {
        val saved = prefs.getString(KEY_CHANNEL, null)
        if (saved == "stable" || saved == "beta") return saved
        return if (BuildConfig.VERSION_NAME.contains("-beta", ignoreCase = true)) "beta" else "stable"
    }

    fun setChannel(channel: String) {
        val normalized = if (channel == "beta") "beta" else "stable"
        prefs.edit().putString(KEY_CHANNEL, normalized).apply()
        latestFeed = null
    }

    fun getAppVersionJson(): JSONObject = JSONObject().apply {
        put("versionName", BuildConfig.VERSION_NAME)
        put("versionCode", BuildConfig.VERSION_CODE)
        put("channel", getChannel())
    }

    fun checkUpdate(mirrorPrefix: String? = null): AppUpdateCheckResult {
        onProgress(AppUpdateProgress("checking", null, "正在检查更新…"))
        val channel = getChannel()
        val outcome = fetchFeed(channel, mirrorPrefix)
        val feed = outcome.feed
        if (feed == null) {
            val code = outcome.error ?: "feed-unavailable"
            val message = outcome.message ?: "无法获取更新清单"
            onProgress(AppUpdateProgress("error", null, message))
            return AppUpdateCheckResult(available = false, error = code)
        }
        latestFeed = feed
        val available = AppUpdateLogic.isUpdateAvailable(
            currentVersionName = BuildConfig.VERSION_NAME,
            currentVersionCode = BuildConfig.VERSION_CODE,
            remoteVersionName = feed.versionName,
            remoteVersionCode = feed.versionCode,
        )
        onProgress(AppUpdateProgress("idle"))
        return AppUpdateCheckResult(
            available = available,
            versionName = feed.versionName,
            versionCode = feed.versionCode,
            releaseNotes = feed.releaseNotes,
            sizeBytes = feed.sizeBytes,
            apkUrl = feed.url,
            sha256 = feed.sha256,
        )
    }

    fun downloadAndInstall(mirrorPrefix: String? = null): Pair<Boolean, String?> {
        val feed = latestFeed ?: fetchFeed(getChannel(), mirrorPrefix).feed
            ?: return false to "no-update-feed"
        latestFeed = feed

        val downloadUrl = AppUpdateLogic.applyMirrorPrefix(feed.url, mirrorPrefix)
        val updatesDir = File(context.cacheDir, "updates").apply { mkdirs() }
        val apkFile = File(updatesDir, "EnsoCode-${feed.versionName.replace(Regex("[^a-zA-Z0-9._-]"), "_")}.apk")
        val tmpFile = File(updatesDir, "${apkFile.name}.part")

        onProgress(AppUpdateProgress("downloading", 0.0, "正在下载 ${feed.versionName}…"))
        try {
            val req = Request.Builder().url(downloadUrl).build()
            client.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) {
                    val err = "http-${resp.code}"
                    onProgress(AppUpdateProgress("error", null, "下载失败 ($err)"))
                    return false to err
                }
                val body = resp.body ?: run {
                    onProgress(AppUpdateProgress("error", null, "空响应体"))
                    return false to "empty-body"
                }
                val total = body.contentLength().takeIf { it > 0 } ?: feed.sizeBytes
                var downloaded = 0L
                var lastReported = -1
                val buf = ByteArray(16 * 1024)
                body.byteStream().use { input ->
                    FileOutputStream(tmpFile).use { output ->
                        while (true) {
                            val n = input.read(buf)
                            if (n <= 0) break
                            output.write(buf, 0, n)
                            downloaded += n
                            if (total > 0) {
                                val pct = ((downloaded * 100) / total).toInt().coerceIn(0, 100)
                                if (pct != lastReported) {
                                    lastReported = pct
                                    onProgress(AppUpdateProgress("downloading", pct / 100.0, "正在下载 $pct%"))
                                }
                            }
                        }
                    }
                }
            }
            if (apkFile.exists()) apkFile.delete()
            if (!tmpFile.renameTo(apkFile)) {
                tmpFile.copyTo(apkFile, overwrite = true)
                tmpFile.delete()
            }
        } catch (t: Throwable) {
            tmpFile.delete()
            val msg = t.message ?: "download-failed"
            onProgress(AppUpdateProgress("error", null, msg))
            return false to msg
        }

        onProgress(AppUpdateProgress("verifying", 1.0, "正在校验 APK 完整性…"))
        if (!AppUpdateLogic.verifySha256(apkFile, feed.sha256)) {
            apkFile.delete()
            onProgress(AppUpdateProgress("error", null, "APK SHA-256 校验失败"))
            return false to "sha256-mismatch"
        }

        onProgress(AppUpdateProgress("installing", 1.0, "正在拉起系统安装器…"))
        return launchApkInstall(apkFile)
    }

    private sealed class HttpFetchResult {
        data class Ok(val body: String) : HttpFetchResult()
        data class HttpError(val code: Int) : HttpFetchResult()
        data class NetworkError(val message: String) : HttpFetchResult()
    }

    private data class FetchFeedOutcome(
        val feed: AndroidUpdateFeed? = null,
        val error: String? = null,
        val message: String? = null,
    )

    private fun fetchFeed(channel: String, mirrorPrefix: String?): FetchFeedOutcome {
        var sawRateLimit = false
        var sawNetworkError = false
        var sawNotFound = false

        fun recordFailure(res: HttpFetchResult) {
            when (res) {
                is HttpFetchResult.Ok -> Unit
                is HttpFetchResult.HttpError -> {
                    when (res.code) {
                        403, 429 -> sawRateLimit = true
                        404 -> sawNotFound = true
                    }
                }
                is HttpFetchResult.NetworkError -> sawNetworkError = true
            }
        }

        fun tryFeedJsonUrl(rawUrl: String, defaultChannel: String): AndroidUpdateFeed? {
            val url = AppUpdateLogic.applyMirrorPrefix(rawUrl, mirrorPrefix)
            return when (val res = fetchString(url)) {
                is HttpFetchResult.Ok -> AppUpdateLogic.parseFeedJson(res.body, defaultChannel)
                else -> {
                    recordFailure(res)
                    null
                }
            }
        }

        // 1. Stable channel fast path: GitHub's latest release redirect (no API rate limit)
        if (channel != "beta") {
            tryFeedJsonUrl(AppUpdateLogic.STABLE_FEED_URL, "stable")?.let {
                return FetchFeedOutcome(feed = it)
            }
        }

        // 2. Public releases.atom on github.com (no 60 req/hr API rate limit, mirror-friendly,
        //    fetches the exact tag's beta-android.json / latest-android.json with versionCode & sha256)
        val atomUrl = AppUpdateLogic.applyMirrorPrefix(AppUpdateLogic.RELEASES_ATOM_URL, mirrorPrefix)
        when (val atomRes = fetchString(atomUrl)) {
            is HttpFetchResult.Ok -> {
                val candidateTags = AppUpdateLogic.parseReleasesAtomTags(atomRes.body, channel, limit = 5)
                if (candidateTags.isEmpty()) {
                    sawNotFound = true
                }
                for (tag in candidateTags) {
                    val tagChannel = if (AppUpdateLogic.isPrereleaseTag(tag)) "beta" else "stable"
                    tryFeedJsonUrl(AppUpdateLogic.feedUrlForTag(tag), tagChannel)?.let {
                        return FetchFeedOutcome(feed = it)
                    }
                }
            }
            else -> recordFailure(atomRes)
        }

        // 3. Final fallback: GitHub Releases API
        when (val apiRes = fetchString(AppUpdateLogic.GITHUB_RELEASES_API_URL, githubApi = true)) {
            is HttpFetchResult.Ok -> {
                AppUpdateLogic.parseGitHubReleasesFallback(apiRes.body, channel)?.let {
                    return FetchFeedOutcome(feed = it)
                }
                sawNotFound = true
            }
            else -> recordFailure(apiRes)
        }

        return when {
            sawRateLimit -> FetchFeedOutcome(
                error = "rate-limited",
                message = "GitHub 请求受限，请稍后重试",
            )
            sawNetworkError && !sawNotFound -> FetchFeedOutcome(
                error = "network-error",
                message = "网络连接失败，无法检查更新",
            )
            sawNotFound -> FetchFeedOutcome(
                error = "no-release-for-channel",
                message = if (channel == "stable") "当前正式版暂无安卓安装包" else "当前通道暂无可用安装包",
            )
            else -> FetchFeedOutcome(
                error = "feed-unavailable",
                message = "无法获取更新清单",
            )
        }
    }

    private fun fetchString(url: String, githubApi: Boolean = false): HttpFetchResult = try {
        val builder = Request.Builder().url(url)
        if (githubApi) {
            builder.header("Accept", "application/vnd.github+json")
        }
        client.newCall(builder.build()).execute().use { resp ->
            if (!resp.isSuccessful) {
                HttpFetchResult.HttpError(resp.code)
            } else {
                val text = resp.body?.string()
                if (text != null) HttpFetchResult.Ok(text) else HttpFetchResult.HttpError(resp.code)
            }
        }
    } catch (t: Throwable) {
        HttpFetchResult.NetworkError(t.message ?: "network-error")
    }

    private fun launchApkInstall(apkFile: File): Pair<Boolean, String?> {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !context.packageManager.canRequestPackageInstalls()) {
            val settingsIntent = Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:${context.packageName}"),
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(settingsIntent)
            onProgress(AppUpdateProgress("error", null, "请允许安装未知来源应用后重试"))
            return false to "install-permission-required"
        }
        val uri = FileProvider.getUriForFile(
            context,
            "${context.packageName}.fileprovider",
            apkFile,
        )
        val installIntent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(installIntent)
        return true to null
    }

    companion object {
        private const val PREFS_NAME = "enso_app_updater"
        private const val KEY_CHANNEL = "update_channel"
    }
}
