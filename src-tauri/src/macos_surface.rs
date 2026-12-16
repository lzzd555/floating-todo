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
//! - Preserves active Liquid Glass translucency when unfocused/inactive: on macOS 26/27,
//!   `NSGlassEffectView` has no public `state = .active` API (unlike `NSVisualEffectView`) and
//!   queries `-[NSWindow _hasActiveAppearance]` on key-state changes, switching into a subdued
//!   high-blur / zero-refraction fallback when the window loses focus. We install a guarded,
//!   per-window opt-in `_hasActiveAppearance` override on the Tauri window subclass (`TaoWindow`,
//!   never base `NSWindow`), gated by `respondsToSelector:` and Objective-C type-encoding checks,
//!   which returns `YES` while Liquid Glass is active on that window without altering real
//!   `isKeyWindow` / `isMainWindow` / responder focus behavior.
//! - Older macOS without `NSGlassEffectView`: returns `"flat"` so the frontend gracefully uses
//!   flat shadow styling with CSS alpha transparency (frosted-glass `NSVisualEffectView` is not
//!   used).

use std::{
    collections::HashMap,
    ffi::{c_void, CStr},
    sync::{Mutex, OnceLock},
};

use objc2::{
    ffi, msg_send,
    rc::{Allocated, Retained},
    runtime::{AnyClass, AnyObject, Bool, Imp, Sel},
    sel, ClassType,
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

/// Static address used as the Objective-C associated-object key marking windows that must retain
/// active Liquid Glass appearance while unfocused/inactive.
static ACTIVE_GLASS_APPEARANCE_KEY: u8 = 0;

/// Maps each patched window subclass pointer to the superclass pointer to forward to when a
/// window does not have forced active Liquid Glass enabled.
static PATCHED_WINDOW_CLASSES: OnceLock<Mutex<HashMap<usize, usize>>> = OnceLock::new();

fn patched_window_classes() -> &'static Mutex<HashMap<usize, usize>> {
    PATCHED_WINDOW_CLASSES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn active_glass_key() -> *const c_void {
    &raw const ACTIVE_GLASS_APPEARANCE_KEY as *const c_void
}

/// Validates that an Objective-C method type encoding matches a zero-argument `BOOL` getter
/// (`B@:` on arm64, `c@:` on x86_64, ignoring frame/register offset digits).
fn is_zero_arg_bool_encoding(encoding: &[u8]) -> bool {
    let mut stripped = [0u8; 8];
    let mut len = 0usize;
    for &byte in encoding {
        if byte.is_ascii_digit() {
            continue;
        }
        if len >= stripped.len() {
            return false;
        }
        stripped[len] = byte;
        len += 1;
    }
    matches!(&stripped[..len], b"B@:" | b"c@:")
}

unsafe fn has_forced_active_appearance(obj: &AnyObject) -> bool {
    let value = ffi::objc_getAssociatedObject(obj as *const AnyObject, active_glass_key());
    !value.is_null()
}

unsafe fn set_forced_active_appearance(obj: &AnyObject, enabled: bool) {
    let raw = obj as *const AnyObject as *mut AnyObject;
    let value = if enabled { raw } else { std::ptr::null_mut() };
    ffi::objc_setAssociatedObject(raw, active_glass_key(), value, ffi::OBJC_ASSOCIATION_ASSIGN);
}

unsafe fn installed_superclass_for(start_cls: &AnyClass) -> Option<&'static AnyClass> {
    let map = patched_window_classes().lock().ok()?;
    let mut cur = Some(start_cls);
    while let Some(cls) = cur {
        let key = cls as *const AnyClass as usize;
        if let Some(&super_ptr) = map.get(&key) {
            return Some(&*(super_ptr as *const AnyClass));
        }
        cur = cls.superclass();
    }
    None
}

unsafe extern "C-unwind" fn active_appearance_override(this: &AnyObject, _cmd: Sel) -> Bool {
    if has_forced_active_appearance(this) {
        return Bool::YES;
    }
    if let Some(super_cls) = installed_superclass_for(this.class()) {
        return msg_send![super(this, super_cls), _hasActiveAppearance];
    }
    Bool::NO
}

