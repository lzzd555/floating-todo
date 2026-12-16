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
    ffi::{c_void, CStr},
    sync::{Mutex, OnceLock},
};

use objc2::{
    encode::{Encode, Encoding},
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

/// Serializes one-time installation of `_hasActiveAppearance` on window subclasses.
static OVERRIDE_INSTALL_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn override_install_lock() -> &'static Mutex<()> {
    OVERRIDE_INSTALL_LOCK.get_or_init(|| Mutex::new(()))
}

fn active_glass_key() -> *const c_void {
    &raw const ACTIVE_GLASS_APPEARANCE_KEY as *const c_void
}

/// Returns the Objective-C type-encoding byte for `objc2::runtime::Bool` on the compiled target
/// (`b'B'` on arm64, `b'c'` on x86_64).
fn native_bool_encoding_byte() -> u8 {
    match Bool::ENCODING {
        Encoding::Bool => b'B',
        Encoding::Char => b'c',
        _ => unreachable!("unexpected Objective-C Bool encoding on macOS"),
    }
}

/// Validates that an Objective-C method type encoding matches a zero-argument `BOOL` getter
/// for the compiled macOS architecture (`B@:` on arm64, `c@:` on x86_64, ignoring offset digits).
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
    len == 3 && stripped[0] == native_bool_encoding_byte() && &stripped[1..3] == b"@:"
}

fn is_kvo_notifying_class(cls: &AnyClass) -> bool {
    cls.name().to_bytes().starts_with(b"NSKVONotifying_")
}

fn active_appearance_imp() -> Imp {
    unsafe {
        std::mem::transmute::<unsafe extern "C-unwind" fn(&AnyObject, Sel) -> Bool, Imp>(
            active_appearance_override,
        )
    }
}

fn imp_matches(candidate: Option<Imp>, expected: Imp) -> bool {
    candidate.is_some_and(|imp| std::ptr::fn_addr_eq(imp, expected))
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

/// Walks upward from `start_cls` in two phases:
/// 1. Locate the hook owner (a class at or above `start_cls` whose effective implementation of
///    `sel` is `our_imp`), skipping any subclass *below* the hook owner (such as a custom
///    subclass that overrides `_hasActiveAppearance` and calls `super`, or an `NSKVONotifying_*`
///    subclass over it).
/// 2. From that hook owner, step to `superclass()` and continue past any ancestor that also
///    resolves to `our_imp`, returning the first superclass strictly ABOVE all hook owners
///    (e.g., `NSWindow`).
unsafe fn resolve_non_hook_superclass(
    start_cls: &AnyClass,
    sel: Sel,
    our_imp: Imp,
) -> Option<&'static AnyClass> {
    let mut cur: Option<&AnyClass> = Some(start_cls);
    while let Some(cls) = cur {
        let method = ffi::class_getInstanceMethod(cls, sel);
        if method.is_null() {
            return None;
        }
        if imp_matches(ffi::method_getImplementation(method), our_imp) {
            let mut above = cls.superclass();
            while let Some(sup) = above {
                let sup_method = ffi::class_getInstanceMethod(sup, sel);
                if sup_method.is_null() {
                    return None;
                }
                if !imp_matches(ffi::method_getImplementation(sup_method), our_imp) {
                    return Some(&*(sup as *const AnyClass));
                }
                above = sup.superclass();
            }
            return None;
        }
        cur = cls.superclass();
    }
    None
}

/// Resolves the stable non-KVO class to patch for `obj` by stepping past any dynamic
/// `NSKVONotifying_*` subclass. Returns `None` if the resolved class is `base_class` itself
/// or is not a strict subclass of `base_class`.
unsafe fn resolve_patch_target_class(
    obj: &AnyObject,
    base_class: &AnyClass,
) -> Option<&'static AnyClass> {
    let mut cur: Option<&AnyClass> = Some(obj.class());
    while let Some(cls) = cur {
        if !is_kvo_notifying_class(cls) {
            // Confirm `cls` is a strict subclass of `base_class` (never mutate base `NSWindow`).
            if std::ptr::eq(cls, base_class) {
                return None;
            }
            let mut anc = cls.superclass();
            while let Some(a) = anc {
                if std::ptr::eq(a, base_class) {
                    return Some(&*(cls as *const AnyClass));
                }
                anc = a.superclass();
            }
            return None;
        }
        cur = cls.superclass();
    }
    None
}

