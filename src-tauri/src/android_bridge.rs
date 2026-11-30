//! Android JNI bridge between Rust and `com.gaopengfei.floating_todo.WidgetBridge`.
//!
//! Caches `JavaVM`, a `GlobalRef` to the `WidgetBridge` class (so background Tokio
//! threads never depend on the bootstrap ClassLoader), and a `GlobalRef` to the
//! Android `Context`. Every JNI entry point is wrapped in `catch_unwind` and every
//! Rust->Kotlin call degrades gracefully if the bridge has not been initialized yet.

use jni::objects::{GlobalRef, JClass, JObject, JString, JValue};
use jni::{JNIEnv, JavaVM};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Mutex, OnceLock};

struct AndroidBridgeState {
    vm: JavaVM,
    bridge_class: GlobalRef,
    app_context: GlobalRef,
}

static BRIDGE: OnceLock<Mutex<Option<AndroidBridgeState>>> = OnceLock::new();

fn bridge_slot() -> &'static Mutex<Option<AndroidBridgeState>> {
    BRIDGE.get_or_init(|| Mutex::new(None))
}

fn with_bridge<T, F>(f: F) -> Result<Option<T>, String>
where
    F: FnOnce(&mut JNIEnv<'_>, &JClass<'_>, &JObject<'_>) -> jni::errors::Result<T>,
{
    let (vm, bridge_class, app_context) = {
        let guard = bridge_slot().lock().unwrap_or_else(|e| e.into_inner());
        let Some(state) = guard.as_ref() else {
            return Ok(None);
        };
        let vm_ptr = state.vm.get_java_vm_pointer();
        let vm = unsafe { JavaVM::from_raw(vm_ptr) }.map_err(|e| e.to_string())?;
        (vm, state.bridge_class.clone(), state.app_context.clone())
    };

    let mut env = vm.attach_current_thread().map_err(|e| e.to_string())?;
    let local_class = env
        .new_local_ref(bridge_class.as_obj())
        .map_err(|e| e.to_string())?;
    let class = JClass::from(local_class);
    let local_ctx = env
        .new_local_ref(app_context.as_obj())
        .map_err(|e| e.to_string())?;

    let result = f(&mut env, &class, &local_ctx);
    if env.exception_check().unwrap_or(false) {
        let _ = env.exception_clear();
    }
    match result {
        Ok(val) => Ok(Some(val)),
        Err(err) => Err(err.to_string()),
    }
}

fn jstring_to_option(env: &mut JNIEnv<'_>, obj: JObject<'_>) -> jni::errors::Result<Option<String>> {
    if obj.is_null() {
        return Ok(None);
    }
    let jstr = JString::from(obj);
    let rust_str: String = env.get_string(&jstr)?.into();
    Ok(Some(rust_str))
}

#[no_mangle]
pub extern "system" fn Java_com_gaopengfei_floating_1todo_WidgetBridge_nativeInitAndroidBridge(
    env: JNIEnv,
    class: JClass,
    app_context: JObject,
) {
    let _ = catch_unwind(AssertUnwindSafe(move || {
        if app_context.is_null() {
            return;
        }
        let Ok(vm) = env.get_java_vm() else {
            return;
        };
        let Ok(bridge_class) = env.new_global_ref(&class) else {
            return;
        };
        let Ok(app_context) = env.new_global_ref(&app_context) else {
            return;
        };
        let mut guard = bridge_slot().lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some(AndroidBridgeState {
            vm,
            bridge_class,
            app_context,
        });
    }));
}

#[no_mangle]
pub extern "system" fn Java_com_gaopengfei_floating_1todo_WidgetBridge_nativeEnqueueDeepLink(
    mut env: JNIEnv,
    _class: JClass,
    url: JString,
) {
    let _ = catch_unwind(AssertUnwindSafe(move || {
        if url.is_null() {
            return;
        }
        if let Ok(s) = env.get_string(&url) {
            let url_str = s.to_string_lossy().into_owned();
            crate::deep_links::enqueue_deep_link(url_str);
        }
        if env.exception_check().unwrap_or(false) {
            let _ = env.exception_clear();
        }
    }));
}

pub fn is_initialized() -> bool {
    bridge_slot()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .is_some()
}

pub fn notify_widgets() {
    let _ = with_bridge(|env, class, ctx| {
        env.call_static_method(
            class,
            "notifyWidgets",
            "(Landroid/content/Context;)V",
            &[JValue::Object(ctx)],
        )?;
        Ok(())
    });
}

pub fn apply_theme(theme: &str, custom_bg: Option<&str>) {
    let _ = with_bridge(|env, class, ctx| {
        let j_theme = env.new_string(theme)?;
        let j_bg = env.new_string(custom_bg.unwrap_or(""))?;
        env.call_static_method(
            class,
            "applyTheme",
            "(Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;)V",
            &[
                JValue::Object(ctx),
                JValue::Object(&j_theme),
                JValue::Object(&j_bg),
            ],
        )?;
        Ok(())
    });
}

pub fn share_backup_file(file_path: &str) -> Result<bool, String> {
    match with_bridge(|env, class, ctx| {
        let j_path = env.new_string(file_path)?;
        let res = env.call_static_method(
            class,
            "shareBackupFile",
            "(Landroid/content/Context;Ljava/lang/String;)Z",
            &[JValue::Object(ctx), JValue::Object(&j_path)],
        )?;
        res.z()
    })? {
        Some(ok) => Ok(ok),
        None => Ok(false),
    }
}

pub fn read_content_uri(uri: &str) -> Result<Option<String>, String> {
    match with_bridge(|env, class, ctx| {
        let j_uri = env.new_string(uri)?;
        let obj = env
            .call_static_method(
                class,
                "readContentUri",
                "(Landroid/content/Context;Ljava/lang/String;)Ljava/lang/String;",
                &[JValue::Object(ctx), JValue::Object(&j_uri)],
            )?
            .l()?;
        jstring_to_option(env, obj)
    })? {
        Some(content) => Ok(content),
        None => Err("Android 原生桥接尚未初始化".into()),
    }
}

pub fn credential_get(service: &str, account: &str) -> Result<Option<String>, String> {
    match with_bridge(|env, class, ctx| {
        let j_service = env.new_string(service)?;
        let j_account = env.new_string(account)?;
        let obj = env
            .call_static_method(
                class,
                "credentialGet",
                "(Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;",
                &[
                    JValue::Object(ctx),
                    JValue::Object(&j_service),
                    JValue::Object(&j_account),
                ],
            )?
            .l()?;
        jstring_to_option(env, obj)
    })? {
        Some(secret) => Ok(secret),
        None => Err("Android 原生凭据桥接尚未初始化".into()),
    }
}

pub fn credential_set(service: &str, account: &str, secret: &str) -> Result<bool, String> {
    match with_bridge(|env, class, ctx| {
        let j_service = env.new_string(service)?;
        let j_account = env.new_string(account)?;
        let j_secret = env.new_string(secret)?;
        let res = env.call_static_method(
            class,
            "credentialSet",
            "(Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)Z",
            &[
                JValue::Object(ctx),
                JValue::Object(&j_service),
                JValue::Object(&j_account),
                JValue::Object(&j_secret),
            ],
        )?;
        res.z()
    })? {
        Some(ok) => Ok(ok),
        None => Err("Android 原生凭据桥接尚未初始化".into()),
    }
}

#[allow(dead_code)]
pub fn credential_delete(service: &str, account: &str) -> Result<bool, String> {
    match with_bridge(|env, class, ctx| {
        let j_service = env.new_string(service)?;
        let j_account = env.new_string(account)?;
        let res = env.call_static_method(
            class,
            "credentialDelete",
            "(Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;)Z",
            &[
                JValue::Object(ctx),
                JValue::Object(&j_service),
                JValue::Object(&j_account),
            ],
        )?;
        res.z()
    })? {
        Some(ok) => Ok(ok),
        None => Ok(false),
    }
}

/// Reads `android.os.Build.MODEL` via JNI for human-friendly LAN device naming.
pub fn device_model() -> Option<String> {
    with_bridge(|env, _class, _ctx| {
        let build_cls = env.find_class("android/os/Build")?;
        let model = env
            .get_static_field(build_cls, "MODEL", "Ljava/lang/String;")?
            .l()?;
        jstring_to_option(env, model)
    })
    .ok()
    .flatten()
    .flatten()
    .map(|s| s.trim().to_owned())
    .filter(|s| !s.is_empty())
}
