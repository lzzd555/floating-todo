//! Desktop-only window lifecycle, monitor-bounds clamping, tray menu, and global shortcut setup.

use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, PhysicalPosition, Theme, WebviewWindow, WindowEvent,
};

pub fn parse_theme(theme: &str) -> Option<Theme> {
    match theme {
        "light" => Some(Theme::Light),
        "dark" => Some(Theme::Dark),
        _ => None,
    }
}

/// Clamps `(x, y)` of a window with `(width, height)` inside the given monitor work area.
pub fn clamp_bounds(
    pos: (i32, i32),
    size: (u32, u32),
    area_pos: (i32, i32),
    area_size: (u32, u32),
) -> (i32, i32) {
    let max_x = area_pos
        .0
        .saturating_add(area_size.0.saturating_sub(size.0) as i32);
    let max_y = area_pos
        .1
        .saturating_add(area_size.1.saturating_sub(size.1) as i32);
    (
        pos.0.clamp(area_pos.0, max_x.max(area_pos.0)),
        pos.1.clamp(area_pos.1, max_y.max(area_pos.1)),
    )
}

fn clamp_window_to_monitor(win: &WebviewWindow) {
    let monitor = win
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| win.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else {
        return;
    };
    let (Ok(pos), Ok(size)) = (win.outer_position(), win.outer_size()) else {
        return;
    };
    let work = monitor.work_area();
    let clamped = clamp_bounds(
        (pos.x, pos.y),
        (size.width, size.height),
        (work.position.x, work.position.y),
        (work.size.width, work.size.height),
    );
    if clamped != (pos.x, pos.y) {
        let _ = win.set_position(PhysicalPosition::new(clamped.0, clamped.1));
    }
}

#[cfg(target_os = "macos")]
pub fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.set_focus();
    }
}

pub fn toggle_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        if window.is_visible().unwrap_or(false) {
            let _ = window.hide();
        } else {
            let _ = window.show();
            let _ = window.set_focus();
        }
    }
}

pub fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    // macOS：作为状态栏小组件运行，不占用程序坞。
    #[cfg(target_os = "macos")]
    app.set_activation_policy(tauri::ActivationPolicy::Accessory);

    if let Some(win) = app.get_webview_window("main") {
        clamp_window_to_monitor(&win);
        let _ = win.show();
        let _ = win.set_focus();

        // Hide to tray instead of destroying the main window on Cmd+W / Alt+F4.
        let win_for_close = win.clone();
        win.on_window_event(move |event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = win_for_close.hide();
            }
        });
    }

    // 全局快捷键：CmdOrCtrl+Shift+Space 唤起并聚焦输入框（快速捕获）。
    use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
    let handle = app.handle().clone();
    if let Err(err) = app.global_shortcut().on_shortcut(
        "CommandOrControl+Shift+Space",
        move |_app, _shortcut, event| {
            if event.state == ShortcutState::Pressed {
                if let Some(win) = handle.get_webview_window("main") {
                    let _ = win.show();
                    let _ = win.set_focus();
                    let _ = win.emit("quick-capture", ());
                }
            }
        },
    ) {
        eprintln!("failed to register global shortcut CommandOrControl+Shift+Space: {err}");
    }

    let toggle_item = MenuItem::with_id(app, "toggle", "显示/隐藏小组件", true, None::<&str>)?;
    #[cfg(target_os = "windows")]
    let desktop_item = MenuItem::with_id(app, "desktop", "切换固定在桌面", true, None::<&str>)?;
    let passthrough_item =
        MenuItem::with_id(app, "passthrough", "切换鼠标穿透", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;

    #[cfg(target_os = "windows")]
    let menu = Menu::with_items(
        app,
        &[&toggle_item, &desktop_item, &passthrough_item, &quit_item],
    )?;
    #[cfg(not(target_os = "windows"))]
    let menu = Menu::with_items(app, &[&toggle_item, &passthrough_item, &quit_item])?;

    let icon = app
        .default_window_icon()
        .ok_or("default window icon missing")?
        .clone();

    let _tray = TrayIconBuilder::with_id("main-tray")
        .icon(icon)
        .icon_as_template(cfg!(target_os = "macos"))
        .tooltip("悬浮待办")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "toggle" => toggle_window(app),
            "passthrough" => {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.show();
                    let _ = win.set_focus();
                    let _ = win.emit("toggle-passthrough", ());
                }
            }
            "desktop" => {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.show();
                    let _ = win.set_focus();
                    let _ = win.emit("toggle-desktop-mode", ());
                }
            }
            "quit" => {
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    crate::lan::shutdown(&handle).await;
                    handle.exit(0);
                });
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                toggle_window(tray.app_handle());
            }
        })
        .build(app)?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamps_offscreen_window_into_work_area() {
        // Default x=1100, width=340 overflows a 1280x720 display.
        assert_eq!(
            clamp_bounds((1100, 80), (340, 560), (0, 25), (1280, 695)),
            (940, 80)
        );
        // Negative coordinates clamp back to origin.
        assert_eq!(
            clamp_bounds((-100, -50), (340, 560), (0, 25), (1920, 1055)),
            (0, 25)
        );
        // Window already inside work area stays unchanged.
        assert_eq!(
            clamp_bounds((1100, 80), (340, 560), (0, 25), (1920, 1055)),
            (1100, 80)
        );
    }
}
