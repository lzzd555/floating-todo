package com.gaopengfei.floating_todo

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Bundle
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

class TodoWidgetProvider : AppWidgetProvider() {

  override fun onUpdate(
    context: Context,
    appWidgetManager: AppWidgetManager,
    appWidgetIds: IntArray
  ) {
    if (appWidgetIds.isEmpty()) return
    val appCtx = context.applicationContext
    val idsCopy = appWidgetIds.copyOf()
    val pending = goAsync()
    executor.execute {
      try {
        val result = WidgetBridge.loadSnapshot(appCtx)
        val manager = AppWidgetManager.getInstance(appCtx)
        for (id in idsCopy) {
          val options = manager.getAppWidgetOptions(id)
          TodoWidgetRenderer.renderWidget(appCtx, manager, id, options, result)
        }
      } finally {
        pending.finish()
      }
    }
  }

  override fun onAppWidgetOptionsChanged(
    context: Context,
    appWidgetManager: AppWidgetManager,
    appWidgetId: Int,
    newOptions: Bundle
  ) {
    val appCtx = context.applicationContext
    val optionsCopy = Bundle(newOptions)
    val pending = goAsync()
    executor.execute {
      try {
        val result = WidgetBridge.loadSnapshot(appCtx)
        val manager = AppWidgetManager.getInstance(appCtx)
        TodoWidgetRenderer.renderWidget(appCtx, manager, appWidgetId, optionsCopy, result)
      } finally {
        pending.finish()
      }
    }
  }

  override fun onReceive(context: Context, intent: Intent) {
    super.onReceive(context, intent)
    when (intent.action) {
      Intent.ACTION_DATE_CHANGED,
      Intent.ACTION_TIME_CHANGED,
      Intent.ACTION_TIMEZONE_CHANGED -> {
        val appCtx = context.applicationContext
        val pending = goAsync()
        executor.execute {
          try {
            val result = WidgetBridge.loadSnapshot(appCtx)
            TodoWidgetRenderer.updateAll(appCtx, result)
          } finally {
            pending.finish()
          }
        }
      }
    }
  }

  companion object {
    internal val executor: ExecutorService = Executors.newSingleThreadExecutor { r ->
      Thread(r, "floating-todo-widget").apply { isDaemon = true }
    }

    fun requestRefresh(context: Context) {
      try {
        val appCtx = context.applicationContext
        val manager = AppWidgetManager.getInstance(appCtx)
        val component = ComponentName(appCtx, TodoWidgetProvider::class.java)
        val ids = manager.getAppWidgetIds(component)
        if (ids.isEmpty()) return
        val intent = Intent(appCtx, TodoWidgetProvider::class.java).apply {
          action = AppWidgetManager.ACTION_APPWIDGET_UPDATE
          putExtra(AppWidgetManager.EXTRA_APPWIDGET_IDS, ids)
        }
        appCtx.sendBroadcast(intent)
      } catch (_: Throwable) {}
    }
  }
}
