package com.ensocode.app.widget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.view.View
import android.widget.RemoteViews
import com.ensocode.app.R
import com.ensocode.app.ui.MainActivity

class EnsoStatusWidgetProvider : AppWidgetProvider() {

    override fun onUpdate(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetIds: IntArray,
    ) {
        val summary = WidgetStateStore(context).loadSummary()
        for (widgetId in appWidgetIds) {
            appWidgetManager.updateAppWidget(widgetId, buildRemoteViews(context, summary))
        }
    }

    companion object {
        fun updateAll(context: Context, summary: WidgetSnapshotSummary? = null) {
            val manager = AppWidgetManager.getInstance(context)
            val ids = manager.getAppWidgetIds(ComponentName(context, EnsoStatusWidgetProvider::class.java))
            if (ids.isEmpty()) return
            val effective = summary ?: WidgetStateStore(context).loadSummary()
            for (id in ids) {
                manager.updateAppWidget(id, buildRemoteViews(context, effective))
            }
        }

        private fun buildRemoteViews(
            context: Context,
            summary: WidgetSnapshotSummary?,
        ): RemoteViews {
            val views = RemoteViews(context.packageName, R.layout.widget_enso_status)
            val deviceLabel = summary?.deviceLabel ?: "EnsoCode"
            val connState = summary?.connectionState ?: "offline"
            val isOnline = connState == "online" || connState == "connected"
            val statusLabel = when {
                isOnline -> "在线"
                connState == "reconnecting" || connState == "connecting" -> "重连中"
                else -> "离线"
            }

            views.setTextViewText(R.id.widget_device_label, deviceLabel)
            views.setTextViewText(R.id.widget_status_badge, statusLabel)
            views.setInt(
                R.id.widget_status_badge,
                "setBackgroundResource",
                if (isOnline) R.drawable.widget_badge_online else R.drawable.widget_badge_offline,
            )

            val running = summary?.runningCount ?: 0
            val pending = summary?.pendingCount ?: 0
            val unread = summary?.unreadCount ?: 0
            views.setTextViewText(
                R.id.widget_counts,
                "运行中 $running · 待审批 $pending · 未读 $unread",
            )

            views.setOnClickPendingIntent(
                R.id.widget_header,
                deepLinkIntent(context, "enso://open", 1000),
            )

            val rowIds = listOf(
                Triple(R.id.widget_session_1, R.id.widget_session_1_title, R.id.widget_session_1_meta),
                Triple(R.id.widget_session_2, R.id.widget_session_2_title, R.id.widget_session_2_meta),
                Triple(R.id.widget_session_3, R.id.widget_session_3_title, R.id.widget_session_3_meta),
            )
            val sessions = summary?.sessions.orEmpty().take(3)
            if (sessions.isEmpty()) {
                views.setViewVisibility(R.id.widget_empty, View.VISIBLE)
                views.setTextViewText(
                    R.id.widget_empty,
                    summary?.activeDetail ?: "打开 EnsoCode 连接桌面端",
                )
                views.setOnClickPendingIntent(
                    R.id.widget_empty,
                    deepLinkIntent(context, "enso://open", 1001),
                )
                for ((rowId, _, _) in rowIds) {
                    views.setViewVisibility(rowId, View.GONE)
                }
            } else {
                views.setViewVisibility(R.id.widget_empty, View.GONE)
                rowIds.forEachIndexed { idx, (rowId, titleId, metaId) ->
                    val item = sessions.getOrNull(idx)
                    if (item == null) {
                        views.setViewVisibility(rowId, View.GONE)
                    } else {
                        views.setViewVisibility(rowId, View.VISIBLE)
                        views.setTextViewText(titleId, item.title)
                        val meta = when {
                            item.pendingCount > 0 -> "待审批 ${item.pendingCount}"
                            item.status == "running" -> "运行中"
                            item.unread -> "未读"
                            else -> item.projectName
                        }
                        views.setTextViewText(metaId, meta)
                        val url = Uri.Builder()
                            .scheme("enso")
                            .authority("open")
                            .appendQueryParameter("session", item.id)
                            .build()
                            .toString()
                        views.setOnClickPendingIntent(
                            rowId,
                            deepLinkIntent(context, url, 1010 + idx),
                        )
                    }
                }
            }

            return views
        }

        private fun deepLinkIntent(context: Context, uriString: String, requestCode: Int): PendingIntent {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(uriString), context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            }
            return PendingIntent.getActivity(
                context,
                requestCode,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        }
    }
}
