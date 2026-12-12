package com.klipdrop.app

object KlipDropNativeBridge {
  @JvmStatic
  private external fun pushClipboardText(text: String): Int

  @JvmStatic
  private external fun pushClipboardImage(pngBytes: ByteArray): Int

  @JvmStatic
  private external fun isRemoteTextSuppressed(text: String): Boolean

  fun tryPushText(text: String): Int {
    return try {
      pushClipboardText(text)
    } catch (_: UnsatisfiedLinkError) {
      -1
    }
  }

  fun tryPushImage(pngBytes: ByteArray): Int {
    return try {
      pushClipboardImage(pngBytes)
    } catch (_: UnsatisfiedLinkError) {
      -1
    }
  }

  fun tryIsRemoteTextSuppressed(text: String): Boolean {
    return try {
      isRemoteTextSuppressed(text)
    } catch (_: UnsatisfiedLinkError) {
      false
    }
  }
}
