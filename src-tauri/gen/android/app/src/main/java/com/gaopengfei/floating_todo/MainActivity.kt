package com.gaopengfei.floating_todo

import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.net.wifi.WifiManager
import android.os.Bundle
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import org.json.JSONObject
import java.lang.ref.WeakReference
import kotlin.math.roundToInt

class MainActivity : TauriActivity() {
  override val handleBackNavigation: Boolean = false

  private var multicastLock: WifiManager.MulticastLock? = null
  private var fallbackDeepLink: String? = null
  private var webViewRef: WebView? = null

  private var lastSafeTop = -1
  private var lastSafeRight = -1
  private var lastSafeBottom = -1
  private var lastSafeLeft = -1
  private var lastKeyboardInsetCssPx = -1

  private val backPressedCallback = object : OnBackPressedCallback(true) {
    override fun handleOnBackPressed() {
      val wv = webViewRef
      if (wv == null) {
        delegateBackToSystem()
        return
      }
      wv.evaluateJavascript(
        "(function(){try{return !!(window.__floatingTodoHandleBack&&window.__floatingTodoHandleBack());}catch(_){return false;}})()"
      ) { result ->
        if (result?.trim() != "true") {
          if (wv.canGoBack()) {
            wv.goBack()
          } else {
            delegateBackToSystem()
          }
        }
      }
    }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    activeActivityRef = WeakReference(this)
    WidgetBridge.initBridge(applicationContext)
    onBackPressedDispatcher.addCallback(this, backPressedCallback)
    handleIncomingDeepLink(intent)
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    webViewRef = webView

    // Lock zoom natively on Android WebView so pinch-to-zoom cannot resize the UI.
    webView.settings.apply {
      setSupportZoom(false)
      builtInZoomControls = false
      displayZoomControls = false
      textZoom = 100
    }

    // Ensure full-bleed WebView; safe-area insets are forwarded to CSS variables
    // so Android matches iOS edge-to-edge behavior and custom backgrounds extend under bars.
    webView.setPadding(0, 0, 0, 0)
    applyNativeTheme(WidgetBridge.lastTheme, WidgetBridge.lastCustomBg)

    ViewCompat.setOnApplyWindowInsetsListener(webView) { view, insets ->
      val bars = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or
          WindowInsetsCompat.Type.displayCutout()
      )
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
      val density = view.resources.displayMetrics.density.coerceAtLeast(1f)

      val safeTop = (bars.top / density).roundToInt()
      val safeRight = (bars.right / density).roundToInt()
      val safeBottom = (bars.bottom / density).roundToInt()
      val safeLeft = (bars.left / density).roundToInt()
      val imeBottomPx = maxOf(0, ime.bottom - bars.bottom)
      val imeBottomCssPx = (imeBottomPx / density).roundToInt()

      val changed = safeTop != lastSafeTop ||
        safeRight != lastSafeRight ||
        safeBottom != lastSafeBottom ||
        safeLeft != lastSafeLeft ||
        imeBottomCssPx != lastKeyboardInsetCssPx

      if (changed) {
        lastSafeTop = safeTop
        lastSafeRight = safeRight
        lastSafeBottom = safeBottom
        lastSafeLeft = safeLeft
        lastKeyboardInsetCssPx = imeBottomCssPx
        pushInsetsToWebView(webView)
      }
      insets
    }
    ViewCompat.requestApplyInsets(webView)

    // Re-push cached insets after initial page load completes in case the first
    // WindowInsets dispatch fired while the WebView was still on about:blank.
    webView.postDelayed({ pushInsetsToWebView(webView) }, 250L)
    webView.postDelayed({ pushInsetsToWebView(webView) }, 900L)

