package com.gaopengfei.floating_todo

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.Paint
import android.net.Uri
import android.os.Bundle
import android.view.View
import android.widget.RemoteViews
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject

internal object TodoWidgetRenderer {

  private val taskRowIds = intArrayOf(
    R.id.widget_row_0, R.id.widget_row_1, R.id.widget_row_2, R.id.widget_row_3, R.id.widget_row_4
  )
  private val taskCheckIds = intArrayOf(
    R.id.widget_check_0, R.id.widget_check_1, R.id.widget_check_2, R.id.widget_check_3, R.id.widget_check_4
  )
  private val taskDotIds = intArrayOf(
    R.id.widget_dot_0, R.id.widget_dot_1, R.id.widget_dot_2, R.id.widget_dot_3, R.id.widget_dot_4
  )
  private val taskTitleIds = intArrayOf(
    R.id.widget_title_0, R.id.widget_title_1, R.id.widget_title_2, R.id.widget_title_3, R.id.widget_title_4
  )
  private val taskMetaIds = intArrayOf(
    R.id.widget_meta_0, R.id.widget_meta_1, R.id.widget_meta_2, R.id.widget_meta_3, R.id.widget_meta_4
  )

  private val dailyRowIds = intArrayOf(
    R.id.widget_daily_row_0, R.id.widget_daily_row_1, R.id.widget_daily_row_2
  )
  private val dailyCheckIds = intArrayOf(
    R.id.widget_daily_check_0, R.id.widget_daily_check_1, R.id.widget_daily_check_2
  )
  private val dailyTitleIds = intArrayOf(
    R.id.widget_daily_title_0, R.id.widget_daily_title_1, R.id.widget_daily_title_2
  )
  private val dailyStreakIds = intArrayOf(
    R.id.widget_daily_streak_0, R.id.widget_daily_streak_1, R.id.widget_daily_streak_2
  )

  fun updateAll(context: Context, result: WidgetSnapshotResult) {
    val manager = AppWidgetManager.getInstance(context)
    val component = ComponentName(context, TodoWidgetProvider::class.java)
    val ids = manager.getAppWidgetIds(component)
    for (id in ids) {
      val options = manager.getAppWidgetOptions(id)
      renderWidget(context, manager, id, options, result)
    }
  }

