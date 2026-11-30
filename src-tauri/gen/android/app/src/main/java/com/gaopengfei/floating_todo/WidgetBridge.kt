package com.gaopengfei.floating_todo

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

data class WidgetSnapshotResult(
  val snapshot: JSONObject?,
  val error: String? = null,
  val uninitialized: Boolean = false
)

object WidgetBridge {
  private const val TAG = "FloatingTodoWidget"
  private const val DEFAULT_TIME_ZONE = "Asia/Shanghai"
  private const val MAX_IMPORT_BYTES = 32 * 1024 * 1024
  private const val WIDGET_REFRESH_DEBOUNCE_MS = 400L

  private val mainHandler = Handler(Looper.getMainLooper())
  private val availableTimeZoneIds: Set<String> by lazy { TimeZone.getAvailableIDs().toHashSet() }
  private var pendingRefreshRunnable: Runnable? = null

  @Volatile
  private var loaded = false

  @Volatile
  private var bridgeInitialized = false

  @Volatile
  internal var lastTheme: String = "system"

  @Volatile
  internal var lastCustomBg: String = ""

  @Synchronized
  private fun ensureLoaded(): Boolean {
    if (loaded) return true
    return try {
      System.loadLibrary("floating_todo_lib")
      loaded = true
      true
    } catch (t: Throwable) {
      Log.e(TAG, "Failed to load floating_todo_lib", t)
      false
    }
  }

  // ---- Kotlin -> Rust JNI entry points (exact contract in #12 §5) ----

  @JvmStatic
  private external fun nativeWidgetSnapshot(dbPath: String, today: String): String

  @JvmStatic
  private external fun nativeWidgetToggle(
    dbPath: String,
    taskId: String,
    kind: String,
    today: String
  ): String

  @JvmStatic
  private external fun nativeWidgetTimeZone(dbPath: String): String

  @JvmStatic
  private external fun nativeInitAndroidBridge(appContext: Context)

  @JvmStatic
  private external fun nativeEnqueueDeepLink(url: String)

  // ---- Safe Kotlin wrappers ----

  fun initBridge(context: Context) {
    val appCtx = context.applicationContext
    if (!ensureLoaded()) return
    if (bridgeInitialized) return
    try {
      nativeInitAndroidBridge(appCtx)
      bridgeInitialized = true
    } catch (t: Throwable) {
      Log.e(TAG, "nativeInitAndroidBridge failed", t)
    }
  }

  fun enqueueDeepLink(context: Context, url: String): Boolean {
    initBridge(context)
    if (!loaded) return false
    return try {
      nativeEnqueueDeepLink(url)
      true
    } catch (t: Throwable) {
      Log.e(TAG, "nativeEnqueueDeepLink failed", t)
      false
    }
  }

