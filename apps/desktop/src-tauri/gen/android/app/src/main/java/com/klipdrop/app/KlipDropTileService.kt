package com.klipdrop.app

import android.app.PendingIntent
import android.content.Intent
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService

class KlipDropTileService : TileService() {
  override fun onStartListening() {
    super.onStartListening()
    qsTile?.apply {
      label = "Push Clipboard"
      state = Tile.STATE_ACTIVE
      updateTile()
    }
  }

  override fun onClick() {
    super.onClick()
    val intent =
      Intent(this, ClipboardPushActivity::class.java).apply {
        action = ClipboardPushActivity.ACTION_PUSH_CLIPBOARD
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      val pendingIntent =
        PendingIntent.getActivity(
          this,
          0,
          intent,
          PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
      startActivityAndCollapse(pendingIntent)
    } else {
      @Suppress("DEPRECATION")
      startActivityAndCollapse(intent)
    }
  }
}
