# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# Keep JNI native bridge and WebView JavascriptInterface for release builds.
-keep class com.klipdrop.app.KlipDropNativeBridge {
    *;
}
-keepclassmembers class com.klipdrop.app.KlipDropShareBridge$JsBridge {
    public *;
}
-keep class com.klipdrop.app.ShizukuClipboardUserService {
    *;
}
-keep interface com.klipdrop.app.IClipboardWatcher { *; }
-keep class com.klipdrop.app.IClipboardWatcher$** { *; }
-keep interface com.klipdrop.app.IClipboardCallback { *; }
-keep class com.klipdrop.app.IClipboardCallback$** { *; }
-keep interface android.content.IOnPrimaryClipChangedListener { *; }
-keep class android.content.IOnPrimaryClipChangedListener$** { *; }

# Uncomment this to preserve the line number information for
# debugging stack traces.
#-keepattributes SourceFile,LineNumberTable

# If you keep the line number information, uncomment this to
# hide the original source file name.
#-renamesourcefileattribute SourceFile