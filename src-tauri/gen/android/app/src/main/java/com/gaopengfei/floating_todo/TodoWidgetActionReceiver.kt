package com.gaopengfei.floating_todo

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.widget.Toast

/**
 * Non-exported BroadcastReceiver handling internal widget click actions
 * (task toggle and manual refresh) so third-party apps cannot spoof broadcasts.
 */
class TodoWidgetActionReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    val action = intent.action ?: return
    val appCtx = context.applicationContext
    val pending = goAsync()

    TodoWidgetProvider.executor.execute {
      try {
        when (action) {
          ACTION_TOGGLE_TASK -> {
            val taskId = intent.getStringExtra(EXTRA_TASK_ID) ?: return@execute
            val kind = intent.getStringExtra(EXTRA_TASK_KIND).orEmpty().ifBlank { "one_off" }
            val result = WidgetBridge.toggleTask(appCtx, taskId, kind)
            val finalResult = if (result.snapshot != null) result else WidgetBridge.loadSnapshot(appCtx)
            TodoWidgetRenderer.updateAll(appCtx, finalResult)
          }
          ACTION_REFRESH -> {
            val result = WidgetBridge.loadSnapshot(appCtx)
            TodoWidgetRenderer.updateAll(appCtx, result)
            val msg = when {
              result.snapshot != null -> {
                val count = result.snapshot.optInt("incompleteCount", 0)
                appCtx.getString(R.string.widget_toast_refreshed, count)
              }
              result.uninitialized -> appCtx.getString(R.string.widget_uninitialized)
              else -> appCtx.getString(R.string.widget_toast_refresh_failed)
            }
            Handler(Looper.getMainLooper()).post {
              Toast.makeText(appCtx, msg, Toast.LENGTH_SHORT).show()
            }
          }
        }
      } finally {
        pending.finish()
      }
    }
  }

  companion object {
    const val ACTION_TOGGLE_TASK = "com.gaopengfei.floating_todo.ACTION_TOGGLE_TASK"
    const val ACTION_REFRESH = "com.gaopengfei.floating_todo.ACTION_WIDGET_REFRESH"
    const val EXTRA_TASK_ID = "extra_task_id"
    const val EXTRA_TASK_KIND = "extra_task_kind"
  }
}
