//! Windows desktop-layer integration.
//!
//! Explorer exposes the wallpaper/desktop surface through Progman and WorkerW
//! windows. Parenting the widget there makes it survive "Show desktop" without
//! turning it into a global topmost overlay.
//!
//! All Win32 window mutations are dispatched onto the Tauri/Win32 UI thread via
//! `WebviewWindow::run_on_main_thread` to prevent cross-thread `SetParent` deadlocks.

use std::sync::{Mutex, OnceLock};
use tauri::WebviewWindow;

use windows::core::{w, BOOL};
use windows::Win32::Foundation::{HWND, LPARAM, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::ScreenToClient;
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, FindWindowExW, FindWindowW, GetParent, GetWindowLongPtrW, GetWindowRect,
    SendMessageTimeoutW, SetParent, SetWindowLongPtrW, SetWindowPos, GWL_STYLE, SMTO_NORMAL,
    SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOZORDER, WS_CHILD, WS_POPUP,
};

const DESKTOP_HOST_MESSAGE: u32 = 0x052c;

// Keep the original borderless-window style so disabling desktop mode restores it exactly.
static ORIGINAL_STYLE: OnceLock<Mutex<Option<isize>>> = OnceLock::new();

fn original_style() -> &'static Mutex<Option<isize>> {
    ORIGINAL_STYLE.get_or_init(|| Mutex::new(None))
}

unsafe extern "system" fn find_desktop_worker(hwnd: HWND, param: LPARAM) -> BOOL {
    let worker = &mut *(param.0 as *mut HWND);

    if FindWindowExW(Some(hwnd), None, w!("SHELLDLL_DefView"), None).is_ok() {
        if let Ok(candidate) = FindWindowExW(None, Some(hwnd), w!("WorkerW"), None) {
            *worker = candidate;
        }
        return BOOL(0);
    }

    BOOL(1)
}

fn desktop_host() -> Option<HWND> {
    let progman = unsafe { FindWindowW(w!("Progman"), None).ok()? };

    // Ask Explorer to create the WorkerW desktop layer on both Win11 24H2+ (0xD, 0x1)
    // and Windows 10 / earlier Windows 11 builds (0, 0).
    unsafe {
        let _ = SendMessageTimeoutW(
            progman,
            DESKTOP_HOST_MESSAGE,
            WPARAM(0xD),
            LPARAM(0x1),
            SMTO_NORMAL,
            1000,
            None,
        );
        let _ = SendMessageTimeoutW(
            progman,
            DESKTOP_HOST_MESSAGE,
            WPARAM(0),
            LPARAM(0),
            SMTO_NORMAL,
            1000,
            None,
        );
    }

    // Windows 10 & Windows 11 <= 23H2: WorkerW sibling after SHELLDLL_DefView's parent.
    let mut worker = HWND::default();
    unsafe {
        let _ = EnumWindows(
            Some(find_desktop_worker),
            LPARAM(&mut worker as *mut HWND as isize),
        );
    }
    if !worker.is_invalid() {
        return Some(worker);
    }

    // Windows 11 24H2+: raised WorkerW child directly beneath Progman.
    if let Ok(child_worker) =
        unsafe { FindWindowExW(Some(progman), None, w!("WorkerW"), None) }
    {
        if !child_worker.is_invalid() {
            return Some(child_worker);
        }
    }

    Some(progman)
}

fn desktop_child_style(style: isize) -> isize {
    ((style as u32 & !WS_POPUP.0) | WS_CHILD.0) as isize
}

fn window_rect(hwnd: HWND) -> Result<RECT, String> {
    let mut rect = RECT::default();
    unsafe { GetWindowRect(hwnd, &mut rect) }.map_err(|error| error.to_string())?;
    Ok(rect)
}

fn position_and_refresh(hwnd: HWND, position: POINT) -> Result<(), String> {
    unsafe {
        SetWindowPos(
            hwnd,
            None,
            position.x,
            position.y,
            0,
            0,
            SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
        )
    }
    .map_err(|error| error.to_string())
}

/// Dispatch desktop mode update onto the Win32 UI thread owning `window`.
pub async fn set_desktop_mode_window(window: &WebviewWindow, enabled: bool) -> Result<(), String> {
    let win = window.clone();
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
    window
        .run_on_main_thread(move || {
            let res = win
                .hwnd()
                .map_err(|e| e.to_string())
                .and_then(|hwnd| set_desktop_mode(HWND(hwnd.0), enabled));
            let _ = tx.send(res);
        })
        .map_err(|error| error.to_string())?;
    rx.await
        .map_err(|_| "windows desktop mode channel closed".to_string())?
}

/// Dispatch physical screen positioning onto the Win32 UI thread owning `window`.
pub async fn set_screen_position_window(
    window: &WebviewWindow,
    x: i32,
    y: i32,
) -> Result<(), String> {
    let win = window.clone();
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
    window
        .run_on_main_thread(move || {
            let res = win
                .hwnd()
                .map_err(|e| e.to_string())
                .and_then(|hwnd| set_screen_position(HWND(hwnd.0), x, y));
            let _ = tx.send(res);
        })
        .map_err(|error| error.to_string())?;
    rx.await
        .map_err(|_| "windows position channel closed".to_string())?
}

