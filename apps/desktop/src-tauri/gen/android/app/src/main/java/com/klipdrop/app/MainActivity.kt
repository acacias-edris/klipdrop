package com.klipdrop.app

import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.view.View
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.content.IntentCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  private var appWebView: WebView? = null
  private var attachedJsBridgeWebView: WebView? = null
  private var backCallbackRegistered = false

  override fun onCreate(savedInstanceState: Bundle?) {
    isAlive = true
    ShizukuClipboardManager.init(applicationContext)
    val obsidianSlate = Color.parseColor("#0B0D10")
    enableEdgeToEdge(
      statusBarStyle = SystemBarStyle.dark(obsidianSlate),
      navigationBarStyle = SystemBarStyle.dark(obsidianSlate)
    )
    super.onCreate(savedInstanceState)

    window.decorView.setBackgroundColor(obsidianSlate)
    WindowCompat.getInsetsController(window, window.decorView).apply {
      isAppearanceLightStatusBars = false
      isAppearanceLightNavigationBars = false
    }

    val contentView = findViewById<View>(android.R.id.content)
    contentView.setBackgroundColor(obsidianSlate)
    ViewCompat.setOnApplyWindowInsetsListener(contentView) { view, windowInsets ->
      val insets = windowInsets.getInsets(
        WindowInsetsCompat.Type.systemBars()
          or WindowInsetsCompat.Type.displayCutout()
          or WindowInsetsCompat.Type.ime()
      )
      view.setPadding(insets.left, insets.top, insets.right, insets.bottom)
      WindowInsetsCompat.CONSUMED
    }
    ViewCompat.requestApplyInsets(contentView)

    if (savedInstanceState == null) {
      handleIncomingShareIntent(intent)
    }
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    handleIncomingShareIntent(intent)
  }

  override fun onDestroy() {
    isAlive = false
    super.onDestroy()
  }

  @SuppressLint("JavascriptInterface")
  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    appWebView = webView
    webView.setBackgroundColor(Color.parseColor("#0B0D10"))
    clampTextZoom(webView)
    findViewById<View>(android.R.id.content)?.let { ViewCompat.requestApplyInsets(it) }

    if (attachedJsBridgeWebView !== webView) {
      attachedJsBridgeWebView = webView
      webView.addJavascriptInterface(KlipDropShareBridge.JsBridge(), "KlipDropAndroid")
    }
    KlipDropShareBridge.attachWebView(webView)
    ShizukuClipboardManager.attachWebView(webView)

    if (!backCallbackRegistered) {
      backCallbackRegistered = true
      onBackPressedDispatcher.addCallback(
        this,
        object : OnBackPressedCallback(true) {
          override fun handleOnBackPressed() {
            val activeWebView = appWebView
            if (activeWebView == null) {
              moveTaskToBack(true)
              return
            }
            activeWebView.evaluateJavascript(
              "(function(){ return typeof window.__klipdropHandleBack === 'function' ? Boolean(window.__klipdropHandleBack()) : false; })()"
            ) { result ->
              if (result != "true") {
                moveTaskToBack(true)
              }
            }
          }
        }
      )
    }
  }

  override fun onResume() {
    super.onResume()
    appWebView?.let { clampTextZoom(it) }
    ShizukuClipboardManager.syncServiceBinding()
  }

  private fun clampTextZoom(webView: WebView) {
    if (webView.settings.textZoom > 115) {
      webView.settings.textZoom = 115
    }
  }

  private fun handleIncomingShareIntent(incoming: Intent?) {
    val intent = incoming ?: return
    if (intent.getBooleanExtra(EXTRA_SHARE_HANDLED, false)) return

    val action = intent.action
    if (action != Intent.ACTION_SEND && action != Intent.ACTION_SEND_MULTIPLE) return
    intent.putExtra(EXTRA_SHARE_HANDLED, true)

    when (action) {
      Intent.ACTION_SEND -> {
        val streamUri =
          IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)
            ?: extractClipDataUris(intent).firstOrNull()
        val sharedText = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()

        clearShareExtras(intent)

        if (streamUri != null) {
          KlipDropShareBridge.stageAndEnqueueUris(applicationContext, listOf(streamUri))
        } else if (!sharedText.isNullOrBlank()) {
          KlipDropShareBridge.enqueue(PendingSharePayload.TextClip(sharedText))
        }
      }
      Intent.ACTION_SEND_MULTIPLE -> {
        val uris =
          IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)
            ?.filterNotNull()
            ?.takeIf { it.isNotEmpty() }
            ?: extractClipDataUris(intent)

        clearShareExtras(intent)

        if (uris.isNotEmpty()) {
          KlipDropShareBridge.stageAndEnqueueUris(applicationContext, uris)
        }
      }
    }
  }

  private fun extractClipDataUris(intent: Intent): List<Uri> {
    val clip = intent.clipData ?: return emptyList()
    val uris = mutableListOf<Uri>()
    for (i in 0 until clip.itemCount) {
      clip.getItemAt(i)?.uri?.let { uris.add(it) }
    }
    return uris
  }

  private fun clearShareExtras(intent: Intent) {
    intent.removeExtra(Intent.EXTRA_TEXT)
    intent.removeExtra(Intent.EXTRA_STREAM)
    intent.removeExtra(Intent.EXTRA_SUBJECT)
    intent.clipData = null
  }

  companion object {
    private const val EXTRA_SHARE_HANDLED = "com.klipdrop.app.EXTRA_SHARE_HANDLED"

    @Volatile
    var isAlive: Boolean = false
  }
}
