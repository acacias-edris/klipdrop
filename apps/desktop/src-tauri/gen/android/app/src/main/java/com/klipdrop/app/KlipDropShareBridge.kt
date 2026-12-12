package com.klipdrop.app

import android.content.ContentResolver
import android.content.Context
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.provider.OpenableColumns
import android.webkit.JavascriptInterface
import android.webkit.WebView
import java.io.File
import java.io.FileOutputStream
import java.lang.ref.WeakReference
import java.util.concurrent.Executors
import org.json.JSONArray
import org.json.JSONObject

sealed class PendingSharePayload {
  data class TextClip(val text: String) : PendingSharePayload()
  data class ImageClip(val base64Png: String) : PendingSharePayload()
  data class FilePaths(val paths: List<String>) : PendingSharePayload()

  fun toJsonObject(): JSONObject =
    when (this) {
      is TextClip ->
        JSONObject().apply {
          put("kind", "text")
          put("text", text)
        }
      is ImageClip ->
        JSONObject().apply {
          put("kind", "image")
          put("base64Png", base64Png)
        }
      is FilePaths ->
        JSONObject().apply {
          put("kind", "files")
          put("paths", JSONArray(paths))
        }
    }
}

object KlipDropShareBridge {
  private const val INBOX_DIR_NAME = "klipdrop_share_inbox"
  private const val STALE_FILE_AGE_MS = 24L * 60L * 60L * 1000L

  private val queueLock = Any()
  private val pendingQueue = ArrayDeque<PendingSharePayload>()
  private val mainHandler = Handler(Looper.getMainLooper())
  private val stagingExecutor = Executors.newSingleThreadExecutor()

  @Volatile
  private var webViewRef: WeakReference<WebView>? = null

  fun attachWebView(webView: WebView) {
    webViewRef = WeakReference(webView)
  }

  fun enqueue(payload: PendingSharePayload) {
    val activeWebView = webViewRef?.get()
    if (activeWebView == null) {
      synchronized(queueLock) {
        pendingQueue.addLast(payload)
      }
      return
    }

    val quotedJson = JSONObject.quote(payload.toJsonObject().toString())
    val script =
      "(function(){ if (typeof window.__klipdropOnAndroidShare === 'function') { window.__klipdropOnAndroidShare(JSON.parse($quotedJson)); return true; } return false; })()"

    mainHandler.post {
      val current = webViewRef?.get()
      if (current == null) {
        synchronized(queueLock) {
          pendingQueue.addLast(payload)
        }
        return@post
      }
      try {
        current.evaluateJavascript(script) { result ->
          if (result != "true") {
            synchronized(queueLock) {
              pendingQueue.addLast(payload)
            }
          }
        }
      } catch (_: Exception) {
        synchronized(queueLock) {
          pendingQueue.addLast(payload)
        }
      }
    }
  }

  fun stageAndEnqueueUris(context: Context, uris: List<Uri>) {
    if (uris.isEmpty()) return
    val appContext = context.applicationContext
    stagingExecutor.execute {
      val stagedPaths = stageContentUris(appContext, uris)
      if (stagedPaths.isNotEmpty()) {
        enqueue(PendingSharePayload.FilePaths(stagedPaths))
      }
    }
  }

  fun stageContentUris(context: Context, uris: List<Uri>): List<String> {
    if (uris.isEmpty()) return emptyList()
    val appContext = context.applicationContext
    val inboxDir = File(appContext.cacheDir, INBOX_DIR_NAME).apply { mkdirs() }
    cleanStaleInboxEntries(inboxDir, System.currentTimeMillis())

    val batchDir = File(inboxDir, "batch_${System.currentTimeMillis()}").apply { mkdirs() }
    val outPaths = mutableListOf<String>()

    uris.forEachIndexed { index, uri ->
      val displayName = resolveDisplayName(appContext, uri)
      val safeName = sanitizeFileName(displayName, index)
      val targetFile = uniqueTargetFile(batchDir, safeName)

      try {
        appContext.contentResolver.openInputStream(uri)?.use { input ->
          FileOutputStream(targetFile).use { output ->
            input.copyTo(output)
          }
          outPaths.add(targetFile.absolutePath)
        }
      } catch (_: Exception) {
        targetFile.delete()
      }
    }

    return outPaths
  }

  private fun cleanStaleInboxEntries(inboxDir: File, nowMs: Long) {
    val entries = inboxDir.listFiles() ?: return
    for (entry in entries) {
      if (nowMs - entry.lastModified() > STALE_FILE_AGE_MS) {
        entry.deleteRecursively()
      }
    }
  }

  private fun resolveDisplayName(context: Context, uri: Uri): String? {
    if (uri.scheme == ContentResolver.SCHEME_CONTENT) {
      try {
        context.contentResolver
          .query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
          ?.use { cursor ->
            if (cursor.moveToFirst()) {
              val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
              if (idx >= 0) {
                val name = cursor.getString(idx)
                if (!name.isNullOrBlank()) return name
              }
            }
          }
      } catch (_: Exception) {
        // Fall through to path segment fallback
      }
    }
    return uri.lastPathSegment
  }

  private fun sanitizeFileName(raw: String?, fallbackIndex: Int): String {
    val cleaned =
      raw
        ?.substringAfterLast('/')
        ?.substringAfterLast('\\')
        ?.replace("..", "_")
        ?.replace("\u0000", "")
        ?.trim()
        .orEmpty()
    if (cleaned.isEmpty() || cleaned == "." || cleaned == "..") {
      return "shared_${System.currentTimeMillis()}_$fallbackIndex.bin"
    }
    return cleaned
  }

  private fun uniqueTargetFile(dir: File, fileName: String): File {
    val initial = File(dir, fileName)
    if (!initial.exists()) return initial
    val dotIdx = fileName.lastIndexOf('.')
    val stem = if (dotIdx > 0) fileName.substring(0, dotIdx) else fileName
    val ext = if (dotIdx > 0) fileName.substring(dotIdx) else ""
    var counter = 1
    while (true) {
      val candidate = File(dir, "${stem}_$counter$ext")
      if (!candidate.exists()) return candidate
      counter++
    }
  }

  class JsBridge {
    @JavascriptInterface
    fun consumePendingShares(): String {
      val items =
        synchronized(queueLock) {
          val copy = pendingQueue.toList()
          pendingQueue.clear()
          copy
        }
      val jsonArray = JSONArray()
      for (item in items) {
        jsonArray.put(item.toJsonObject())
      }
      return jsonArray.toString()
    }

    @JavascriptInterface
    fun getShizukuStatus(): String {
      return ShizukuClipboardManager.getStatus().toJsonObject().toString()
    }

    @JavascriptInterface
    fun requestShizukuPermission() {
      ShizukuClipboardManager.requestPermission()
    }

    @JavascriptInterface
    fun setShizukuAutoSync(enabled: Boolean) {
      ShizukuClipboardManager.setEnabled(enabled)
    }
  }
}
