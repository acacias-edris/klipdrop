package com.klipdrop.app

import android.content.ClipData
import android.content.ClipDescription
import android.content.IOnPrimaryClipChangedListener
import android.os.Build
import android.os.IBinder
import android.os.Process
import android.os.UserHandle
import android.util.Log
import java.lang.reflect.Method
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.system.exitProcess

class ShizukuClipboardUserService : IClipboardWatcher.Stub() {
  private val worker = Executors.newSingleThreadExecutor()
  private val destroyed = AtomicBoolean(false)
  private val registerLock = Any()

  @Volatile private var callback: IClipboardCallback? = null
  private var clipboardService: Any? = null
  private var registeredPackage: String? = null
  private var registeredListener: IOnPrimaryClipChangedListener? = null

  private val clipChangedListener =
    object : IOnPrimaryClipChangedListener.Stub() {
      override fun dispatchPrimaryClipChanged() {
        if (destroyed.get()) return
        worker.execute { readAndDispatchPrimaryClip() }
      }
    }

  override fun registerCallback(cb: IClipboardCallback?) {
    if (destroyed.get()) return
    callback = cb
    worker.execute { ensureListenerRegistered() }
  }

  override fun destroy() {
    if (!destroyed.compareAndSet(false, true)) return
    callback = null
    synchronized(registerLock) {
      unregisterListenerLocked()
    }
    worker.shutdownNow()
    exitProcess(0)
  }

  private fun ensureListenerRegistered() {
    if (destroyed.get()) return
    synchronized(registerLock) {
      if (registeredListener != null && clipboardService != null) return
      val service = resolveClipboardService() ?: return
      val listenerClass = IOnPrimaryClipChangedListener::class.java
      val methods =
        service.javaClass.methods.filter {
          it.name == "addPrimaryClipChangedListener" &&
            it.parameterTypes.isNotEmpty() &&
            it.parameterTypes[0].isAssignableFrom(listenerClass)
        }
      val userId = resolveUserId()

      for (pkg in candidateCallingPackages()) {
        for (method in methods) {
          val args = buildClipboardArgs(method, clipChangedListener, pkg, userId) ?: continue
          try {
            method.invoke(service, *args)
            clipboardService = service
            registeredPackage = pkg
            registeredListener = clipChangedListener
            Log.i(TAG, "Registered Shizuku primary clip listener with package=$pkg")
            return
          } catch (t: Throwable) {
            Log.w(TAG, "addPrimaryClipChangedListener($pkg, ${method.parameterTypes.size}) failed", t)
          }
        }
      }
    }
  }

  private fun unregisterListenerLocked() {
    val service = clipboardService ?: return
    val listener = registeredListener ?: return
    val pkg = registeredPackage ?: "com.android.shell"
    val userId = resolveUserId()
    val listenerClass = IOnPrimaryClipChangedListener::class.java
    val methods =
      service.javaClass.methods.filter {
        it.name == "removePrimaryClipChangedListener" &&
          it.parameterTypes.isNotEmpty() &&
          it.parameterTypes[0].isAssignableFrom(listenerClass)
      }
    for (method in methods) {
      val args = buildClipboardArgs(method, listener, pkg, userId) ?: continue
      try {
        method.invoke(service, *args)
        break
      } catch (_: Throwable) {
      }
    }
    registeredListener = null
    clipboardService = null
    registeredPackage = null
  }

  private fun readAndDispatchPrimaryClip() {
    if (destroyed.get()) return
    val cb = callback ?: return
    val service =
      synchronized(registerLock) { clipboardService } ?: resolveClipboardService() ?: return
    val clip = fetchPrimaryClip(service) ?: return
    val desc = clip.description
    if (isSensitiveClip(desc)) {
      return
    }
    if (clip.itemCount <= 0) {
      return
    }
    val text = clip.getItemAt(0)?.text?.toString() ?: return
    if (text.isBlank()) {
      return
    }
    try {
      cb.onTextClipChanged(text)
    } catch (t: Throwable) {
      Log.w(TAG, "Failed to forward clipboard update to main app process", t)
    }
  }

  private fun fetchPrimaryClip(service: Any): ClipData? {
    val methods = service.javaClass.methods.filter { it.name == "getPrimaryClip" }
    val userId = resolveUserId()
    val pkgs = buildList {
      registeredPackage?.let { add(it) }
      for (candidate in candidateCallingPackages()) {
        if (candidate != registeredPackage) add(candidate)
      }
    }

    for (pkg in pkgs) {
      for (method in methods) {
        val args = buildClipboardArgs(method, null, pkg, userId) ?: continue
        try {
          return method.invoke(service, *args) as? ClipData
        } catch (_: Throwable) {
        }
      }
    }
    return null
  }

  private fun resolveClipboardService(): Any? {
    return try {
      val smClass = Class.forName("android.os.ServiceManager")
      val getService = smClass.getMethod("getService", String::class.java)
      val binder = getService.invoke(null, "clipboard") as? IBinder ?: return null
      val stubClass = Class.forName("android.content.IClipboard\$Stub")
      val asInterface = stubClass.getMethod("asInterface", IBinder::class.java)
      asInterface.invoke(null, binder)
    } catch (t: Throwable) {
      Log.w(TAG, "Unable to resolve android.content.IClipboard", t)
      null
    }
  }

  private fun buildClipboardArgs(
    method: Method,
    listener: IOnPrimaryClipChangedListener?,
    callingPackage: String,
    userId: Int,
  ): Array<Any?>? {
    val params = method.parameterTypes
    val args = arrayOfNulls<Any?>(params.size)
    var stringCount = 0
    var intCount = 0
    for (i in params.indices) {
      val type = params[i]
      when {
        listener != null && i == 0 && type.isAssignableFrom(IOnPrimaryClipChangedListener::class.java) -> {
          args[i] = listener
        }
        type == String::class.java -> {
          args[i] = if (stringCount == 0) callingPackage else null
          stringCount++
        }
        type == Int::class.javaPrimitiveType || type == Int::class.javaObjectType -> {
          // Signatures after package name pass userId first, then optional deviceId (0 = default).
          args[i] = if (intCount == 0) userId else 0
          intCount++
        }
        else -> return null
      }
    }
    return args
  }

  private fun candidateCallingPackages(): List<String> {
    return if (Process.myUid() == Process.SHELL_UID) {
      listOf("com.android.shell", "com.klipdrop.app")
    } else {
      listOf("com.android.shell", "android", "com.klipdrop.app")
    }
  }

  private fun resolveUserId(): Int {
    return try {
      val method = UserHandle::class.java.getMethod("myUserId")
      (method.invoke(null) as? Int) ?: 0
    } catch (_: Throwable) {
      0
    }
  }

  private fun isSensitiveClip(desc: ClipDescription?): Boolean {
    val extras = desc?.extras ?: return false
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      if (extras.getBoolean(ClipDescription.EXTRA_IS_SENSITIVE, false)) {
        return true
      }
    }
    return extras.getBoolean(EXTRA_IS_SENSITIVE_COMPAT, false)
  }

  companion object {
    private const val TAG = "KlipDropShizukuSvc"
    private const val EXTRA_IS_SENSITIVE_COMPAT = "android.content.extra.IS_SENSITIVE"
  }
}
