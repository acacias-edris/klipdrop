package com.klipdrop.app

import android.Manifest
import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.util.Base64
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import app.tauri.plugin.PluginManager
import java.io.File
import java.io.FileOutputStream
import java.lang.ref.WeakReference

@InvokeArg
internal class SyncServiceArgs {
  var connectedCount: Int = 0
  var roomCode: String = ""
}

@InvokeArg
internal class WriteImagePngArgs {
  lateinit var pngBase64: String
}

@TauriPlugin
class AndroidBridgePlugin(private val activity: Activity) : Plugin(activity) {
  private var notificationPermissionRequested = false

  init {
    activeInstance = WeakReference(this)
  }

  @Command
  fun syncForegroundService(invoke: Invoke) {
    val args = invoke.parseArgs(SyncServiceArgs::class.java)
    val startService = {
      KlipDropForegroundService.startOrUpdate(activity, args.connectedCount, args.roomCode)
      invoke.resolve()
    }

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
      ContextCompat.checkSelfPermission(activity, Manifest.permission.POST_NOTIFICATIONS) !=
        PackageManager.PERMISSION_GRANTED &&
      !notificationPermissionRequested
    ) {
      notificationPermissionRequested = true
      activity.runOnUiThread {
        try {
          PluginManager.requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS)) {
            startService()
          }
        } catch (_: Exception) {
          startService()
        }
      }
      return
    }

    startService()
  }

  @Command
  fun stopForegroundService(invoke: Invoke) {
    KlipDropForegroundService.stop(activity)
    invoke.resolve()
  }

  @Command
  fun writeImagePng(invoke: Invoke) {
    val args = invoke.parseArgs(WriteImagePngArgs::class.java)
    try {
      val pngBytes = Base64.decode(args.pngBase64, Base64.DEFAULT)
      if (pngBytes.isEmpty()) {
        invoke.reject("empty image payload")
        return
      }

      val cacheDir = File(activity.cacheDir, "clipboard_images").apply { mkdirs() }
      pruneOldClipboardImages(cacheDir, maxKeep = 8)

      val outFile = File(cacheDir, "klipdrop_clip_${System.currentTimeMillis()}.png")
      FileOutputStream(outFile).use { stream ->
        stream.write(pngBytes)
      }

      val uri = FileProvider.getUriForFile(
        activity,
        "${activity.packageName}.fileprovider",
        outFile
      )

      activity.runOnUiThread {
        try {
          val manager =
            activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
          val clip = ClipData.newUri(activity.contentResolver, "KlipDrop Image", uri)
          manager.setPrimaryClip(clip)
          invoke.resolve()
        } catch (err: Exception) {
          invoke.reject(err.message ?: "failed to set image on clipboard")
        }
      }
    } catch (err: Exception) {
      invoke.reject(err.message ?: "failed to write clipboard image")
    }
  }

  private fun pruneOldClipboardImages(dir: File, maxKeep: Int) {
    val existing = dir.listFiles()?.sortedByDescending { it.lastModified() } ?: return
    if (existing.size <= maxKeep) return
    for (stale in existing.drop(maxKeep)) {
      stale.delete()
    }
  }

  companion object {
    @Volatile
    private var activeInstance: WeakReference<AndroidBridgePlugin>? = null

    fun notifyStopRequested() {
      activeInstance?.get()?.trigger("stop_requested", JSObject())
    }
  }
}
