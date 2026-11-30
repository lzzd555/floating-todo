//! Unified cross-platform deep link queue for macOS, iOS, and Android.
//!
//! Uses process-wide state so cold-start URLs arriving via JNI (`MainActivity.onCreate`)
//! or macOS/iOS `RunEvent::Opened` before frontend hydration are buffered reliably and
//! drained exactly once when the frontend invokes `take_pending_deep_links`.

use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Emitter};

#[derive(Default)]
struct PendingDeepLinksState {
    ready: bool,
    urls: Vec<String>,
}

static STATE: OnceLock<Mutex<PendingDeepLinksState>> = OnceLock::new();
static APP_HANDLE: OnceLock<Mutex<Option<AppHandle>>> = OnceLock::new();

fn state() -> &'static Mutex<PendingDeepLinksState> {
    STATE.get_or_init(|| Mutex::new(PendingDeepLinksState::default()))
}

fn app_handle_slot() -> &'static Mutex<Option<AppHandle>> {
    APP_HANDLE.get_or_init(|| Mutex::new(None))
}

/// Registers the active `AppHandle` so post-hydration deep links can be emitted immediately.
pub fn bind_app_handle(app: &AppHandle) {
    let mut slot = app_handle_slot()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    *slot = Some(app.clone());
}

/// Queues deep-link URLs during cold start, or emits `"deep-link"` directly once the frontend is ready.
pub fn enqueue_deep_links<I>(urls: I)
where
    I: IntoIterator<Item = String>,
{
    let raw_urls: Vec<String> = urls
        .into_iter()
        .map(|u| u.trim().to_owned())
        .filter(|u| !u.is_empty())
        .collect();
    if raw_urls.is_empty() {
        return;
    }

    let ready = {
        let mut guard = state().lock().unwrap_or_else(|e| e.into_inner());
        if guard.ready {
            true
        } else {
            guard.urls.extend(raw_urls.iter().cloned());
            false
        }
    };

    if ready {
        let handle = app_handle_slot()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if let Some(app) = handle {
            let _ = app.emit("deep-link", raw_urls);
        }
    }
}

#[cfg(target_os = "android")]
pub fn enqueue_deep_link(url: String) {
    enqueue_deep_links(std::iter::once(url));
}

/// 前端初始化完成后拉取冷启动期间收到的 Deep Link，并标记前端已就绪。
#[tauri::command]
pub fn take_pending_deep_links() -> Vec<String> {
    let mut guard = state().lock().unwrap_or_else(|e| e.into_inner());
    guard.ready = true;
    std::mem::take(&mut guard.urls)
}
