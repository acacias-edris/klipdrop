package com.klipdrop.app

import android.content.ComponentName
import android.content.Context
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Log
import android.webkit.WebView
import java.lang.ref.WeakReference
import java.security.MessageDigest
import org.json.JSONObject
import rikka.shizuku.Shizuku

data class ShizukuStatusSnapshot(
  val state: String,
  val enabled: Boolean,
  val installed: Boolean,
  val running: Boolean,
  val permissionGranted: Boolean,
  val serviceBound: Boolean,
) {
  fun toJsonObject(): JSONObject {
    return JSONObject()
      .put("state", state)
      .put("enabled", enabled)
      .put("installed", installed)
      .put("running", running)
      .put("permissionGranted", permissionGranted)
      .put("serviceBound", serviceBound)
  }
}

object ShizukuClipboardManager {
  private const val TAG = "KlipDropShizukuMgr"
  private const val PREFS_NAME = "klipdrop_shizuku_prefs"
  private const val KEY_AUTO_SYNC_ENABLED = "auto_sync_enabled"
  private const val SHIZUKU_MANAGER_PACKAGE = "moe.shizuku.privileged.api"
  private const val SHIZUKU_PERMISSION_REQUEST_CODE = 4401

  private val mainHandler = Handler(Looper.getMainLooper())
  private val stateLock = Any()

  private var initialized = false
  private var appContext: Context? = null
  private var webViewRef: WeakReference<WebView>? = null
  private var userService: IClipboardWatcher? = null
  private var isBinding = false
  private var lastObservedSha256: String? = null

  private val callbackStub =
    object : IClipboardCallback.Stub() {
      override fun onTextClipChanged(text: String?) {
        if (text.isNullOrBlank()) return
        handleObservedText(text)
      }
    }

  private val userServiceConnection =
    object : ServiceConnection {
      override fun onServiceConnected(name: ComponentName?, service: IBinder?) {
        val watcher = IClipboardWatcher.Stub.asInterface(service)
        synchronized(stateLock) {
          isBinding = false
          userService = watcher
        }
        try {
          watcher?.registerCallback(callbackStub)
        } catch (t: Throwable) {
          Log.w(TAG, "Failed to register Shizuku clipboard callback", t)
          unbindUserService()
        }
        notifyStatusChanged()
      }

      override fun onServiceDisconnected(name: ComponentName?) {
        synchronized(stateLock) {
          isBinding = false
          userService = null
        }
        notifyStatusChanged()
      }
    }

  private val binderReceivedListener =
    Shizuku.OnBinderReceivedListener {
      syncServiceBinding()
      notifyStatusChanged()
    }

  private val binderDeadListener =
    Shizuku.OnBinderDeadListener {
      synchronized(stateLock) {
        isBinding = false
        userService = null
      }
      notifyStatusChanged()
    }

  private val permissionResultListener =
    Shizuku.OnRequestPermissionResultListener { requestCode, grantResult ->
      if (requestCode != SHIZUKU_PERMISSION_REQUEST_CODE) return@OnRequestPermissionResultListener
      if (grantResult == PackageManager.PERMISSION_GRANTED) {
        // Turning on auto-sync if the user explicitly granted permission is a smooth 1-step UX.
        setEnabledPref(true)
        syncServiceBinding()
      }
      notifyStatusChanged()
    }

  fun init(context: Context) {
    synchronized(stateLock) {
      if (initialized) return
      initialized = true
      appContext = context.applicationContext
    }
    try {
      Shizuku.addBinderReceivedListenerSticky(binderReceivedListener)
      Shizuku.addBinderDeadListener(binderDeadListener)
      Shizuku.addRequestPermissionResultListener(permissionResultListener)
    } catch (t: Throwable) {
      Log.w(TAG, "Shizuku listener registration failed", t)
    }
    syncServiceBinding()
  }

  fun attachWebView(webView: WebView) {
    webViewRef = WeakReference(webView)
  }

  fun shutdown() {
    unbindUserService()
    try {
      Shizuku.removeBinderReceivedListener(binderReceivedListener)
      Shizuku.removeBinderDeadListener(binderDeadListener)
      Shizuku.removeRequestPermissionResultListener(permissionResultListener)
    } catch (_: Throwable) {
    }
  }

  fun getStatus(): ShizukuStatusSnapshot {
    val ctx = appContext
    val enabled = isEnabledPref()
    val running = safePingBinder()
    val installed = running || (ctx != null && isPackageInstalled(ctx, SHIZUKU_MANAGER_PACKAGE))
    val permissionGranted =
      running &&
        try {
          !Shizuku.isPreV11() && Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED
        } catch (_: Throwable) {
          false
        }
    val serviceBound = synchronized(stateLock) { userService != null }

    val state =
      when {
        !installed -> "unavailable"
        !running -> "not_running"
        !permissionGranted -> "permission_required"
        enabled && serviceBound -> "active"
        enabled -> "active"
        else -> "ready"
      }

    return ShizukuStatusSnapshot(
      state = state,
      enabled = enabled,
      installed = installed,
      running = running,
      permissionGranted = permissionGranted,
      serviceBound = serviceBound,
    )
  }