    flushFallbackDeepLink()
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    applyNativeTheme(WidgetBridge.lastTheme, WidgetBridge.lastCustomBg)
    webViewRef?.let { ViewCompat.requestApplyInsets(it) }
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    handleIncomingDeepLink(intent)
  }

  override fun onResume() {
    super.onResume()
    activeActivityRef = WeakReference(this)
    acquireMulticastLock()
    applyNativeTheme(WidgetBridge.lastTheme, WidgetBridge.lastCustomBg)
    webViewRef?.let { wv ->
      ViewCompat.requestApplyInsets(wv)
      pushInsetsToWebView(wv)
    }
    flushFallbackDeepLink()
  }

  override fun onPause() {
    releaseMulticastLock()
    WidgetBridge.notifyWidgets(this)
    super.onPause()
  }

  override fun onDestroy() {
    releaseMulticastLock()
    multicastLock = null
    webViewRef = null
    if (activeActivityRef?.get() === this) {
      activeActivityRef = null
    }
    super.onDestroy()
  }

  internal fun applyNativeTheme(theme: String, customBg: String) {
    val systemDark =
      (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
        Configuration.UI_MODE_NIGHT_YES
    val isDark = when (theme.lowercase()) {
      "dark" -> true
      "light" -> false
      else -> systemDark
    }
    val parsedBg = parseColorOrNull(customBg)
    val bgColor = parsedBg ?: if (isDark) Color.BLACK else Color.WHITE
    val useLightBars = if (parsedBg != null) {
      val luminance =
        (0.299 * Color.red(parsedBg) + 0.587 * Color.green(parsedBg) + 0.114 * Color.blue(parsedBg)) / 255.0
      luminance >= 0.55
    } else {
      !isDark
    }

    webViewRef?.setBackgroundColor(bgColor)
    window.decorView.setBackgroundColor(bgColor)
    WindowInsetsControllerCompat(window, window.decorView).apply {
      isAppearanceLightStatusBars = useLightBars
      isAppearanceLightNavigationBars = useLightBars
    }
  }

  internal fun dispatchStorageChanged() {
    val wv = webViewRef ?: return
    wv.post {
      wv.evaluateJavascript(
        "window.dispatchEvent(new Event('floatingtodo-storage-changed'));",
        null
      )
    }
  }

  private fun delegateBackToSystem() {
    if (isFinishing || isDestroyed) return
    backPressedCallback.isEnabled = false
    onBackPressedDispatcher.onBackPressed()
    if (!isFinishing && !isDestroyed) {
      backPressedCallback.isEnabled = true
    }
  }

  private fun pushInsetsToWebView(webView: WebView) {
    if (lastSafeTop < 0 || lastKeyboardInsetCssPx < 0) return
    val js = "(function(){" +
      "var r=document.documentElement;" +
      "if(r){" +
      "r.style.setProperty('--native-safe-area-top','${lastSafeTop}px');" +
      "r.style.setProperty('--native-safe-area-right','${lastSafeRight}px');" +
      "r.style.setProperty('--native-safe-area-bottom','${lastSafeBottom}px');" +
      "r.style.setProperty('--native-safe-area-left','${lastSafeLeft}px');" +
      "}" +
      "window.__nativeKeyboardInset=$lastKeyboardInsetCssPx;" +
      "window.dispatchEvent(new CustomEvent('floatingtodo-keyboard-inset',{detail:$lastKeyboardInsetCssPx}));" +
      "})();"
    webView.post {
      webView.evaluateJavascript(js, null)
    }
  }

  private fun handleIncomingDeepLink(intent: Intent?) {
    val uri = intent?.data ?: return
    if (uri.scheme != "floatingtodo") return
    val url = uri.toString()
    // Route through Rust PendingDeepLinks (same cold-start buffer as iOS/macOS).
    if (!WidgetBridge.enqueueDeepLink(this, url)) {
      fallbackDeepLink = url
      flushFallbackDeepLink()
    }
  }

  private fun flushFallbackDeepLink() {
    val url = fallbackDeepLink ?: return
    val wv = webViewRef ?: return
    fallbackDeepLink = null
    val quoted = JSONObject.quote(url)
    wv.post {
      wv.evaluateJavascript(
        "(function(){window.__pendingDeepLinks=window.__pendingDeepLinks||[];window.__pendingDeepLinks.push($quoted);window.dispatchEvent(new CustomEvent('floatingtodo-deep-link',{detail:$quoted}));})();",
        null
      )
    }
  }

  private fun parseColorOrNull(raw: String): Int? {
    val trimmed = raw.trim()
    if (trimmed.isEmpty()) return null
    if (trimmed.startsWith("#")) {
      return try {
        Color.parseColor(trimmed)
      } catch (_: IllegalArgumentException) {
        null
      }
    }
    val parts = trimmed.split(",")
    if (parts.size == 3) {
      val r = parts[0].trim().toIntOrNull()?.coerceIn(0, 255) ?: return null
      val g = parts[1].trim().toIntOrNull()?.coerceIn(0, 255) ?: return null
      val b = parts[2].trim().toIntOrNull()?.coerceIn(0, 255) ?: return null
      return Color.rgb(r, g, b)
    }
    return null
  }

  private fun acquireMulticastLock() {
    try {
      if (multicastLock == null) {
        val wifi = applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
        multicastLock = wifi?.createMulticastLock("floating-todo-mdns")?.apply {
          setReferenceCounted(false)
        }
      }
      if (multicastLock?.isHeld == false) {
        multicastLock?.acquire()
      }
    } catch (_: Throwable) {}
  }

  private fun releaseMulticastLock() {
    try {
      if (multicastLock?.isHeld == true) {
        multicastLock?.release()
      }
    } catch (_: Throwable) {}
  }

  companion object {
    @Volatile
    private var activeActivityRef: WeakReference<MainActivity>? = null

    internal fun activeActivity(): MainActivity? = activeActivityRef?.get()

    internal fun applyThemeIfActive(theme: String, customBg: String) {
      activeActivityRef?.get()?.applyNativeTheme(theme, customBg)
    }

    internal fun notifyStorageChanged() {
      activeActivityRef?.get()?.dispatchStorageChanged()
    }
  }
}
