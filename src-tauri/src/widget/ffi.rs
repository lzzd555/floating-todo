//! Android JNI entry points for `com.gaopengfei.floating_todo.WidgetBridge`.
//!
//! Every exported function wraps its body in `std::panic::catch_unwind` so Rust
//! panics never unwind across JNI boundaries.

use jni::objects::{JClass, JString};
use jni::sys::jstring;
use jni::JNIEnv;
use serde::Serialize;
use serde_json::json;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::Path;

use super::projection::WidgetSnapshot;
use super::store::{
    widget_load_snapshot, widget_load_timezone, widget_toggle_task, DEFAULT_TIME_ZONE,
};

fn jni_json_response<T: Serialize>(env: JNIEnv, result: Result<T, String>) -> jstring {
    let body = match result {
        Ok(data) => json!({ "ok": true, "snapshot": data }).to_string(),
        Err(error) => json!({ "ok": false, "error": error }).to_string(),
    };
    if env.exception_check().unwrap_or(false) {
        let _ = env.exception_clear();
    }
    env.new_string(body)
        .map(|s| s.into_raw())
        .unwrap_or(std::ptr::null_mut())
}

fn read_jstring(env: &mut JNIEnv, input: &JString) -> Result<String, String> {
    if input.is_null() {
        return Err("invalid null string argument".into());
    }
    env.get_string(input)
        .map(|s| s.to_string_lossy().into_owned())
        .map_err(|e| e.to_string())
}

#[no_mangle]
pub extern "system" fn Java_com_gaopengfei_floating_1todo_WidgetBridge_nativeWidgetSnapshot(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    today: JString,
) -> jstring {
    catch_unwind(AssertUnwindSafe(move || {
        let path_str = match read_jstring(&mut env, &db_path) {
            Ok(s) => s,
            Err(e) => return jni_json_response::<WidgetSnapshot>(env, Err(e)),
        };
        let today_str = match read_jstring(&mut env, &today) {
            Ok(s) => s,
            Err(e) => return jni_json_response::<WidgetSnapshot>(env, Err(e)),
        };
        let res = widget_load_snapshot(Path::new(&path_str), &today_str);
        jni_json_response(env, res)
    }))
    .unwrap_or(std::ptr::null_mut())
}

#[no_mangle]
pub extern "system" fn Java_com_gaopengfei_floating_1todo_WidgetBridge_nativeWidgetToggle(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    task_id: JString,
    kind: JString,
    today: JString,
) -> jstring {
    catch_unwind(AssertUnwindSafe(move || {
        let path_str = match read_jstring(&mut env, &db_path) {
            Ok(s) => s,
            Err(e) => return jni_json_response::<WidgetSnapshot>(env, Err(e)),
        };
        let task_str = match read_jstring(&mut env, &task_id) {
            Ok(s) => s,
            Err(e) => return jni_json_response::<WidgetSnapshot>(env, Err(e)),
        };
        let kind_str = if kind.is_null() {
            String::new()
        } else {
            read_jstring(&mut env, &kind).unwrap_or_default()
        };
        let today_str = match read_jstring(&mut env, &today) {
            Ok(s) => s,
            Err(e) => return jni_json_response::<WidgetSnapshot>(env, Err(e)),
        };
        let kind_hint = (!kind_str.is_empty()).then_some(kind_str.as_str());
        let res = match widget_toggle_task(Path::new(&path_str), &task_str, kind_hint, &today_str) {
            Ok((snapshot, revisions)) => {
                crate::lan::publish_revisions_if_running(revisions);
                Ok(snapshot)
            }
            Err(err) => Err(err),
        };
        jni_json_response(env, res)
    }))
    .unwrap_or(std::ptr::null_mut())
}

#[no_mangle]
pub extern "system" fn Java_com_gaopengfei_floating_1todo_WidgetBridge_nativeWidgetTimeZone(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
) -> jstring {
    catch_unwind(AssertUnwindSafe(move || {
        let tz = match read_jstring(&mut env, &db_path) {
            Ok(path_str) => widget_load_timezone(Path::new(&path_str)),
            Err(_) => DEFAULT_TIME_ZONE.to_string(),
        };
        if env.exception_check().unwrap_or(false) {
            let _ = env.exception_clear();
        }
        env.new_string(tz)
            .map(|s| s.into_raw())
            .unwrap_or(std::ptr::null_mut())
    }))
    .unwrap_or(std::ptr::null_mut())
}