/// Installs our per-window opt-in `_hasActiveAppearance` override on a subclass of `base_class`
/// (e.g. `TaoWindow`, never `NSWindow` itself), guarded by `respondsToSelector:` and type-encoding
/// verification. Returns `true` if the override is active on `cls`.
unsafe fn ensure_active_appearance_override(obj: &AnyObject, base_class: &AnyClass) -> bool {
    let sel = sel!(_hasActiveAppearance);
    let responds: bool = msg_send![obj, respondsToSelector: sel];
    if !responds {
        return false;
    }

    let cls: &AnyClass = obj.class();
    if std::ptr::eq(cls, base_class) {
        // Never mutate the base AppKit class (`NSWindow`).
        return false;
    }

    let cls_ptr = cls as *const AnyClass as usize;
    let Ok(mut map) = patched_window_classes().lock() else {
        return false;
    };
    if map.contains_key(&cls_ptr) {
        return true;
    }

    let Some(super_cls) = cls.superclass() else {
        return false;
    };
    let super_method = ffi::class_getInstanceMethod(super_cls, sel);
    if super_method.is_null() {
        return false;
    }
    let encoding_ptr = ffi::method_getTypeEncoding(super_method);
    if encoding_ptr.is_null() {
        return false;
    }
    let encoding = CStr::from_ptr(encoding_ptr).to_bytes();
    if !is_zero_arg_bool_encoding(encoding) {
        return false;
    }

    let imp: Imp = std::mem::transmute::<
        unsafe extern "C-unwind" fn(&AnyObject, Sel) -> Bool,
        Imp,
    >(active_appearance_override);

    let added = ffi::class_addMethod(cls as *const AnyClass as *mut AnyClass, sel, imp, encoding_ptr);
    if added.as_bool() {
        map.insert(cls_ptr, super_cls as *const AnyClass as usize);
        return true;
    }

    false
}

