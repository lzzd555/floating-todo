//! macOS native behind-window frosted glass (`NSVisualEffectView`) surface management.
//!
//! Why `NSVisualEffectView` (at full `alphaValue = 1.0`) is used across all macOS versions,
//! including macOS 26/27 (Tahoe+):
//! 1. Setting `alphaValue < 1.0` on a view containing a `CABackdropLayer` (`NSVisualEffectView`
//!    or `NSGlassEffectView`) triggers Core Animation offscreen group-opacity compositing
//!    (`allowsGroupOpacity = true`), which isolates the backdrop layer from the WindowServer
//!    framebuffer and turns translucency into a flat, opaque-looking gray fill.
//! 2. `NSVisualEffectView` with `BehindWindow` blending registers the WindowServer backdrop
//!    group (`NSCGSWindowBehindWindowCaptureBackdropGroup`) and supports `NSVisualEffectState::Active`,
//!    keeping translucency live even when this `Accessory` floating widget is not the key window.
//!    By contrast, `NSGlassEffectView` uses an `owningContext` backdrop namespace, has no
//!    always-active state, and dims to a heavier opaque appearance when inactive.
//! 3. Translucency intensity from the opacity slider is modulated purely in the transparent
//!    `WKWebView` CSS tint overlay so real behind-window blur stays active across 20%–95%.

use objc2::{
    msg_send,
    rc::Retained,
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

/// Native backdrop views must stay at full opacity (`1.0`) so Core Animation does not flatten
/// their `CABackdropLayer` into an offscreen group-opacity pass.
const BACKDROP_VIEW_ALPHA: f64 = 1.0;

pub async fn apply_surface(
    window: &WebviewWindow,
    vibrancy: bool,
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
            let result = unsafe { apply_on_main_thread(&win, vibrancy, radius, inset) };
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
    vibrancy: bool,
    radius: f64,
    inset: f64,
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

    let Some(frame) = compute_inset_frame(content_view.bounds(), inset) else {
        remove_surface_views(&content_view, glass_cls);
        ns_window.invalidateShadow();
        return Ok("flat".to_string());
    };
    let corner = radius.max(0.0);

    // Reuse an existing NSVisualEffectView in-place and prune any duplicates or legacy NSGlassEffectView.
    let existing =
        find_and_prune_surface_views(&content_view, NSVisualEffectView::class(), glass_cls);
    let effect_view: Retained<NSVisualEffectView> = match existing {
        // SAFETY: `find_and_prune_surface_views` verified `isKindOfClass(NSVisualEffectView::class())`.
        Some(view) => Retained::cast_unchecked::<NSVisualEffectView>(view),
        None => {
            let view = NSVisualEffectView::initWithFrame(mtm.alloc(), frame);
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

    effect_view.setMaterial(NSVisualEffectMaterial::HUDWindow);
    effect_view.setBlendingMode(NSVisualEffectBlendingMode::BehindWindow);
    effect_view.setState(NSVisualEffectState::Active);
    effect_view.setAlphaValue(BACKDROP_VIEW_ALPHA);
    effect_view.setFrame(frame);

    let responds_corner: bool =
        msg_send![&*effect_view, respondsToSelector: sel!(setCornerRadius:)];
    if responds_corner {
        let () = msg_send![&*effect_view, setCornerRadius: corner];
    }
    let layer: *mut AnyObject = msg_send![&*effect_view, layer];
    if !layer.is_null() {
        if !responds_corner {
            let () = msg_send![layer, setCornerRadius: corner];
        }
        let () = msg_send![layer, setMasksToBounds: true];
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backdrop_view_alpha_stays_opaque_for_live_windowserver_blur() {
        assert!((BACKDROP_VIEW_ALPHA - 1.0).abs() < f64::EPSILON);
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
