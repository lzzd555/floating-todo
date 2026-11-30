# Project-specific R8/ProGuard rules for Floating Todo

# Preserve JNI bridge entry points and Rust -> Kotlin callback signatures.
-keep class com.gaopengfei.floating_todo.WidgetBridge { *; }
-keep class com.gaopengfei.floating_todo.AndroidKeystoreCredentials { *; }
-keep class com.gaopengfei.floating_todo.MainActivity { *; }