  fun dbPath(context: Context): String {
    // Tauri v2's app.path().app_data_dir() on Android resolves to context.dataDir
    // (NOT context.filesDir). Prefer dataDir and fall back to filesDir if present.
    val dataDir = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
      context.dataDir
    } else {
      File(context.applicationInfo.dataDir)
    }
    val primary = File(dataDir, "todo-v3.sqlite3")
    if (primary.exists()) return primary.absolutePath
    val fallback = File(context.filesDir, "todo-v3.sqlite3")
    if (fallback.exists()) return fallback.absolutePath
    return primary.absolutePath
  }

  fun resolveTimeZone(dbPath: String): TimeZone {
    val raw = try {
      if (ensureLoaded() && File(dbPath).exists()) nativeWidgetTimeZone(dbPath).trim() else ""
    } catch (t: Throwable) {
      Log.w(TAG, "nativeWidgetTimeZone failed", t)
      ""
    }
    val tzId = if (raw.startsWith("{")) {
      try {
        JSONObject(raw).optString("timeZone", "").trim()
      } catch (_: Throwable) {
        ""
      }
    } else {
      raw
    }
    if (tzId.isNotEmpty() && availableTimeZoneIds.contains(tzId)) {
      return TimeZone.getTimeZone(tzId)
    }
    return TimeZone.getTimeZone(DEFAULT_TIME_ZONE)
  }

  fun todayIso(context: Context, path: String = dbPath(context)): String {
    val formatter = SimpleDateFormat("yyyy-MM-dd", Locale.US)
    formatter.timeZone = resolveTimeZone(path)
    return formatter.format(Date())
  }

  fun loadSnapshot(context: Context): WidgetSnapshotResult {
    val path = dbPath(context)
    if (!File(path).exists()) {
      return WidgetSnapshotResult(snapshot = null, uninitialized = true)
    }
    if (!ensureLoaded()) {
      return WidgetSnapshotResult(snapshot = null, error = "无法加载核心组件")
    }
    return try {
      val raw = nativeWidgetSnapshot(path, todayIso(context, path))
      parseSnapshotResponse(raw, path, "nativeWidgetSnapshot")
    } catch (t: Throwable) {
      Log.e(TAG, "loadSnapshot failed", t)
      WidgetSnapshotResult(snapshot = null, error = "读取待办失败")
    }
  }

  fun toggleTask(context: Context, taskId: String, kind: String): WidgetSnapshotResult {
    val path = dbPath(context)
    if (!File(path).exists()) {
      return WidgetSnapshotResult(snapshot = null, uninitialized = true)
    }
    if (!ensureLoaded()) {
      return WidgetSnapshotResult(snapshot = null, error = "无法加载核心组件")
    }
    return try {
      val raw = nativeWidgetToggle(path, taskId, kind, todayIso(context, path))
      val result = parseSnapshotResponse(raw, path, "nativeWidgetToggle")
      if (result.snapshot != null) {
        MainActivity.notifyStorageChanged()
      }
      result
    } catch (t: Throwable) {
      Log.e(TAG, "toggleTask failed", t)
      WidgetSnapshotResult(snapshot = null, error = "更新待办失败")
    }
  }

  private fun parseSnapshotResponse(
    raw: String,
    path: String,
    op: String
  ): WidgetSnapshotResult {
    val parsed = JSONObject(raw)
    return if (parsed.optBoolean("ok", false)) {
      WidgetSnapshotResult(snapshot = parsed.optJSONObject("snapshot"))
    } else {
      val err = parsed.optString("error", "数据读取失败")
      Log.w(TAG, "$op error ($path): $err")
      WidgetSnapshotResult(snapshot = null, error = err)
    }
  }

  // ---- Rust -> Kotlin JNI callbacks (exact signatures in #12 §5) ----

  @JvmStatic
  fun notifyWidgets(context: Context) {
    val appCtx = context.applicationContext
    synchronized(this) {
      pendingRefreshRunnable?.let { mainHandler.removeCallbacks(it) }
      val runnable = Runnable {
        TodoWidgetProvider.requestRefresh(appCtx)
      }
      pendingRefreshRunnable = runnable
      mainHandler.postDelayed(runnable, WIDGET_REFRESH_DEBOUNCE_MS)
    }
  }

  @JvmStatic
  @Suppress("UNUSED_PARAMETER")
  fun applyTheme(context: Context, theme: String, customBg: String) {
    lastTheme = theme.ifBlank { "system" }
    lastCustomBg = customBg.trim()
    mainHandler.post {
      MainActivity.applyThemeIfActive(lastTheme, lastCustomBg)
    }
  }

  @JvmStatic
  fun shareBackupFile(context: Context, filePath: String): Boolean {
    return try {
      val file = File(filePath)
      if (!file.exists() || !file.isFile) return false
      val appCtx = context.applicationContext
      val authority = "${appCtx.packageName}.fileprovider"
      val contentUri = FileProvider.getUriForFile(appCtx, authority, file)
      val sendIntent = Intent(Intent.ACTION_SEND).apply {
        type = "application/json"
        putExtra(Intent.EXTRA_STREAM, contentUri)
        putExtra(Intent.EXTRA_SUBJECT, file.name)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
      val chooser = Intent.createChooser(sendIntent, appCtx.getString(R.string.share_backup_title))
      val activity = MainActivity.activeActivity()
      if (activity != null && !activity.isFinishing && !activity.isDestroyed) {
        mainHandler.post {
          try {
            activity.startActivity(chooser)
          } catch (t: Throwable) {
            Log.e(TAG, "shareBackupFile startActivity(activity) failed", t)
          }
        }
      } else {
        chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        appCtx.startActivity(chooser)
      }
      true
    } catch (t: Throwable) {
      Log.e(TAG, "shareBackupFile failed ($filePath)", t)
      false
    }
  }

  @JvmStatic
  fun readContentUri(context: Context, uri: String): String? {
    return try {
      val parsed = Uri.parse(uri)
      val input = if (parsed.scheme == "content" || parsed.scheme == "file") {
        context.applicationContext.contentResolver.openInputStream(parsed)
      } else {
        val file = File(uri)
        if (file.exists() && file.isFile) file.inputStream() else null
      } ?: return null

      input.use { stream ->
        val out = ByteArrayOutputStream()
        val buf = ByteArray(16 * 1024)
        var total = 0
        while (true) {
          val n = stream.read(buf)
          if (n < 0) break
          total += n
          if (total > MAX_IMPORT_BYTES) {
            Log.w(TAG, "readContentUri exceeded 32MB limit: $uri")
            return null
          }
          out.write(buf, 0, n)
        }
        String(out.toByteArray(), Charsets.UTF_8)
      }
    } catch (t: Throwable) {
      Log.e(TAG, "readContentUri failed ($uri)", t)
      null
    }
  }

  @JvmStatic
  fun credentialGet(context: Context, service: String, account: String): String? {
    return AndroidKeystoreCredentials.get(context, service, account)
  }

  @JvmStatic
  fun credentialSet(context: Context, service: String, account: String, secret: String): Boolean {
    return AndroidKeystoreCredentials.set(context, service, account, secret)
  }

  @JvmStatic
  fun credentialDelete(context: Context, service: String, account: String): Boolean {
    return AndroidKeystoreCredentials.delete(context, service, account)
  }
}