  fun renderWidget(
    context: Context,
    manager: AppWidgetManager,
    appWidgetId: Int,
    options: Bundle,
    result: WidgetSnapshotResult
  ) {
    val views = RemoteViews(context.packageName, R.layout.widget_todo)
    val minHeightDp = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, 160)
    val minWidthDp = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 250)
    val isNarrow = minWidthDp < 190
    val isCompactHeight = minHeightDp < 115
    val isLarge = minHeightDp >= 210
    val maxTaskRows = when {
      isCompactHeight -> 2
      isLarge -> 5
      else -> 3
    }

    val openTodayPi = createOpenPendingIntent(context, appWidgetId * 100 + 1, "today")
    views.setOnClickPendingIntent(R.id.widget_title_area, openTodayPi)
    views.setOnClickPendingIntent(R.id.widget_empty, openTodayPi)

    val addPi = createQuickCapturePendingIntent(context, appWidgetId * 100 + 2)
    views.setOnClickPendingIntent(R.id.widget_add_btn, addPi)

    val refreshPi = createRefreshPendingIntent(context, appWidgetId * 100 + 3)
    views.setOnClickPendingIntent(R.id.widget_refresh_btn, refreshPi)

    val snapshot = result.snapshot
    if (snapshot == null) {
      views.setTextViewText(R.id.widget_title, context.getString(R.string.widget_title_today))
      val statusLabel = if (result.uninitialized) {
        context.getString(R.string.widget_status_uninitialized)
      } else {
        context.getString(R.string.widget_status_error)
      }
      val statusBody = if (result.uninitialized) {
        context.getString(R.string.widget_uninitialized)
      } else {
        context.getString(R.string.widget_load_error)
      }
      views.setTextViewText(R.id.widget_count, statusLabel)
      views.setTextViewText(R.id.widget_empty, statusBody)
      views.setViewVisibility(R.id.widget_empty, View.VISIBLE)
      for (rowId in taskRowIds) views.setViewVisibility(rowId, View.GONE)
      views.setViewVisibility(R.id.widget_daily_divider, View.GONE)
      views.setViewVisibility(R.id.widget_daily_header, View.GONE)
      for (rowId in dailyRowIds) views.setViewVisibility(rowId, View.GONE)
      manager.updateAppWidget(appWidgetId, views)
      return
    }

    val incomplete = snapshot.optInt("incompleteCount", 0)
    val completed = snapshot.optInt("completedCount", 0)
    val todayTasks = snapshot.optJSONArray("todayTasks") ?: JSONArray()
    val recentTasks = snapshot.optJSONArray("recentTasks") ?: JSONArray()
    val showingRecent = todayTasks.length() == 0 && recentTasks.length() > 0
    val displayTasks = if (showingRecent) recentTasks else todayTasks

    views.setTextViewText(
      R.id.widget_title,
      context.getString(if (showingRecent) R.string.widget_title_recent else R.string.widget_title_today)
    )
    val countText = when {
      showingRecent -> context.getString(R.string.widget_count_recent, recentTasks.length())
      completed > 0 -> context.getString(R.string.widget_count_mixed, incomplete, completed)
      else -> context.getString(R.string.widget_count_open, incomplete)
    }
    views.setTextViewText(R.id.widget_count, countText)

    val primaryColor = ContextCompat.getColor(context, R.color.widget_text_primary)
    val secondaryColor = ContextCompat.getColor(context, R.color.widget_text_secondary)

    val visibleTaskCount = minOf(displayTasks.length(), maxTaskRows)
    views.setTextViewText(R.id.widget_empty, context.getString(R.string.widget_empty))
    views.setViewVisibility(R.id.widget_empty, if (visibleTaskCount == 0) View.VISIBLE else View.GONE)

    for (i in taskRowIds.indices) {
      if (i < visibleTaskCount) {
        val task = displayTasks.getJSONObject(i)
        val taskId = task.optNonNullString("id")
        val title = task.optNonNullString("title")
        val done = task.optBoolean("completed", false)
        val time = task.optNonNullString("time")
        val projectName = task.optNonNullString("projectName")
        val projectColor = parseHexColor(task.optNonNullString("projectColor"))
        val dayKey = task.optNonNullString("day").ifEmpty { "today" }

        val meta = if (isNarrow) {
          if (showingRecent) dayLabel(context, dayKey) else ""
        } else {
          buildList {
            if (showingRecent) {
              val d = dayLabel(context, dayKey)
              if (d.isNotEmpty()) add(d)
            }
            if (time.isNotEmpty()) add(time)
            if (projectName.isNotEmpty()) add(projectName)
          }.joinToString(" · ")
        }

        views.setViewVisibility(taskRowIds[i], View.VISIBLE)
        views.setImageViewResource(
          taskCheckIds[i],
          if (done) R.drawable.ic_widget_check_done else R.drawable.ic_widget_check_open
        )
        views.setContentDescription(
          taskCheckIds[i],
          context.getString(
            if (done) R.string.widget_cd_mark_open else R.string.widget_cd_mark_done,
            title
          )
        )

        if (projectColor != null) {
          views.setViewVisibility(taskDotIds[i], View.VISIBLE)
          views.setInt(taskDotIds[i], "setColorFilter", projectColor)
        } else {
          views.setViewVisibility(taskDotIds[i], View.GONE)
        }

        views.setTextViewText(taskTitleIds[i], title)
        views.setTextColor(taskTitleIds[i], if (done) secondaryColor else primaryColor)
        views.setInt(
          taskTitleIds[i],
          "setPaintFlags",
          if (done) Paint.ANTI_ALIAS_FLAG or Paint.STRIKE_THRU_TEXT_FLAG else Paint.ANTI_ALIAS_FLAG
        )
        views.setTextViewText(taskMetaIds[i], meta)
        views.setViewVisibility(taskMetaIds[i], if (meta.isNotEmpty()) View.VISIBLE else View.GONE)

        val togglePi = createTogglePendingIntent(context, appWidgetId * 100 + 10 + i, taskId, "one_off")
        val rowOpenPi = createOpenPendingIntent(context, appWidgetId * 100 + 50 + i, dayKey)
        views.setOnClickPendingIntent(taskCheckIds[i], togglePi)
        views.setOnClickPendingIntent(taskTitleIds[i], rowOpenPi)
        views.setOnClickPendingIntent(taskMetaIds[i], rowOpenPi)
      } else {
        views.setViewVisibility(taskRowIds[i], View.GONE)
      }
    }

    // Daily habits section (shown on Large widgets)
    val dailyTasks = snapshot.optJSONArray("dailyTasks") ?: JSONArray()
    val visibleDaily = if (isLarge) minOf(dailyTasks.length(), dailyRowIds.size) else 0
    views.setViewVisibility(R.id.widget_daily_divider, if (visibleDaily > 0) View.VISIBLE else View.GONE)
    views.setViewVisibility(R.id.widget_daily_header, if (visibleDaily > 0) View.VISIBLE else View.GONE)

    for (i in dailyRowIds.indices) {
      if (i < visibleDaily) {
        val habit = dailyTasks.getJSONObject(i)
        val habitId = habit.optNonNullString("id")
        val title = habit.optNonNullString("title")
        val done = habit.optBoolean("completed", false)
        val streak = habit.optInt("streak", 0)

        views.setViewVisibility(dailyRowIds[i], View.VISIBLE)
        views.setImageViewResource(
          dailyCheckIds[i],
          if (done) R.drawable.ic_widget_check_done else R.drawable.ic_widget_check_open
        )
        views.setContentDescription(
          dailyCheckIds[i],
          context.getString(
            if (done) R.string.widget_cd_mark_open else R.string.widget_cd_mark_done,
            title
          )
        )
        views.setTextViewText(dailyTitleIds[i], title)
        views.setTextColor(dailyTitleIds[i], if (done) secondaryColor else primaryColor)
        views.setInt(
          dailyTitleIds[i],
          "setPaintFlags",
          if (done) Paint.ANTI_ALIAS_FLAG or Paint.STRIKE_THRU_TEXT_FLAG else Paint.ANTI_ALIAS_FLAG
        )
        views.setTextViewText(dailyStreakIds[i], if (streak > 0) "🔥 ${streak}天" else "")
        views.setViewVisibility(dailyStreakIds[i], if (streak > 0) View.VISIBLE else View.GONE)

        val togglePi = createTogglePendingIntent(context, appWidgetId * 100 + 30 + i, habitId, "daily")
        views.setOnClickPendingIntent(dailyCheckIds[i], togglePi)
        views.setOnClickPendingIntent(dailyTitleIds[i], openTodayPi)
      } else {
        views.setViewVisibility(dailyRowIds[i], View.GONE)
      }
    }

    manager.updateAppWidget(appWidgetId, views)
  }

  private fun createOpenPendingIntent(
    context: Context,
    requestCode: Int,
    day: String
  ): PendingIntent {
    val safeDay = when (day) {
      "tomorrow", "dayAfterTomorrow" -> day
      else -> "today"
    }
    val intent = Intent(Intent.ACTION_VIEW, Uri.parse("floatingtodo://open?day=$safeDay")).apply {
      setClass(context, MainActivity::class.java)
      flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
    }
    return PendingIntent.getActivity(
      context,
      requestCode,
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
  }

  private fun createQuickCapturePendingIntent(
    context: Context,
    requestCode: Int
  ): PendingIntent {
    val intent = Intent(Intent.ACTION_VIEW, Uri.parse("floatingtodo://quick-capture")).apply {
      setClass(context, MainActivity::class.java)
      flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
    }
    return PendingIntent.getActivity(
      context,
      requestCode,
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
  }

  private fun createRefreshPendingIntent(
    context: Context,
    requestCode: Int
  ): PendingIntent {
    val intent = Intent(context, TodoWidgetActionReceiver::class.java).apply {
      action = TodoWidgetActionReceiver.ACTION_REFRESH
      setPackage(context.packageName)
    }
    return PendingIntent.getBroadcast(
      context,
      requestCode,
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
  }

  private fun createTogglePendingIntent(
    context: Context,
    requestCode: Int,
    taskId: String,
    kind: String
  ): PendingIntent {
    val intent = Intent(context, TodoWidgetActionReceiver::class.java).apply {
      action = TodoWidgetActionReceiver.ACTION_TOGGLE_TASK
      setPackage(context.packageName)
      putExtra(TodoWidgetActionReceiver.EXTRA_TASK_ID, taskId)
      putExtra(TodoWidgetActionReceiver.EXTRA_TASK_KIND, kind)
    }
    return PendingIntent.getBroadcast(
      context,
      requestCode,
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
  }

  private fun dayLabel(context: Context, dayKey: String): String = when (dayKey) {
    "tomorrow" -> context.getString(R.string.widget_day_tomorrow)
    "dayAfterTomorrow" -> context.getString(R.string.widget_day_after_tomorrow)
    else -> ""
  }

  private fun parseHexColor(hex: String): Int? {
    if (!hex.startsWith("#") || (hex.length != 7 && hex.length != 9)) return null
    return try {
      Color.parseColor(hex)
    } catch (_: IllegalArgumentException) {
      null
    }
  }

  private fun JSONObject.optNonNullString(key: String): String {
    return if (isNull(key)) "" else optString(key, "").trim()
  }
}
