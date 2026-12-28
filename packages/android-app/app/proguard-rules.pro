# Keep WebView JS bridge methods
-keepclassmembers class com.ensocode.app.web.EnsoNativeBridge {
    @android.webkit.JavascriptInterface <methods>;
}

# Keep reflective transport backend discovery
-keep class com.ensocode.app.service.AndroidTransportBackend { *; }
-keep class com.ensocode.app.bridge.** { *; }

# Keep OkHttp / Kwik / ZXing runtime classes
-dontwarn okhttp3.**
-dontwarn okio.**
-dontwarn tech.kwik.**
-dontwarn at.favre.lib.**
-keep class tech.kwik.** { *; }
