//! macOS native Liquid Glass (`NSGlassEffectView`) surface management.
//!
//! - macOS 26/27+ (Tahoe and newer): attaches a native `NSGlassEffectView` loaded dynamically
//!   via the Objective-C runtime with explicit `respondsToSelector:` checks so builds remain
//!   compatible across SDK versions.
//! - Keeps `NSGlassEffectView` at full `alphaValue = 1.0` with `NSGlassEffectViewStyleClear`
//!   (`1`) and `tintColor = nil` so Core Animation never flattens its `CABackdropLayer` into an
//!   offscreen group-opacity pass (`allowsGroupOpacity = true`) and never saturates neutral
//!   tints; controllable translucency across `20%–95%` (default `70%`) is modulated smoothly in
//!   the transparent `WKWebView` CSS tint overlay above the glass view.
//! - Older macOS without `NSGlassEffectView`: returns `"flat"` so the frontend gracefully uses
//!   flat shadow styling with CSS alpha transparency (frosted-glass `NSVisualEffectView` is not
//!   used).

use objc2::{
    msg_send,
    rc::{Allocated, Retained},
    runtime::AnyClass,
    sel,
};
use objc2_app_kit::{NSAutoresizingMaskOptions, NSColor, NSView, NSWindow, NSWindowOrderingMode};
use objc2_foundation::{MainThreadMarker, NSObjectProtocol, NSPoint, NSRect, NSSize};
use tauri::WebviewWindow;

use crate::desktop::parse_theme;

/// `NSGlassEffectViewStyleClear` preserves full behind-window Liquid Glass refraction and gives
/// the widest smooth translucency range when combined with the transparent WebView tint layer.
const GLASS_STYLE_CLEAR: isize = 1;

/// `NSGlassEffectView` must remain at full `alphaValue = 1.0` so Core Animation keeps its
/// `CABackdropLayer` window-server-aware and preserves specular Liquid Glass edge refraction.
const GLASS_VIEW_ALPHA: f64 = 1.0;

pub async fn apply_surface(
    window: &WebviewWindow,
    liquid_glass: bool,
    theme: &str,
    radius: f64,
    inset: f64,
    opacity: f64,
) -> Result<String, String> {
    let _ = opacity;
    let _ = window.set_theme(parse_theme(theme));
    let _ = window.set_shadow(false);

    let win = window.clone();
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<String, String>>();
    window
        .run_on_main_thread(move || {
            let result = unsafe { apply_on_main_thread(&win, liquid_glass, radius, inset) };
            let _ = tx.send(result);
        })
        .map_err(|error| error.to_string())?;

    rx.await
        .map_err(|_| "macos surface update channel closed".to_string())?
}

/// Computes the inset backdrop frame inside `bounds`, returning `None` for degenerate bounds
/// that would invert autoresizing margins during early startup.
fn compute_inset_frame(bounds: NSRect, inset: f64) -> Option<NSRect> {
    let pad = inset.max(0.0);
    if !pad.is_finite()
        || !bounds.size.width.is_finite()
        || !bounds.size.height.is_finite()
        || bounds.size.width <= pad * 2.0
        || bounds.size.height <= pad * 2.0
    {
        return None;
    }
    Some(NSRect::new(
        NSPoint::new(bounds.origin.x + pad, bounds.origin.y + pad),
        NSSize::new(bounds.size.width - pad * 2.0, bounds.size.height - pad * 2.0),
    ))
}

unsafe fn glass_effect_class() -> Option<&'static AnyClass> {
    AnyClass::get(c"NSGlassEffectView")
}

unsafe fn apply_on_main_thread(
    window: &WebviewWindow,
    liquid_glass: bool,
    radius: f64,
    inset: f64,
) -> Result<String, String> {
    let _mtm = MainThreadMarker::new()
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

    if !liquid_glass {
        remove_glass_views(&content_view, glass_cls);
        ns_window.invalidateShadow();
        return Ok("flat".to_string());
    }

    // Older macOS (< 26) without NSGlassEffectView degrades gracefully to flat shadow.
    let Some(cls) = glass_cls else {
        ns_window.invalidateShadow();
        return Ok("flat".to_string());
    };

    let Some(frame) = compute_inset_frame(content_view.bounds(), inset) else {
        remove_glass_views(&content_view, Some(cls));
        ns_window.invalidateShadow();
        return Ok("pending".to_string());
    };
    let corner = radius.max(0.0);

    let glass_view: Retained<NSView> = match find_and_prune_glass_views(&content_view, cls) {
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
    let responds_corner: bool =
        msg_send![&*glass_view, respondsToSelector: sel!(setCornerRadius:)];
    if responds_corner {
        let () = msg_send![&*glass_view, setCornerRadius: corner];
    }
    let responds_style: bool = msg_send![&*glass_view, respondsToSelector: sel!(setStyle:)];
    if responds_style {
        let () = msg_send![&*glass_view, setStyle: GLASS_STYLE_CLEAR];
    }
    let responds_tint: bool = msg_send![&*glass_view, respondsToSelector: sel!(setTintColor:)];
    if responds_tint {
        let () = msg_send![&*glass_view, setTintColor: std::ptr::null::<NSColor>()];
    }
    glass_view.setAlphaValue(GLASS_VIEW_ALPHA);
    ns_window.invalidateShadow();

    Ok("liquid".to_string())
}

unsafe fn remove_glass_views(content_view: &NSView, glass_cls: Option<&AnyClass>) {
    let Some(cls) = glass_cls else {
        return;
    };
    let subviews = content_view.subviews();
    for i in (0..subviews.count()).rev() {
        let subview = subviews.objectAtIndex(i);
        if subview.isKindOfClass(cls) {
            subview.removeFromSuperview();
        }
    }
}

/// Finds one existing `NSGlassEffectView` subview to reuse in-place and removes duplicates.
unsafe fn find_and_prune_glass_views(
    content_view: &NSView,
    glass_cls: &AnyClass,
) -> Option<Retained<NSView>> {
    let subviews = content_view.subviews();
    let mut kept: Option<Retained<NSView>> = None;
    for i in (0..subviews.count()).rev() {
        let subview = subviews.objectAtIndex(i);
        if subview.isKindOfClass(glass_cls) {
            if kept.is_none() {
                kept = Some(subview);
            } else {
                subview.removeFromSuperview();
            }
        }
    }
    kept
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn liquid_glass_uses_clear_style_and_full_alpha() {
        assert_eq!(GLASS_STYLE_CLEAR, 1);
        assert!((GLASS_VIEW_ALPHA - 1.0).abs() < f64::EPSILON);
    }

    #[test]
    fn computes_inset_frame_and_rejects_degenerate_bounds() {
        let bounds = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(340.0, 560.0));
        let frame = compute_inset_frame(bounds, 12.0).expect("valid bounds should produce frame");
        assert_eq!(frame.origin.x, 12.0);
        assert_eq!(frame.origin.y, 12.0);
        assert_eq!(frame.size.width, 316.0);
        assert_eq!(frame.size.height, 536.0);

        let zero = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(0.0, 0.0));
        assert!(compute_inset_frame(zero, 12.0).is_none());

        let too_small = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(24.0, 24.0));
        assert!(compute_inset_frame(too_small, 12.0).is_none());

        // Negative inset clamps to zero padding.
        let unpadded = compute_inset_frame(bounds, -4.0).expect("negative inset clamps to 0");
        assert_eq!(unpadded.origin.x, 0.0);
        assert_eq!(unpadded.size.width, 340.0);
    }
}
