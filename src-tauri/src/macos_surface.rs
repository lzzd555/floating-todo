//! macOS native glass surface management:
//! - macOS 26+ (Tahoe and newer): native Liquid Glass (`NSGlassEffectView`),
//!   loaded dynamically via the Objective-C runtime with explicit `respondsToSelector:`
//!   checks so builds remain compatible with older macOS SDKs and future runtime updates.
//! - macOS < 26: native frosted glass (`NSVisualEffectView`) fallback.

use objc2::{
    msg_send,
    rc::{Allocated, Retained},
    runtime::{AnyClass, AnyObject},
    sel, ClassType,
};
use objc2_app_kit::{
    NSAutoresizingMaskOptions, NSColor, NSView, NSVisualEffectBlendingMode, NSVisualEffectMaterial,
    NSVisualEffectState, NSVisualEffectView, NSWindow, NSWindowOrderingMode,
};
use objc2_foundation::{MainThreadMarker, NSObjectProtocol, NSPoint, NSRect, NSSize};
use tauri::WebviewWindow;

use crate::desktop::parse_theme;

const GLASS_STYLE_REGULAR: isize = 0;
const GLASS_STYLE_CLEAR: isize = 1;

pub async fn apply_surface(
    window: &WebviewWindow,
    vibrancy: bool,
    theme: &str,
    radius: f64,
    inset: f64,
    opacity: f64,
) -> Result<String, String> {
    let _ = window.set_theme(parse_theme(theme));
    let _ = window.set_shadow(false);

    let win = window.clone();
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<String, String>>();
    window
        .run_on_main_thread(move || {
            let result = unsafe { apply_on_main_thread(&win, vibrancy, radius, inset, opacity) };
            let _ = tx.send(result);
        })
        .map_err(|error| error.to_string())?;

    rx.await
        .map_err(|_| "macos surface update channel closed".to_string())?
}

unsafe fn glass_effect_class() -> Option<&'static AnyClass> {
    AnyClass::get(c"NSGlassEffectView")
}