/// Accept physical screen coordinates for both top-level and desktop child windows.
pub fn set_screen_position(hwnd: HWND, x: i32, y: i32) -> Result<(), String> {
    let mut position = POINT { x, y };
    if unsafe { GetWindowLongPtrW(hwnd, GWL_STYLE) } & WS_CHILD.0 as isize != 0 {
        let parent = unsafe { GetParent(hwnd) }.map_err(|error| error.to_string())?;
        if !unsafe { ScreenToClient(parent, &mut position) }.as_bool() {
            return Err(windows::core::Error::from_thread().to_string());
        }
    }
    position_and_refresh(hwnd, position)
}

fn restore_top_level(hwnd: HWND, style: isize, position: POINT) -> Result<(), String> {
    unsafe {
        let _ = SetParent(hwnd, None);
        SetWindowLongPtrW(hwnd, GWL_STYLE, style);
    }
    position_and_refresh(hwnd, position)
}

pub fn set_desktop_mode(hwnd: HWND, enabled: bool) -> Result<(), String> {
    let mut saved_style = original_style()
        .lock()
        .unwrap_or_else(|e| e.into_inner());

    if enabled {
        let host = desktop_host().ok_or_else(|| "Windows desktop host not found".to_string())?;

        // Idempotent when already attached to the active desktop host.
        if saved_style.is_some() && matches!(unsafe { GetParent(hwnd) }, Ok(parent) if parent == host)
        {
            return Ok(());
        }

        let screen_rect = window_rect(hwnd)?;
        let screen_position = POINT {
            x: screen_rect.left,
            y: screen_rect.top,
        };
        let mut desktop_position = screen_position;
        if !unsafe { ScreenToClient(host, &mut desktop_position) }.as_bool() {
            return Err(windows::core::Error::from_thread().to_string());
        }

        let current_style = unsafe { GetWindowLongPtrW(hwnd, GWL_STYLE) };
        let orig = saved_style.unwrap_or(current_style);
        *saved_style = Some(orig);
        let child_style = desktop_child_style(current_style);
        unsafe {
            SetWindowLongPtrW(hwnd, GWL_STYLE, child_style);
            // For a top-level window SetParent returns a null previous parent.
            // The Windows API call still succeeds, so its wrapper error is ignored.
            let _ = SetParent(hwnd, Some(host));
        }

        let actual_parent = match unsafe { GetParent(hwnd) } {
            Ok(parent) => parent,
            Err(error) => {
                let _ = restore_top_level(hwnd, orig, screen_position);
                *saved_style = None;
                return Err(error.to_string());
            }
        };
        if actual_parent != host {
            let _ = restore_top_level(hwnd, orig, screen_position);
            *saved_style = None;
            return Err("failed to attach window to the Windows desktop host".to_string());
        }

        if let Err(error) = position_and_refresh(hwnd, desktop_position) {
            let _ = restore_top_level(hwnd, orig, screen_position);
            *saved_style = None;
            return Err(error);
        }

        Ok(())
    } else if let Some(style) = *saved_style {
        let screen_rect = window_rect(hwnd)?;
        unsafe {
            let _ = SetParent(hwnd, None);
        }
        if unsafe { GetParent(hwnd) }.is_ok() {
            return Err("failed to detach window from the Windows desktop host".to_string());
        }
        unsafe { SetWindowLongPtrW(hwnd, GWL_STYLE, style) };
        // Clear saved style as soon as detachment and style restoration succeed so a
        // subsequent SetWindowPos error never leaves stale desktop-mode state behind.
        *saved_style = None;
        position_and_refresh(
            hwnd,
            POINT {
                x: screen_rect.left,
                y: screen_rect.top,
            },
        )?;
        Ok(())
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DestroyWindow, WINDOW_EX_STYLE,
    };

    struct TestWindow(HWND);

    impl Drop for TestWindow {
        fn drop(&mut self) {
            let _ = unsafe { DestroyWindow(self.0) };
        }
    }

    #[test]
    fn screen_position_handles_an_offset_parent_and_top_level_windows() {
        let parent = TestWindow(unsafe {
            CreateWindowExW(
                WINDOW_EX_STYLE::default(),
                w!("STATIC"),
                w!("position test"),
                WS_POPUP,
                100,
                80,
                300,
                200,
                None,
                None,
                None,
                None,
            )
            .unwrap()
        });
        let child = TestWindow(unsafe {
            CreateWindowExW(
                WINDOW_EX_STYLE::default(),
                w!("STATIC"),
                w!("child test"),
                WS_CHILD,
                10,
                20,
                40,
                40,
                Some(parent.0),
                None,
                None,
                None,
            )
            .unwrap()
        });
        let origin = window_rect(parent.0).unwrap();
        let target = (origin.left + 45, origin.top + 55);
        set_screen_position(child.0, target.0, target.1).unwrap();
        let actual = window_rect(child.0).unwrap();
        assert_eq!((actual.left, actual.top), target);

        set_screen_position(parent.0, 140, 120).unwrap();
        let actual = window_rect(parent.0).unwrap();
        assert_eq!((actual.left, actual.top), (140, 120));
    }

    #[test]
    fn desktop_style_replaces_popup_with_child() {
        let original = WS_POPUP.0 as isize | 0x0080_0000;
        let result = desktop_child_style(original);

        assert_eq!(result & WS_POPUP.0 as isize, 0);
        assert_ne!(result & WS_CHILD.0 as isize, 0);
        assert_ne!(result & 0x0080_0000, 0);
    }
}
