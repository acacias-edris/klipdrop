# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# Keep JNI native bridge, WebView JavascriptInterface, Shizuku AIDL/UserService, and Android background entrypoints for R8 release builds.
-keep class com.klipdrop.app.KlipDropNativeBridge {
    *;
}
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
-keepclassmembers class com.klipdrop.app.KlipDropShareBridge$JsBridge {
    public *;
}
-keep class com.klipdrop.app.ShizukuClipboardUserService {
    *;
}
-keep interface com.klipdrop.app.IClipboardWatcher { *; }
-keep class com.klipdrop.app.IClipboardWatcher$* { *; }
-keep interface com.klipdrop.app.IClipboardCallback { *; }
-keep class com.klipdrop.app.IClipboardCallback$* { *; }
-keep interface android.content.IOnPrimaryClipChangedListener { *; }
-keep class android.content.IOnPrimaryClipChangedListener$* { *; }
-keep class rikka.shizuku.** { *; }
-keep class com.klipdrop.app.KlipDropForegroundService { *; }
-keep class com.klipdrop.app.ClipboardPushActivity { *; }
-keep class com.klipdrop.app.KlipDropTileService { *; }

# Uncomment this to preserve the line number information for
# debugging stack traces.
#-keepattributes SourceFile,LineNumberTable

# If you keep the line number information, uncomment this to
# hide the original source file name.
#-renamesourcefileattribute SourceFile
# Tauri v2 Mobile Plugins, Annotations & Jackson IPC Serialization
-keep class app.tauri.** { *; }
-keep @app.tauri.annotation.TauriPlugin class * { *; }
-keep @app.tauri.annotation.InvokeArg class * { *; }
-keepclassmembers class * {
    @app.tauri.annotation.Command <methods>;
}
-keep class com.klipdrop.app.TauriActivity { *; }
-keep class com.klipdrop.app.MainActivity { *; }
-keep class com.fasterxml.jackson.** { *; }
-dontwarn com.fasterxml.jackson.**

# CameraX, ML Kit Barcode Scanning & Component Discovery (reflection-loaded)
-keep class androidx.camera.** { *; }
-keep class androidx.startup.** { *; }
-keep class com.google.mlkit.** { *; }
-keep class com.google.firebase.components.** { *; }
-keep class * implements com.google.firebase.components.ComponentRegistrar { *; }
-keep class com.google.android.gms.internal.mlkit_vision_barcode** { *; }
-keep class com.google.android.gms.vision.** { *; }
