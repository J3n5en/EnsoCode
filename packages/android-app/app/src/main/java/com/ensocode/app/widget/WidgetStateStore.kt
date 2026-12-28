package com.ensocode.app.widget

import android.content.Context
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.nio.charset.StandardCharsets

data class WidgetSessionSummary(
    val id: String,
    val title: String,
    val projectName: String,
    val status: String,
    val pendingCount: Int,
    val unread: Boolean,
)

data class WidgetSnapshotSummary(
    val deviceLabel: String,
    val connectionState: String,
    val runningCount: Int,
    val pendingCount: Int,
    val unreadCount: Int,
    val activeTitle: String?,
    val activeDetail: String?,
    val sessions: List<WidgetSessionSummary>,
)

class WidgetStateStore(private val context: Context) {
    private val stateFile = File(context.filesDir, STATE_FILE_NAME)
    private val avatarsDir = File(context.filesDir, AVATARS_DIR_NAME)

    fun saveSnapshotJson(rawJson: String): WidgetSnapshotSummary? {
        val incoming = try {
            JSONObject(rawJson)
        } catch (_: Throwable) {
            return null
        }

        // Preserve previously persisted secretaries if omitted in incremental snapshot
        if (!incoming.has("secretaries")) {
            loadRawJson()?.optJSONArray("secretaries")?.let { prevSec ->
                incoming.put("secretaries", prevSec)
            }
        }

        try {
            val tmp = File(context.filesDir, "$STATE_FILE_NAME.tmp")
            tmp.writeText(incoming.toString(), StandardCharsets.UTF_8)
            if (!tmp.renameTo(stateFile)) {
                stateFile.writeText(incoming.toString(), StandardCharsets.UTF_8)
                tmp.delete()
            }
        } catch (_: Throwable) {
        }

        return parseSummary(incoming)
    }

    fun loadSummary(): WidgetSnapshotSummary? {
        val raw = loadRawJson() ?: return null
        return parseSummary(raw)
    }

    fun saveAvatar(fileName: String, base64: String) {
        if (!isValidAvatarFileName(fileName) || base64.isEmpty()) return
        val bytes = try {
            Base64.decode(base64, Base64.DEFAULT)
        } catch (_: Throwable) {
            return
        }
        if (bytes.isEmpty() || bytes.size > MAX_AVATAR_BYTES) return
        if (!avatarsDir.exists()) avatarsDir.mkdirs()
        try {
            File(avatarsDir, fileName).writeBytes(bytes)
        } catch (_: Throwable) {
        }
    }

    private fun loadRawJson(): JSONObject? {
        if (!stateFile.isFile) return null
        return try {
            JSONObject(stateFile.readText(StandardCharsets.UTF_8))
        } catch (_: Throwable) {
            null
        }
    }

    private fun parseSummary(obj: JSONObject): WidgetSnapshotSummary {
        val sessionsArr = obj.optJSONArray("sessions") ?: JSONArray()
        val sessions = ArrayList<WidgetSessionSummary>(sessionsArr.length())
        for (i in 0 until sessionsArr.length()) {
            val s = sessionsArr.optJSONObject(i) ?: continue
            val id = s.optString("id", "")
            if (id.isEmpty()) continue
            sessions.add(
                WidgetSessionSummary(
                    id = id,
                    title = s.optString("title", "未命名会话").ifBlank { "未命名会话" },
                    projectName = s.optString("projectName", ""),
                    status = s.optString("status", "idle"),
                    pendingCount = s.optInt("pendingCount", 0),
                    unread = s.optBoolean("unread", false),
                )
            )
        }
        return WidgetSnapshotSummary(
            deviceLabel = obj.optString("deviceLabel", "EnsoCode").ifBlank { "EnsoCode" },
            connectionState = obj.optString("connectionState", "offline"),
            runningCount = obj.optInt("runningCount", 0),
            pendingCount = obj.optInt("pendingCount", 0),
            unreadCount = obj.optInt("unreadCount", 0),
            activeTitle = obj.optString("activeTitle", "").takeIf { it.isNotBlank() },
            activeDetail = obj.optString("activeDetail", "").takeIf { it.isNotBlank() },
            sessions = sessions,
        )
    }

    companion object {
        private const val STATE_FILE_NAME = "enso-widget-state.json"
        private const val AVATARS_DIR_NAME = "widget-avatars"
        private const val MAX_AVATAR_BYTES = 5 * 1024 * 1024

        fun isValidAvatarFileName(fileName: String): Boolean {
            if (fileName.isEmpty() || fileName.length > 128) return false
            if (fileName.startsWith(".") || fileName.contains("..") || fileName.contains("/") || fileName.contains("\\")) {
                return false
            }
            return fileName.all { ch ->
                ch in '0'..'9' || ch in 'A'..'Z' || ch in 'a'..'z' || ch == '-' || ch == '.' || ch == '_'
            }
        }
    }
}