unsafe fn notify_glass_key_state(glass_view: &NSView) {
    let responds: bool = msg_send![glass_view, respondsToSelector: sel!(_windowChangedKeyState)];
    if responds {
        let () = msg_send![glass_view, _windowChangedKeyState];
    }
}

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
    let ns_window_obj: &AnyObject = &*(raw_ns_window as *const AnyObject);
    let Some(content_view) = ns_window.contentView() else {
        set_forced_active_appearance(ns_window_obj, false);
        return Ok("flat".to_string());
    };

    ns_window.setOpaque(false);
    ns_window.setBackgroundColor(Some(&NSColor::clearColor()));

    let glass_cls = glass_effect_class();

    if !liquid_glass {
        set_forced_active_appearance(ns_window_obj, false);
        remove_glass_views(&content_view, glass_cls);
        ns_window.invalidateShadow();
        return Ok("flat".to_string());
    }

    // Older macOS (< 26) without NSGlassEffectView degrades gracefully to flat shadow.
    let Some(cls) = glass_cls else {
        set_forced_active_appearance(ns_window_obj, false);
        ns_window.invalidateShadow();
        return Ok("flat".to_string());
    };

    let Some(frame) = compute_inset_frame(content_view.bounds(), inset) else {
        set_forced_active_appearance(ns_window_obj, false);
        remove_glass_views(&content_view, Some(cls));
        ns_window.invalidateShadow();
        return Ok("pending".to_string());
    };
    let corner = radius.max(0.0);

    // Enable per-window active appearance BEFORE attaching NSGlassEffectView so `viewDidMoveToWindow`
    // renders full active Liquid Glass on the very first frame even when launched unfocused.
    let override_ready = ensure_active_appearance_override(ns_window_obj, NSWindow::class());
    set_forced_active_appearance(ns_window_obj, override_ready);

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
    if override_ready {
        notify_glass_key_state(&glass_view);
    }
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
    use objc2::runtime::{ClassBuilder, NSObject};

    #[test]
    fn liquid_glass_uses_clear_style_and_full_alpha() {
        assert_eq!(GLASS_STYLE_CLEAR, 1);
        assert!((GLASS_VIEW_ALPHA - 1.0).abs() < f64::EPSILON);
    }

    #[test]
    fn validates_zero_arg_bool_method_encodings() {
        assert!(is_zero_arg_bool_encoding(b"B16@0:8"));
        assert!(is_zero_arg_bool_encoding(b"c16@0:8"));
        assert!(is_zero_arg_bool_encoding(b"B@:"));
        assert!(is_zero_arg_bool_encoding(b"c@:"));
        assert!(!is_zero_arg_bool_encoding(b"B24@0:8Q16"));
        assert!(!is_zero_arg_bool_encoding(b"v16@0:8"));
        assert!(!is_zero_arg_bool_encoding(b"@16@0:8"));
        assert!(!is_zero_arg_bool_encoding(b""));
    }

    #[test]
    fn active_appearance_override_opt_in_and_super_delegation() {
        unsafe extern "C-unwind" fn base_inactive(_this: *const AnyObject, _cmd: Sel) -> Bool {
            Bool::NO
        }

        unsafe {
            let base_cls = AnyClass::get(c"FTTestBaseActiveWindow").unwrap_or_else(|| {
                let mut decl = ClassBuilder::new(c"FTTestBaseActiveWindow", NSObject::class())
                    .expect("register base test class");
                decl.add_method(
                    sel!(_hasActiveAppearance),
                    base_inactive as unsafe extern "C-unwind" fn(*const AnyObject, Sel) -> Bool,
                );
                decl.register()
            });
            let sub_cls = AnyClass::get(c"FTTestSubActiveWindow").unwrap_or_else(|| {
                ClassBuilder::new(c"FTTestSubActiveWindow", base_cls)
                    .expect("register sub test class")
                    .register()
            });
            let grand_cls = AnyClass::get(c"FTTestGrandActiveWindow").unwrap_or_else(|| {
                ClassBuilder::new(c"FTTestGrandActiveWindow", sub_cls)
                    .expect("register grandchild test class")
                    .register()
            });

            let base_obj: Retained<AnyObject> = msg_send![base_cls, new];
            let sub_a: Retained<AnyObject> = msg_send![sub_cls, new];
            let sub_b: Retained<AnyObject> = msg_send![sub_cls, new];
            let grand: Retained<AnyObject> = msg_send![grand_cls, new];

            // Must refuse to mutate the base class directly.
            assert!(!ensure_active_appearance_override(&base_obj, base_cls));

            // Installs cleanly on the subclass and is idempotent.
            assert!(ensure_active_appearance_override(&sub_a, base_cls));
            assert!(ensure_active_appearance_override(&sub_b, base_cls));

            // Without opt-in, both instances delegate cleanly to super (`NO`).
            let a_default: Bool = msg_send![&*sub_a, _hasActiveAppearance];
            let b_default: Bool = msg_send![&*sub_b, _hasActiveAppearance];
            let g_default: Bool = msg_send![&*grand, _hasActiveAppearance];
            assert!(!a_default.as_bool());
            assert!(!b_default.as_bool());
            assert!(!g_default.as_bool());

            // Opt-in affects only `sub_a`, not sibling `sub_b`.
            set_forced_active_appearance(&sub_a, true);
            let a_forced: Bool = msg_send![&*sub_a, _hasActiveAppearance];
            let b_still_inactive: Bool = msg_send![&*sub_b, _hasActiveAppearance];
            assert!(a_forced.as_bool());
            assert!(!b_still_inactive.as_bool());

            // Grandchild (simulating KVO/dynamic subclassing) works both opted-in and delegated.
            set_forced_active_appearance(&grand, true);
            let g_forced: Bool = msg_send![&*grand, _hasActiveAppearance];
            assert!(g_forced.as_bool());
            set_forced_active_appearance(&grand, false);
            let g_restored: Bool = msg_send![&*grand, _hasActiveAppearance];
            assert!(!g_restored.as_bool());

            // Clearing opt-in on `sub_a` restores super delegation.
            set_forced_active_appearance(&sub_a, false);
            let a_restored: Bool = msg_send![&*sub_a, _hasActiveAppearance];
            assert!(!a_restored.as_bool());
        }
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
