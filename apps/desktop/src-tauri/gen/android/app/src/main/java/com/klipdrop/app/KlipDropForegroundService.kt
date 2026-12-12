package com.klipdrop.app

import android.app.ForegroundServiceStartNotAllowedException
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

class KlipDropForegroundService : Service() {
  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    ensureNotificationChannel()
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent?.action == ACTION_STOP) {
      isRunning = false
      stopForegroundCompat()
      stopSelf()
      AndroidBridgePlugin.notifyStopRequested()
      return START_NOT_STICKY
    }

    val connectedCount = intent?.getIntExtra(EXTRA_CONNECTED_COUNT, 0) ?: 0
    val roomCode = intent?.getStringExtra(EXTRA_ROOM_CODE).orEmpty()
    val notification = buildNotification(connectedCount, roomCode)

    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        ServiceCompat.startForeground(
          this,
          NOTIFICATION_ID,
          notification,
          ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE
        )
      } else {
        startForeground(NOTIFICATION_ID, notification)
      }
      isRunning = true
    } catch (err: Exception) {
      isRunning = false
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
        err is ForegroundServiceStartNotAllowedException
      ) {
        stopSelf()
        return START_NOT_STICKY
      }
      stopSelf()
      return START_NOT_STICKY
    }

    return START_NOT_STICKY
  }

  override fun onTimeout(startId: Int) {
    isRunning = false
    stopForegroundCompat()
    stopSelf()
  }

  override fun onTimeout(startId: Int, fgsType: Int) {
    isRunning = false
    stopForegroundCompat()
    stopSelf()
  }

  override fun onDestroy() {
    isRunning = false
    super.onDestroy()
  }

  private fun stopForegroundCompat() {
    ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
  }

  private fun ensureNotificationChannel() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    if (manager.getNotificationChannel(CHANNEL_ID) != null) return

    val channel = NotificationChannel(
      CHANNEL_ID,
      "KlipDrop Active Bridge",
      NotificationManager.IMPORTANCE_LOW
    ).apply {
      description = "Keeps local clipboard sync and file transfers active in the background"
      setShowBadge(false)
      enableLights(false)
      enableVibration(false)
    }
    manager.createNotificationChannel(channel)
  }

  private fun buildNotification(connectedCount: Int, roomCode: String): Notification {
    val openIntent = Intent(this, MainActivity::class.java).apply {
      flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
    }
    val openPendingIntent = PendingIntent.getActivity(
      this,
      0,
      openIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

    val stopIntent = Intent(this, KlipDropForegroundService::class.java).apply {
      action = ACTION_STOP
    }
    val stopPendingIntent = PendingIntent.getService(
      this,
      1,
      stopIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

    val deviceWord = if (connectedCount == 1) "device" else "devices"
    val title = "KlipDrop Active · Connected to $connectedCount $deviceWord"
    val subtitle = if (roomCode.isNotBlank()) {
      "Room $roomCode · Clipboard & file bridge ready"
    } else {
      "Tap to open · Clipboard & file bridge ready"
    }

    return NotificationCompat.Builder(this, CHANNEL_ID)
      .setSmallIcon(R.mipmap.ic_launcher)
      .setContentTitle(title)
      .setContentText(subtitle)
      .setContentIntent(openPendingIntent)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setPriority(NotificationCompat.PRIORITY_LOW)
      .setCategory(NotificationCompat.CATEGORY_SERVICE)
      .addAction(0, "Disconnect / Stop", stopPendingIntent)
      .build()
  }

  companion object {
    const val CHANNEL_ID = "klipdrop_active_bridge"
    const val NOTIFICATION_ID = 4201
    const val ACTION_START_OR_UPDATE = "com.klipdrop.app.action.START_OR_UPDATE"
    const val ACTION_STOP = "com.klipdrop.app.action.STOP"
    const val EXTRA_CONNECTED_COUNT = "connected_count"
    const val EXTRA_ROOM_CODE = "room_code"

    @Volatile
    private var isRunning: Boolean = false

    fun startOrUpdate(context: Context, connectedCount: Int, roomCode: String) {
      val appContext = context.applicationContext
      val intent = Intent(appContext, KlipDropForegroundService::class.java).apply {
        action = ACTION_START_OR_UPDATE
        putExtra(EXTRA_CONNECTED_COUNT, connectedCount)
        putExtra(EXTRA_ROOM_CODE, roomCode)
      }

      if (isRunning) {
        try {
          appContext.startService(intent)
          return
        } catch (_: Exception) {
          // Fall through to startForegroundService if service was stopped externally
        }
      }

      try {
        ContextCompat.startForegroundService(appContext, intent)
      } catch (err: Exception) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
          err is ForegroundServiceStartNotAllowedException
        ) {
          // Android 12+/15/16 may block starting a foreground service while app is backgrounded.
          return
        }
      }
    }

    fun stop(context: Context) {
      val appContext = context.applicationContext
      isRunning = false
      try {
        appContext.stopService(Intent(appContext, KlipDropForegroundService::class.java))
      } catch (_: Exception) {
        // Ignore if service is not active
      }
    }
  }
}
