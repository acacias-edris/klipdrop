package com.klipdrop.app

import android.app.Activity
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.util.Base64
import android.widget.Toast
import java.io.ByteArrayOutputStream
import java.util.concurrent.Executors

class ClipboardPushActivity : Activity() {
  private var waitingForClipboardFocus = false
  private var handledClipboard = false
  private val imageExecutor = Executors.newSingleThreadExecutor()

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)

    when (intent?.action) {
      Intent.ACTION_PROCESS_TEXT -> handleProcessText(intent)
      ACTION_PUSH_CLIPBOARD -> {
        waitingForClipboardFocus = true
      }
      else -> finish()
    }
  }

  override fun onWindowFocusChanged(hasFocus: Boolean) {
    super.onWindowFocusChanged(hasFocus)
    if (!hasFocus || !waitingForClipboardFocus || handledClipboard) return
    waitingForClipboardFocus = false
    handledClipboard = true
    readAndPushClipboard()
  }

  override fun onDestroy() {
    imageExecutor.shutdown()
    super.onDestroy()
  }

  private fun handleProcessText(incoming: Intent) {
    val selectedText = incoming.getCharSequenceExtra(Intent.EXTRA_PROCESS_TEXT)?.toString().orEmpty()
    if (selectedText.isNotBlank()) {
      dispatchTextPush(selectedText)
    }
    finish()
  }

  private fun readAndPushClipboard() {
    val manager = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
    val clip = manager.primaryClip
    if (clip == null || clip.itemCount == 0) {
      Toast.makeText(applicationContext, "Clipboard is empty", Toast.LENGTH_SHORT).show()
      finish()
      return
    }

    if (isSensitiveClip(clip.description)) {
      Toast.makeText(applicationContext, "Skipped sensitive clipboard item", Toast.LENGTH_SHORT)
        .show()
      finish()
      return
    }

    val item = clip.getItemAt(0)
    val uri = item.uri
    if (uri != null && isImageClip(clip.description, uri)) {
      pushImageUri(uri)
      return
    }

    val text =
      item.text?.toString()?.takeIf { it.isNotBlank() }
        ?: item.coerceToText(this)?.toString().orEmpty()

    if (text.isNotBlank()) {
      dispatchTextPush(text)
    } else {
      Toast.makeText(applicationContext, "Nothing to send from clipboard", Toast.LENGTH_SHORT)
        .show()
    }
    finish()
  }

  private fun pushImageUri(uri: Uri) {
    imageExecutor.execute {
      val pngBytes =
        try {
          contentResolver.openInputStream(uri)?.use { stream ->
            val bitmap = BitmapFactory.decodeStream(stream)
            if (bitmap != null) {
              try {
                ByteArrayOutputStream().use { out ->
                  bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)
                  out.toByteArray()
                }
              } finally {
                bitmap.recycle()
              }
            } else {
              null
            }
          }
        } catch (_: Exception) {
          null
        }

      runOnUiThread {
        if (pngBytes != null && pngBytes.isNotEmpty()) {
          dispatchImagePush(pngBytes)
        } else {
          Toast.makeText(applicationContext, "Could not read clipboard image", Toast.LENGTH_SHORT)
            .show()
        }
        finish()
      }
    }
  }

  private fun dispatchTextPush(text: String) {
    when (KlipDropNativeBridge.tryPushText(text)) {
      1 -> {
        Toast.makeText(applicationContext, "Sent to KlipDrop", Toast.LENGTH_SHORT).show()
      }
      0 -> {
        KlipDropShareBridge.enqueue(PendingSharePayload.TextClip(text))
        Toast.makeText(
          applicationContext,
          "Queued — connect a device in KlipDrop",
          Toast.LENGTH_SHORT
        ).show()
      }
      else -> {
        KlipDropShareBridge.enqueue(PendingSharePayload.TextClip(text))
        launchMainActivity()
      }
    }
  }

  private fun dispatchImagePush(pngBytes: ByteArray) {
    when (KlipDropNativeBridge.tryPushImage(pngBytes)) {
      1 -> {
        Toast.makeText(applicationContext, "Sent to KlipDrop", Toast.LENGTH_SHORT).show()
      }
      0 -> {
        val base64Png = Base64.encodeToString(pngBytes, Base64.NO_WRAP)
        KlipDropShareBridge.enqueue(PendingSharePayload.ImageClip(base64Png))
        Toast.makeText(
          applicationContext,
          "Queued — connect a device in KlipDrop",
          Toast.LENGTH_SHORT
        ).show()
      }
      else -> {
        val base64Png = Base64.encodeToString(pngBytes, Base64.NO_WRAP)
        KlipDropShareBridge.enqueue(PendingSharePayload.ImageClip(base64Png))
        launchMainActivity()
      }
    }
  }

  private fun isSensitiveClip(description: ClipDescription): Boolean {
    val extras = description.extras ?: return false
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      extras.getBoolean(ClipDescription.EXTRA_IS_SENSITIVE, false)
    } else {
      extras.getBoolean("android.content.extra.IS_SENSITIVE", false)
    }
  }

  private fun isImageClip(description: ClipDescription, uri: Uri): Boolean {
    if (description.hasMimeType("image/*")) return true
    val resolvedType = contentResolver.getType(uri)
    return resolvedType?.startsWith("image/") == true
  }

  private fun launchMainActivity() {
    val launchIntent =
      Intent(this, MainActivity::class.java).apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
      }
    startActivity(launchIntent)
  }

  companion object {
    const val ACTION_PUSH_CLIPBOARD = "com.klipdrop.app.ACTION_PUSH_CLIPBOARD"
  }
}