  fun requestPermission() {
    if (!safePingBinder()) {
      notifyStatusChanged()
      return
    }
    try {
      if (Shizuku.isPreV11()) {
        notifyStatusChanged()
        return
      }
      if (Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED) {
        syncServiceBinding()
        notifyStatusChanged()
      } else if (!Shizuku.shouldShowRequestPermissionRationale()) {
        Shizuku.requestPermission(SHIZUKU_PERMISSION_REQUEST_CODE)
      } else {
        Shizuku.requestPermission(SHIZUKU_PERMISSION_REQUEST_CODE)
      }
    } catch (t: Throwable) {
      Log.w(TAG, "Shizuku requestPermission failed", t)
      notifyStatusChanged()
    }
  }

  fun setEnabled(enabled: Boolean) {
    setEnabledPref(enabled)
    if (enabled && safePingBinder()) {
      val granted =
        try {
          !Shizuku.isPreV11() && Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED
        } catch (_: Throwable) {
          false
        }
      if (!granted) {
        requestPermission()
      }
    }
    syncServiceBinding()
    notifyStatusChanged()
  }

  fun syncServiceBinding() {
    val ctx = appContext ?: return
    val status = getStatus()
    if (!status.enabled || !status.running || !status.permissionGranted) {
      unbindUserService()
      return
    }

    synchronized(stateLock) {
      if (userService != null || isBinding) return
      isBinding = true
    }

    try {
      Shizuku.bindUserService(buildUserServiceArgs(ctx), userServiceConnection)
    } catch (t: Throwable) {
      Log.w(TAG, "bindUserService failed", t)
      synchronized(stateLock) {
        isBinding = false
      }
    }
  }

  private fun unbindUserService() {
    val ctx = appContext ?: return
    val watcherToDestroy: IClipboardWatcher?
    synchronized(stateLock) {
      watcherToDestroy = userService
      userService = null
      isBinding = false
    }
    if (watcherToDestroy == null) return
    try {
      Shizuku.unbindUserService(buildUserServiceArgs(ctx), userServiceConnection, true)
    } catch (_: Throwable) {
      try {
        watcherToDestroy.destroy()
      } catch (_: Throwable) {
      }
    }
  }

  private fun buildUserServiceArgs(context: Context): Shizuku.UserServiceArgs {
    return Shizuku.UserServiceArgs(
        ComponentName(context.packageName, ShizukuClipboardUserService::class.java.name)
      )
      .daemon(false)
      .processNameSuffix("clipboard_watcher")
      .debuggable(BuildConfig.DEBUG)
      .version(BuildConfig.VERSION_CODE)
  }

  private fun handleObservedText(rawText: String) {
    if (!isEnabledPref()) return
    val normalized = rawText.replace("\r\n", "\n").trimEnd('\u0000')
    val sha256 = sha256Hex(normalized)

    synchronized(stateLock) {
      if (lastObservedSha256 == sha256) {
        return
      }
      lastObservedSha256 = sha256
    }

    // Never echo clips back that KlipDrop just received from a remote peer.
    if (KlipDropNativeBridge.tryIsRemoteTextSuppressed(rawText)) {
      return
    }

    KlipDropNativeBridge.tryPushText(rawText)
  }

  private fun notifyStatusChanged() {
    val webView = webViewRef?.get() ?: return
    val json = getStatus().toJsonObject().toString()
    val js =
      "if (typeof window.__klipdropOnShizukuStatusChanged === 'function') { window.__klipdropOnShizukuStatusChanged($json); }"
    mainHandler.post {
      webView.evaluateJavascript(js, null)
    }
  }

  private fun isEnabledPref(): Boolean {
    val ctx = appContext ?: return false
    return ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      .getBoolean(KEY_AUTO_SYNC_ENABLED, false)
  }

  private fun setEnabledPref(enabled: Boolean) {
    val ctx = appContext ?: return
    ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      .edit()
      .putBoolean(KEY_AUTO_SYNC_ENABLED, enabled)
      .apply()
  }

  private fun safePingBinder(): Boolean {
    return try {
      Shizuku.pingBinder()
    } catch (_: Throwable) {
      false
    }
  }

  private fun isPackageInstalled(context: Context, packageName: String): Boolean {
    return try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        context.packageManager.getPackageInfo(packageName, PackageManager.PackageInfoFlags.of(0L))
      } else {
        @Suppress("DEPRECATION")
        context.packageManager.getPackageInfo(packageName, 0)
      }
      true
    } catch (_: Throwable) {
      false
    }
  }

  private fun sha256Hex(value: String): String {
    val digest = MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8))
    return digest.joinToString("") { "%02x".format(it) }
  }
}