unsafe extern "C-unwind" fn active_appearance_override(this: &AnyObject, cmd: Sel) -> Bool {
    if has_forced_active_appearance(this) {
        return Bool::YES;
    }
    if let Some(super_cls) = resolve_non_hook_superclass(this.class(), cmd, active_appearance_imp())
    {
        return msg_send![super(this, super_cls), _hasActiveAppearance];
    }
    Bool::NO
}

/// Installs our per-window opt-in `_hasActiveAppearance` override on a stable subclass of
/// `base_class` (e.g. `TaoWindow`, never base `NSWindow` and never dynamic `NSKVONotifying_*`),
/// guarded by `respondsToSelector:` and native-architecture `BOOL` type-encoding verification.
/// Returns `true` if our hook is active for `obj` (either already inherited or freshly installed).
unsafe fn ensure_active_appearance_override(obj: &AnyObject, base_class: &AnyClass) -> bool {
    let sel = sel!(_hasActiveAppearance);
    let responds: bool = msg_send![obj, respondsToSelector: sel];
    if !responds {
        return false;
    }

    let our_imp = active_appearance_imp();

    // Fast path: if `obj`'s runtime class already resolves `sel` to our hook (including via an
    // already-patched ancestor such as `TaoWindow` beneath `NSKVONotifying_TaoWindow`), never
    // install a second copy on a subclass or KVO class.
    let runtime_method = ffi::class_getInstanceMethod(obj.class(), sel);
    if !runtime_method.is_null() && imp_matches(ffi::method_getImplementation(runtime_method), our_imp)
    {
        return true;
    }

    let Some(target_cls) = resolve_patch_target_class(obj, base_class) else {
        return false;
    };

    let Ok(_guard) = override_install_lock().lock() else {
        return false;
    };

    // Re-check under the lock in case another call installed our hook on `target_cls` or an ancestor.
    let target_method = ffi::class_getInstanceMethod(target_cls, sel);
    if !target_method.is_null() && imp_matches(ffi::method_getImplementation(target_method), our_imp)
    {
        return true;
    }

    let Some(super_cls) = target_cls.superclass() else {
        return false;
    };
    let super_method = ffi::class_getInstanceMethod(super_cls, sel);
    if super_method.is_null() {
        return false;
    }
    if imp_matches(ffi::method_getImplementation(super_method), our_imp) {
        // An ancestor already owns our hook; if `target_cls` did not inherit it, `target_cls`
        // defines its own class-local implementation, which we must preserve.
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

    let added =
        ffi::class_addMethod(target_cls as *const AnyClass as *mut AnyClass, sel, our_imp, encoding_ptr);
    if !added.as_bool() {
        // `target_cls` already had a class-local implementation; never overwrite it.
        return false;
    }

    // Confirm `obj`'s runtime class actually dispatches to our hook (e.g. not shadowed by a
    // subclass-local override).
    let final_method = ffi::class_getInstanceMethod(obj.class(), sel);
    !final_method.is_null() && imp_matches(ffi::method_getImplementation(final_method), our_imp)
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
    use std::sync::atomic::{AtomicUsize, Ordering};
    use objc2::runtime::{ClassBuilder, NSObject};

    #[test]
    fn liquid_glass_uses_clear_style_and_full_alpha() {
        assert_eq!(GLASS_STYLE_CLEAR, 1);
        assert!((GLASS_VIEW_ALPHA - 1.0).abs() < f64::EPSILON);
    }

    #[test]
    fn validates_native_zero_arg_bool_method_encodings() {
        #[cfg(target_arch = "aarch64")]
        {
            assert!(is_zero_arg_bool_encoding(b"B16@0:8"));
            assert!(is_zero_arg_bool_encoding(b"B@:"));
            assert!(!is_zero_arg_bool_encoding(b"c16@0:8"));
            assert!(!is_zero_arg_bool_encoding(b"c@:"));
        }
        #[cfg(target_arch = "x86_64")]
        {
            assert!(is_zero_arg_bool_encoding(b"c16@0:8"));
            assert!(is_zero_arg_bool_encoding(b"c@:"));
            assert!(!is_zero_arg_bool_encoding(b"B16@0:8"));
            assert!(!is_zero_arg_bool_encoding(b"B@:"));
        }
        assert!(!is_zero_arg_bool_encoding(b"B24@0:8Q16"));
        assert!(!is_zero_arg_bool_encoding(b"c24@0:8Q16"));
        assert!(!is_zero_arg_bool_encoding(b"v16@0:8"));
        assert!(!is_zero_arg_bool_encoding(b"@16@0:8"));
        assert!(!is_zero_arg_bool_encoding(b""));
    }

    #[test]
    fn active_appearance_override_opt_in_super_delegation_and_custom_preservation() {
        static SUPER_CALLS: AtomicUsize = AtomicUsize::new(0);

        unsafe extern "C-unwind" fn base_inactive(_this: *const AnyObject, _cmd: Sel) -> Bool {
            SUPER_CALLS.fetch_add(1, Ordering::SeqCst);
            Bool::NO
        }

        unsafe extern "C-unwind" fn custom_override(_this: *const AnyObject, _cmd: Sel) -> Bool {
            Bool::YES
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
            let custom_cls = AnyClass::get(c"FTTestCustomActiveWindow").unwrap_or_else(|| {
                let mut decl = ClassBuilder::new(c"FTTestCustomActiveWindow", base_cls)
                    .expect("register custom test class");
                decl.add_method(
                    sel!(_hasActiveAppearance),
                    custom_override as unsafe extern "C-unwind" fn(*const AnyObject, Sel) -> Bool,
                );
                decl.register()
            });

            let base_obj: Retained<AnyObject> = msg_send![base_cls, new];
            let sub_a: Retained<AnyObject> = msg_send![sub_cls, new];
            let sub_b: Retained<AnyObject> = msg_send![sub_cls, new];
            let custom_obj: Retained<AnyObject> = msg_send![custom_cls, new];

            // Must refuse to mutate the base class directly.
            assert!(!ensure_active_appearance_override(&base_obj, base_cls));

            // Must preserve a pre-existing class-local implementation.
            assert!(!ensure_active_appearance_override(&custom_obj, base_cls));
            let custom_val: Bool = msg_send![&*custom_obj, _hasActiveAppearance];
            assert!(custom_val.as_bool());

            // Installs cleanly on the subclass and is idempotent.
            assert!(ensure_active_appearance_override(&sub_a, base_cls));
            assert!(ensure_active_appearance_override(&sub_b, base_cls));

            // Without opt-in, both instances delegate cleanly to super in 1 hop.
            let before = SUPER_CALLS.load(Ordering::SeqCst);
            let a_default: Bool = msg_send![&*sub_a, _hasActiveAppearance];
            let b_default: Bool = msg_send![&*sub_b, _hasActiveAppearance];
            assert!(!a_default.as_bool());
            assert!(!b_default.as_bool());
            assert_eq!(SUPER_CALLS.load(Ordering::SeqCst) - before, 2);

            // Opt-in affects only `sub_a`, not sibling `sub_b`.
            set_forced_active_appearance(&sub_a, true);
            let before = SUPER_CALLS.load(Ordering::SeqCst);
            let a_forced: Bool = msg_send![&*sub_a, _hasActiveAppearance];
            let b_still_inactive: Bool = msg_send![&*sub_b, _hasActiveAppearance];
            assert!(a_forced.as_bool());
            assert!(!b_still_inactive.as_bool());
            assert_eq!(SUPER_CALLS.load(Ordering::SeqCst) - before, 1);

            // Clearing opt-in on `sub_a` restores super delegation in 1 hop.
            set_forced_active_appearance(&sub_a, false);
            let before = SUPER_CALLS.load(Ordering::SeqCst);
            let a_restored: Bool = msg_send![&*sub_a, _hasActiveAppearance];
            assert!(!a_restored.as_bool());
            assert_eq!(SUPER_CALLS.load(Ordering::SeqCst) - before, 1);
        }
    }

    #[test]
    fn parent_patched_before_kvo_and_grandchild_never_recurses_on_opt_out() {
        static SUPER_CALLS: AtomicUsize = AtomicUsize::new(0);

        // Return YES from base to verify super delegation returns the real superclass value.
        unsafe extern "C-unwind" fn base_active(_this: *const AnyObject, _cmd: Sel) -> Bool {
            SUPER_CALLS.fetch_add(1, Ordering::SeqCst);
            Bool::YES
        }

        unsafe {
            let base_cls = AnyClass::get(c"FTTestOrder1Base").unwrap_or_else(|| {
                let mut decl = ClassBuilder::new(c"FTTestOrder1Base", NSObject::class())
                    .expect("register order1 base");
                decl.add_method(
                    sel!(_hasActiveAppearance),
                    base_active as unsafe extern "C-unwind" fn(*const AnyObject, Sel) -> Bool,
                );
                decl.register()
            });
            let parent_cls = AnyClass::get(c"FTTestOrder1Parent").unwrap_or_else(|| {
                ClassBuilder::new(c"FTTestOrder1Parent", base_cls)
                    .expect("register order1 parent")
                    .register()
            });
            let kvo_cls = AnyClass::get(c"NSKVONotifying_FTTestOrder1Parent").unwrap_or_else(|| {
                ClassBuilder::new(c"NSKVONotifying_FTTestOrder1Parent", parent_cls)
                    .expect("register order1 kvo subclass")
                    .register()
            });
            let grand_cls = AnyClass::get(c"FTTestOrder1Grand").unwrap_or_else(|| {
                ClassBuilder::new(c"FTTestOrder1Grand", parent_cls)
                    .expect("register order1 grandchild")
                    .register()
            });

            // 1. Patch parent first.
            let win: Retained<AnyObject> = msg_send![parent_cls, new];
            assert!(ensure_active_appearance_override(&win, base_cls));
            set_forced_active_appearance(&win, true);

            // 2. Simulate KVO dynamically swizzling `win`'s isa to `NSKVONotifying_*` later.
            ffi::object_setClass(&*win as *const AnyObject as *mut AnyObject, kvo_cls);
            assert!(is_kvo_notifying_class(win.class()));

            // 3. Re-invoke installer on the KVO-wrapped window; must NOT re-patch KVO class.
            assert!(ensure_active_appearance_override(&win, base_cls));
            let kvo_m = ffi::class_getInstanceMethod(kvo_cls, sel!(_hasActiveAppearance));
            let parent_m = ffi::class_getInstanceMethod(parent_cls, sel!(_hasActiveAppearance));
            assert_eq!(kvo_m, parent_m);

            // 4. Opt out and query `_hasActiveAppearance`: must delegate to base in 1 step.
            set_forced_active_appearance(&win, false);
            let before = SUPER_CALLS.load(Ordering::SeqCst);
            let kvo_opt_out: Bool = msg_send![&*win, _hasActiveAppearance];
            assert!(kvo_opt_out.as_bool());
            assert_eq!(SUPER_CALLS.load(Ordering::SeqCst) - before, 1);

            // 5. Same check on a non-KVO grandchild when installer is called again after parent.
            let grand: Retained<AnyObject> = msg_send![grand_cls, new];
            assert!(ensure_active_appearance_override(&grand, base_cls));
            set_forced_active_appearance(&grand, false);
            let before = SUPER_CALLS.load(Ordering::SeqCst);
            let grand_opt_out: Bool = msg_send![&*grand, _hasActiveAppearance];
            assert!(grand_opt_out.as_bool());
            assert_eq!(SUPER_CALLS.load(Ordering::SeqCst) - before, 1);
        }
    }

    #[test]
    fn kvo_and_grandchild_created_first_opt_out_cleanly_even_if_parent_patched_later() {
        static SUPER_CALLS: AtomicUsize = AtomicUsize::new(0);

        unsafe extern "C-unwind" fn base_inactive(_this: *const AnyObject, _cmd: Sel) -> Bool {
            SUPER_CALLS.fetch_add(1, Ordering::SeqCst);
            Bool::NO
        }

        unsafe {
            let base_cls = AnyClass::get(c"FTTestOrder2Base").unwrap_or_else(|| {
                let mut decl = ClassBuilder::new(c"FTTestOrder2Base", NSObject::class())
                    .expect("register order2 base");
                decl.add_method(
                    sel!(_hasActiveAppearance),
                    base_inactive as unsafe extern "C-unwind" fn(*const AnyObject, Sel) -> Bool,
                );
                decl.register()
            });

            // Case A: KVO-like subclass exists BEFORE first installer call.
            let kvo_parent_cls = AnyClass::get(c"FTTestOrder2KvoParent").unwrap_or_else(|| {
                ClassBuilder::new(c"FTTestOrder2KvoParent", base_cls)
                    .expect("register order2 kvo parent")
                    .register()
            });
            let kvo_cls =
                AnyClass::get(c"NSKVONotifying_FTTestOrder2KvoParent").unwrap_or_else(|| {
                    ClassBuilder::new(c"NSKVONotifying_FTTestOrder2KvoParent", kvo_parent_cls)
                        .expect("register order2 kvo subclass")
                        .register()
                });
            let kvo_obj: Retained<AnyObject> = msg_send![kvo_cls, new];
            assert!(ensure_active_appearance_override(&kvo_obj, base_cls));
            // Must have patched the stable parent, leaving the KVO subclass inheriting it.
            let parent_m = ffi::class_getInstanceMethod(kvo_parent_cls, sel!(_hasActiveAppearance));
            assert!(
                !parent_m.is_null()
                    && imp_matches(ffi::method_getImplementation(parent_m), active_appearance_imp())
            );
            set_forced_active_appearance(&kvo_obj, true);
            let forced: Bool = msg_send![&*kvo_obj, _hasActiveAppearance];
            assert!(forced.as_bool());
            set_forced_active_appearance(&kvo_obj, false);
            let before = SUPER_CALLS.load(Ordering::SeqCst);
            let opt_out: Bool = msg_send![&*kvo_obj, _hasActiveAppearance];
            assert!(!opt_out.as_bool());
            assert_eq!(SUPER_CALLS.load(Ordering::SeqCst) - before, 1);

            // Case B: Non-KVO grandchild patched first, then parent patched later; opt-out on
            // grandchild must still resolve past both hooks to `base_cls` in 1 step.
            let sub_cls = AnyClass::get(c"FTTestOrder2Sub").unwrap_or_else(|| {
                ClassBuilder::new(c"FTTestOrder2Sub", base_cls)
                    .expect("register order2 sub")
                    .register()
            });
            let grand_cls = AnyClass::get(c"FTTestOrder2Grand").unwrap_or_else(|| {
                ClassBuilder::new(c"FTTestOrder2Grand", sub_cls)
                    .expect("register order2 grand")
                    .register()
            });
            let grand_obj: Retained<AnyObject> = msg_send![grand_cls, new];
            let sub_obj: Retained<AnyObject> = msg_send![sub_cls, new];

            assert!(ensure_active_appearance_override(&grand_obj, base_cls));
            set_forced_active_appearance(&grand_obj, true);
            let g_on: Bool = msg_send![&*grand_obj, _hasActiveAppearance];
            assert!(g_on.as_bool());
            set_forced_active_appearance(&grand_obj, false);
            let before = SUPER_CALLS.load(Ordering::SeqCst);
            let g_off1: Bool = msg_send![&*grand_obj, _hasActiveAppearance];
            assert!(!g_off1.as_bool());
            assert_eq!(SUPER_CALLS.load(Ordering::SeqCst) - before, 1);

            // Now patch parent too, then re-query grandchild opted out: must still not recurse!
            assert!(ensure_active_appearance_override(&sub_obj, base_cls));
            let before = SUPER_CALLS.load(Ordering::SeqCst);
            let g_off2: Bool = msg_send![&*grand_obj, _hasActiveAppearance];
            assert!(!g_off2.as_bool());
            assert_eq!(SUPER_CALLS.load(Ordering::SeqCst) - before, 1);
        }
    }

    #[test]
    fn custom_subclass_calling_super_under_kvo_never_recurses_on_opt_out() {
        static BASE_CALLS: AtomicUsize = AtomicUsize::new(0);
        static CUSTOM_CALLS: AtomicUsize = AtomicUsize::new(0);
        static PARENT_CLS_PTR: AtomicUsize = AtomicUsize::new(0);

        unsafe extern "C-unwind" fn base_active(_this: *const AnyObject, _cmd: Sel) -> Bool {
            BASE_CALLS.fetch_add(1, Ordering::SeqCst);
            Bool::YES
        }

        unsafe extern "C-unwind" fn custom_calling_super(
            this: *const AnyObject,
            _cmd: Sel,
        ) -> Bool {
            CUSTOM_CALLS.fetch_add(1, Ordering::SeqCst);
            let parent_cls = &*(PARENT_CLS_PTR.load(Ordering::SeqCst) as *const AnyClass);
            msg_send![super(&*this, parent_cls), _hasActiveAppearance]
        }

        unsafe {
            let base_cls = AnyClass::get(c"FTTestCustomSuperBase").unwrap_or_else(|| {
                let mut decl = ClassBuilder::new(c"FTTestCustomSuperBase", NSObject::class())
                    .expect("register custom super base");
                decl.add_method(
                    sel!(_hasActiveAppearance),
                    base_active as unsafe extern "C-unwind" fn(*const AnyObject, Sel) -> Bool,
                );
                decl.register()
            });
            let parent_cls = AnyClass::get(c"FTTestCustomSuperParent").unwrap_or_else(|| {
                ClassBuilder::new(c"FTTestCustomSuperParent", base_cls)
                    .expect("register custom super parent")
                    .register()
            });
            PARENT_CLS_PTR.store(parent_cls as *const AnyClass as usize, Ordering::SeqCst);

            let custom_sub_cls = AnyClass::get(c"FTTestCustomSuperChild").unwrap_or_else(|| {
                let mut decl = ClassBuilder::new(c"FTTestCustomSuperChild", parent_cls)
                    .expect("register custom super child");
                decl.add_method(
                    sel!(_hasActiveAppearance),
                    custom_calling_super
                        as unsafe extern "C-unwind" fn(*const AnyObject, Sel) -> Bool,
                );
                decl.register()
            });
            let kvo_custom_cls =
                AnyClass::get(c"NSKVONotifying_FTTestCustomSuperChild").unwrap_or_else(|| {
                    ClassBuilder::new(c"NSKVONotifying_FTTestCustomSuperChild", custom_sub_cls)
                        .expect("register kvo over custom super child")
                        .register()
                });

            // Patch parent first.
            let parent_obj: Retained<AnyObject> = msg_send![parent_cls, new];
            assert!(ensure_active_appearance_override(&parent_obj, base_cls));

            // 1. Direct instance of custom subclass calling super into patched parent.
            let custom_obj: Retained<AnyObject> = msg_send![custom_sub_cls, new];
            set_forced_active_appearance(&custom_obj, false);
            let c0 = CUSTOM_CALLS.load(Ordering::SeqCst);
            let b0 = BASE_CALLS.load(Ordering::SeqCst);
            let res_sub: Bool = msg_send![&*custom_obj, _hasActiveAppearance];
            assert!(res_sub.as_bool());
            assert_eq!(CUSTOM_CALLS.load(Ordering::SeqCst) - c0, 1);
            assert_eq!(BASE_CALLS.load(Ordering::SeqCst) - b0, 1);

            // 2. KVO-like grandchild over that custom subclass: opt-in and opt-out both work
            // without ever looping back down into `custom_sub_cls`.
            let kvo_custom_obj: Retained<AnyObject> = msg_send![kvo_custom_cls, new];
            set_forced_active_appearance(&kvo_custom_obj, true);
            let c1 = CUSTOM_CALLS.load(Ordering::SeqCst);
            let b1 = BASE_CALLS.load(Ordering::SeqCst);
            let res_kvo_on: Bool = msg_send![&*kvo_custom_obj, _hasActiveAppearance];
            assert!(res_kvo_on.as_bool());
            assert_eq!(CUSTOM_CALLS.load(Ordering::SeqCst) - c1, 1);
            assert_eq!(BASE_CALLS.load(Ordering::SeqCst) - b1, 0);

            set_forced_active_appearance(&kvo_custom_obj, false);
            let c2 = CUSTOM_CALLS.load(Ordering::SeqCst);
            let b2 = BASE_CALLS.load(Ordering::SeqCst);
            let res_kvo_off: Bool = msg_send![&*kvo_custom_obj, _hasActiveAppearance];
            assert!(res_kvo_off.as_bool());
            assert_eq!(CUSTOM_CALLS.load(Ordering::SeqCst) - c2, 1);
            assert_eq!(BASE_CALLS.load(Ordering::SeqCst) - b2, 1);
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