unsafe fn apply_on_main_thread(
    window: &WebviewWindow,
    vibrancy: bool,
    radius: f64,
    inset: f64,
    opacity: f64,
) -> Result<String, String> {
    let mtm = MainThreadMarker::new()
        .ok_or_else(|| "apply_surface must run on macOS main thread".to_string())?;
    let raw_ns_window = window.ns_window().map_err(|error| error.to_string())?;
    if raw_ns_window.is_null() {
        return Err("ns_window pointer is null".to_string());
    }
    let ns_window: &NSWindow = &*(raw_ns_window as *const NSWindow);
    let Some(content_view) = ns_window.contentView() else {
        return Ok("flat".to_string());
    };

    ns_window.setOpaque(false);
    ns_window.setBackgroundColor(Some(&NSColor::clearColor()));

    let glass_cls = glass_effect_class();

    if !vibrancy {
        remove_surface_views(&content_view, glass_cls);
        ns_window.invalidateShadow();
        return Ok("flat".to_string());
    }

    let bounds = content_view.bounds();
    let pad = inset.max(0.0);
    // Guard against degenerate zero-size startup bounds that would invert autoresizing margins.
    if bounds.size.width <= pad * 2.0 || bounds.size.height <= pad * 2.0 {
        remove_surface_views(&content_view, glass_cls);
        ns_window.invalidateShadow();
        return Ok("flat".to_string());
    }
    let width = bounds.size.width - pad * 2.0;
    let height = bounds.size.height - pad * 2.0;
    let frame = NSRect::new(
        NSPoint::new(bounds.origin.x + pad, bounds.origin.y + pad),
        NSSize::new(width, height),
    );
    let corner = radius.max(0.0);
    let clamped_opacity = opacity.clamp(0.0, 1.0);

    if let Some(cls) = glass_cls {
        // Remove any legacy NSVisualEffectView subviews and reuse an existing NSGlassEffectView if present.
        let existing =
            find_and_prune_surface_views(&content_view, cls, Some(NSVisualEffectView::class()));
        let glass_view: Retained<NSView> = match existing {
            Some(view) => view,
            None => {
                let alloc: Allocated<NSView> = msg_send![cls, alloc];
                let view: Retained<NSView> = msg_send![alloc, initWithFrame: frame];
                view.setAutoresizingMask(
                    NSAutoresizingMaskOptions::ViewWidthSizable
                        | NSAutoresizingMaskOptions::ViewHeightSizable,
                );
                content_view.addSubview_positioned_relativeTo(
                    &view,
                    NSWindowOrderingMode::Below,
                    None,
                );
                view
            }
        };

        glass_view.setFrame(frame);
        let style = if clamped_opacity < 0.55 {
            GLASS_STYLE_CLEAR
        } else {
            GLASS_STYLE_REGULAR
        };
        let responds_corner: bool =
            msg_send![&*glass_view, respondsToSelector: sel!(setCornerRadius:)];
        if responds_corner {
            let () = msg_send![&*glass_view, setCornerRadius: corner];
        }
        let responds_style: bool = msg_send![&*glass_view, respondsToSelector: sel!(setStyle:)];
        if responds_style {
            let () = msg_send![&*glass_view, setStyle: style];
        }
        let responds_tint: bool =
            msg_send![&*glass_view, respondsToSelector: sel!(setTintColor:)];
        if responds_tint {
            let () = msg_send![&*glass_view, setTintColor: std::ptr::null::<NSColor>()];
        }
        glass_view.setAlphaValue((clamped_opacity * 1.05).clamp(0.2, 1.0));
        ns_window.invalidateShadow();
        return Ok("liquid".to_string());
    }

    // macOS < 26 fallback: NSVisualEffectView
    let existing = find_and_prune_surface_views(&content_view, NSVisualEffectView::class(), None);
    let effect_view: Retained<NSVisualEffectView> = match existing {
        // SAFETY: `find_and_prune_surface_views` verified `isKindOfClass(NSVisualEffectView::class())`.
        Some(view) => Retained::cast_unchecked::<NSVisualEffectView>(view),
        None => {
            let view = NSVisualEffectView::initWithFrame(mtm.alloc(), frame);
            view.setMaterial(NSVisualEffectMaterial::HUDWindow);
            view.setBlendingMode(NSVisualEffectBlendingMode::BehindWindow);
            view.setState(NSVisualEffectState::Active);
            view.setAutoresizingMask(
                NSAutoresizingMaskOptions::ViewWidthSizable
                    | NSAutoresizingMaskOptions::ViewHeightSizable,
            );
            view.setWantsLayer(true);
            content_view.addSubview_positioned_relativeTo(
                &view,
                NSWindowOrderingMode::Below,
                None,
            );
            view
        }
    };

    effect_view.setFrame(frame);
    let responds_corner: bool =
        msg_send![&*effect_view, respondsToSelector: sel!(setCornerRadius:)];
    if responds_corner {
        let () = msg_send![&*effect_view, setCornerRadius: corner];
    } else {
        let layer: *mut AnyObject = msg_send![&*effect_view, layer];
        if !layer.is_null() {
            let () = msg_send![layer, setCornerRadius: corner];
            let () = msg_send![layer, setMasksToBounds: true];
        }
    }
    effect_view.setAlphaValue(clamped_opacity.clamp(0.15, 1.0));
    ns_window.invalidateShadow();

    Ok("vibrancy".to_string())
}

unsafe fn remove_surface_views(content_view: &NSView, glass_cls: Option<&AnyClass>) {
    let subviews = content_view.subviews();
    for i in (0..subviews.count()).rev() {
        let subview = subviews.objectAtIndex(i);
        let is_visual_effect = subview.isKindOfClass(NSVisualEffectView::class());
        let is_glass = glass_cls.is_some_and(|cls| subview.isKindOfClass(cls));
        if is_visual_effect || is_glass {
            subview.removeFromSuperview();
        }
    }
}

/// Finds one existing subview of `keep_class` to reuse in-place, removing any
/// duplicates of `keep_class` and any subviews of `remove_other_class`.
unsafe fn find_and_prune_surface_views(
    content_view: &NSView,
    keep_class: &AnyClass,
    remove_other_class: Option<&AnyClass>,
) -> Option<Retained<NSView>> {
    let subviews = content_view.subviews();
    let mut kept: Option<Retained<NSView>> = None;
    for i in (0..subviews.count()).rev() {
        let subview = subviews.objectAtIndex(i);
        if subview.isKindOfClass(keep_class) {
            if kept.is_none() {
                kept = Some(subview);
            } else {
                subview.removeFromSuperview();
            }
        } else if remove_other_class.is_some_and(|cls| subview.isKindOfClass(cls)) {
            subview.removeFromSuperview();
        }
    }
    kept
}
