//! iOS native Swift bridge via dynamic symbol lookup (`dlsym`).
//!
//! Matches the `@_cdecl` exports in `src-tauri/gen/apple/Sources/floating-todo/IosBridge.swift`:
//! - `floating_todo_ios_app_group_dir() -> *mut c_char`
//! - `floating_todo_ios_free_string(ptr: *mut c_char)`
//! - `floating_todo_ios_reload_widgets()`
//! - `floating_todo_ios_set_theme(theme: *const c_char, custom_bg: *const c_char)`
//! - `floating_todo_ios_share_file(path: *const c_char) -> bool`

use std::ffi::{c_char, c_void, CStr, CString};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

extern "C" {
    fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
}

const RTLD_DEFAULT: *mut c_void = (-2isize) as *mut c_void;

unsafe fn lookup_symbol(name_nul: &'static [u8]) -> *mut c_void {
    dlsym(RTLD_DEFAULT, name_nul.as_ptr() as *const c_char)
}

/// Resolves and caches the iOS App Group container directory so provisioning-profile
/// inspection runs at most once per process.
pub fn app_group_dir() -> Option<PathBuf> {
    if let Ok(path) = std::env::var("FLOATING_TODO_APP_GROUP_DIR") {
        let p = PathBuf::from(path);
        if !p.as_os_str().is_empty() {
            return Some(p);
        }
    }

    static CACHED: OnceLock<Option<PathBuf>> = OnceLock::new();
    CACHED
        .get_or_init(|| unsafe {
            let get_sym = lookup_symbol(b"floating_todo_ios_app_group_dir\0");
            let free_sym = lookup_symbol(b"floating_todo_ios_free_string\0");
            if get_sym.is_null() {
                return None;
            }
            let get_fn: extern "C" fn() -> *mut c_char = std::mem::transmute(get_sym);
            let ptr = get_fn();
            if ptr.is_null() {
                return None;
            }
            let result = CStr::from_ptr(ptr)
                .to_str()
                .ok()
                .filter(|s| !s.is_empty())
                .map(PathBuf::from);
            if !free_sym.is_null() {
                let free_fn: extern "C" fn(*mut c_char) = std::mem::transmute(free_sym);
                free_fn(ptr);
            }
            result
        })
        .clone()
}

pub fn reload_widgets() {
    unsafe {
        let sym = lookup_symbol(b"floating_todo_ios_reload_widgets\0");
        if !sym.is_null() {
            let reload_fn: extern "C" fn() = std::mem::transmute(sym);
            reload_fn();
        }
    }
}

pub fn set_theme(theme: &str, custom_bg: Option<&str>) {
    let Ok(c_theme) = CString::new(theme) else {
        return;
    };
    let c_bg = custom_bg
        .filter(|s| !s.trim().is_empty())
        .and_then(|s| CString::new(s).ok());
    let bg_ptr = c_bg
        .as_ref()
        .map_or(std::ptr::null(), |value| value.as_ptr());

    unsafe {
        let sym = lookup_symbol(b"floating_todo_ios_set_theme\0");
        if !sym.is_null() {
            let set_fn: extern "C" fn(*const c_char, *const c_char) = std::mem::transmute(sym);
            set_fn(c_theme.as_ptr(), bg_ptr);
        }
    }
}

pub fn share_file(path: &Path) -> bool {
    let Some(path_str) = path.to_str() else {
        return false;
    };
    let Ok(c_path) = CString::new(path_str) else {
        return false;
    };
    unsafe {
        let sym = lookup_symbol(b"floating_todo_ios_share_file\0");
        if sym.is_null() {
            return false;
        }
        let share_fn: extern "C" fn(*const c_char) -> bool = std::mem::transmute(sym);
        share_fn(c_path.as_ptr())
    }
}
