package com.klipdrop.app

import android.graphics.Color
import android.os.Bundle
import android.view.View
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  private var appWebView: WebView? = null
  private var backCallbackRegistered = false

  override fun onCreate(savedInstanceState: Bundle?) {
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
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    appWebView = webView
    webView.setBackgroundColor(Color.parseColor("#0B0D10"))
    clampTextZoom(webView)
    findViewById<View>(android.R.id.content)?.let { ViewCompat.requestApplyInsets(it) }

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
  }

  private fun clampTextZoom(webView: WebView) {
    if (webView.settings.textZoom > 115) {
      webView.settings.textZoom = 115
    }
  }
}
