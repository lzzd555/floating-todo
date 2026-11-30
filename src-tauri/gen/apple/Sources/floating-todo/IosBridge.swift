import Foundation
import UIKit
import WidgetKit

/// Holds the active in-app theme and backing color so `UIWindow` appearance
/// and status bar legibility stay synced across launches and scene transitions.
private final class IosChromeState {
    static let shared = IosChromeState()

    private var style: UIUserInterfaceStyle = .unspecified
    private var customBgColor: UIColor?

    func update(theme: String, customBg: String?) {
        switch theme.lowercased() {
        case "light":
            style = .light
        case "dark":
            style = .dark
        default:
            style = .unspecified
        }
        customBgColor = parseColor(customBg)
        applyToConnectedWindows()
    }

    func apply(to window: UIWindow) {
        window.overrideUserInterfaceStyle = style
        let bg = resolvedBackgroundColor()
        window.backgroundColor = bg
        window.rootViewController?.view.backgroundColor = bg
    }

    func applyToConnectedWindows() {
        for scene in UIApplication.shared.connectedScenes {
            guard let windowScene = scene as? UIWindowScene else { continue }
            for window in windowScene.windows {
                apply(to: window)
            }
        }
    }

    private func resolvedBackgroundColor() -> UIColor {
        if let customBgColor = customBgColor {
            return customBgColor
        }
        switch style {
        case .light:
            return .white
        case .dark:
            return .black
        default:
            return .systemBackground
        }
    }

    private func parseColor(_ raw: String?) -> UIColor? {
        guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return nil
        }
        if raw.hasPrefix("#") {
            let hex = String(raw.dropFirst())
            guard hex.count == 6, let value = UInt64(hex, radix: 16) else { return nil }
            let r = CGFloat((value >> 16) & 0xFF) / 255.0
            let g = CGFloat((value >> 8) & 0xFF) / 255.0
            let b = CGFloat(value & 0xFF) / 255.0
            return UIColor(red: r, green: g, blue: b, alpha: 1.0)
        }
        let parts = raw.split(separator: ",").compactMap { Double($0.trimmingCharacters(in: .whitespaces)) }
        if parts.count == 3 {
            let r = CGFloat(min(max(parts[0], 0), 255)) / 255.0
            let g = CGFloat(min(max(parts[1], 0), 255)) / 255.0
            let b = CGFloat(min(max(parts[2], 0), 255)) / 255.0
            return UIColor(red: r, green: g, blue: b, alpha: 1.0)
        }
        return nil
    }
}

/// Coalesces rapid `WidgetCenter.shared.reloadAllTimelines()` calls to respect
/// WidgetKit's reload budget while guaranteeing immediate reload on backgrounding.
private final class IosWidgetReloader {
    static let shared = IosWidgetReloader()
    private var pendingWork: DispatchWorkItem?
    private let debounceInterval: TimeInterval = 0.5

    func scheduleReload() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.pendingWork?.cancel()
            let work = DispatchWorkItem {
                WidgetCenter.shared.reloadAllTimelines()
            }
            self.pendingWork = work
            DispatchQueue.main.asyncAfter(deadline: .now() + self.debounceInterval, execute: work)
        }
    }

    func reloadNow() {
        DispatchQueue.main.async { [weak self] in
            self?.pendingWork?.cancel()
            self?.pendingWork = nil
            WidgetCenter.shared.reloadAllTimelines()
        }
    }
}

/// Statically compiled `UIWindowSceneDelegate` required by iOS 27+ SDK's
/// mandatory UIScene lifecycle check (`UIApplicationSceneManifest`).
///
/// `tao` registers its own `TaoSceneDelegate` lazily via `objc2::define_class!`
/// inside `application(_:configurationForConnecting:options:)`, so referencing
/// `TaoSceneDelegate` directly in `Info.plist` fails lookup at launch.
/// This delegate satisfies UIKit's static class check and forwards all scene
/// lifecycle and cold/warm deep-link callbacks to `TaoSceneDelegate`.
@objc(FloatingTodoSceneDelegate)
public final class FloatingTodoSceneDelegate: UIResponder, UIWindowSceneDelegate {
    public var window: UIWindow?
    private var taoDelegate: UISceneDelegate?

    private func ensureTaoDelegate(
        session: UISceneSession,
        options: UIScene.ConnectionOptions
    ) -> UISceneDelegate? {
        if let existing = taoDelegate {
            return existing
        }
        if NSClassFromString("TaoSceneDelegate") == nil,
           let appDelegate = UIApplication.shared.delegate {
            _ = appDelegate.application?(
                UIApplication.shared,
                configurationForConnecting: session,
                options: options
            )
        }
        if let cls = NSClassFromString("TaoSceneDelegate") as? NSObject.Type,
           let instance = cls.init() as? UISceneDelegate {
            taoDelegate = instance
            return instance
        }
        return nil
    }

    public func scene(
        _ scene: UIScene,
        willConnectTo session: UISceneSession,
        options connectionOptions: UIScene.ConnectionOptions
    ) {
        let delegate = ensureTaoDelegate(session: session, options: connectionOptions)
        delegate?.scene?(scene, willConnectTo: session, options: connectionOptions)
        if let windowScene = scene as? UIWindowScene, let first = windowScene.windows.first {
            self.window = first
            IosChromeState.shared.apply(to: first)
        }
        // tao's initial `connect_scene` ignores cold-start URL contexts and user activities.
        // Forward them explicitly so widget deep links reach Rust's `PendingDeepLinks`.
        if !connectionOptions.urlContexts.isEmpty {
            delegate?.scene?(scene, openURLContexts: connectionOptions.urlContexts)
        }
        for activity in connectionOptions.userActivities {
            delegate?.scene?(scene, continue: activity)
        }
    }

    public func sceneDidDisconnect(_ scene: UIScene) {
        taoDelegate?.sceneDidDisconnect?(scene)
    }

    public func sceneDidBecomeActive(_ scene: UIScene) {
        taoDelegate?.sceneDidBecomeActive?(scene)
        if self.window == nil,
           let windowScene = scene as? UIWindowScene,
           let first = windowScene.windows.first {
            self.window = first
        }
        if let window = self.window {
            IosChromeState.shared.apply(to: window)
        }
    }

    public func sceneWillResignActive(_ scene: UIScene) {
        taoDelegate?.sceneWillResignActive?(scene)
    }

    public func sceneWillEnterForeground(_ scene: UIScene) {
        taoDelegate?.sceneWillEnterForeground?(scene)
    }

    public func sceneDidEnterBackground(_ scene: UIScene) {
        taoDelegate?.sceneDidEnterBackground?(scene)
        IosWidgetReloader.shared.reloadNow()
    }

    public func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        taoDelegate?.scene?(scene, openURLContexts: URLContexts)
    }

    public func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        taoDelegate?.scene?(scene, continue: userActivity)
    }
}

private func topMostViewController() -> UIViewController? {
    let activeScenes = UIApplication.shared.connectedScenes
        .compactMap { $0 as? UIWindowScene }
        .sorted { lhs, _ in lhs.activationState == .foregroundActive }
    let window = activeScenes
        .flatMap(\.windows)
        .first(where: \.isKeyWindow)
        ?? activeScenes.flatMap(\.windows).first
    var vc = window?.rootViewController
    while let presented = vc?.presentedViewController {
        vc = presented
    }
    return vc
}

// ---- Rust -> iOS C-ABI exports (exact signatures in #12 §5) ----

@_cdecl("floating_todo_ios_app_group_dir")
public func floatingTodoIosAppGroupDir() -> UnsafeMutablePointer<CChar>? {
    guard let url = AppGroupResolver.containerURL() else { return nil }
    return strdup(url.path)
}

@_cdecl("floating_todo_ios_free_string")
public func floatingTodoIosFreeString(_ ptr: UnsafeMutablePointer<CChar>?) {
    if let ptr = ptr {
        free(ptr)
    }
}

@_cdecl("floating_todo_ios_reload_widgets")
public func floatingTodoIosReloadWidgets() {
    IosWidgetReloader.shared.scheduleReload()
}

@_cdecl("floating_todo_ios_set_theme")
public func floatingTodoIosSetTheme(
    _ theme: UnsafePointer<CChar>?,
    _ customBg: UnsafePointer<CChar>?
) {
    let themeStr = theme.map { String(cString: $0) } ?? "system"
    let bgStr = customBg.map { String(cString: $0) }
    DispatchQueue.main.async {
        IosChromeState.shared.update(theme: themeStr, customBg: bgStr)
    }
}

@_cdecl("floating_todo_ios_share_file")
public func floatingTodoIosShareFile(_ path: UnsafePointer<CChar>?) -> Bool {
    guard let path = path else { return false }
    let filePath = String(cString: path)
    guard !filePath.isEmpty, FileManager.default.fileExists(atPath: filePath) else {
        return false
    }
    let fileURL = URL(fileURLWithPath: filePath)
    DispatchQueue.main.async {
        guard let presenter = topMostViewController() else { return }
        let activityVC = UIActivityViewController(activityItems: [fileURL], applicationActivities: nil)
        if let popover = activityVC.popoverPresentationController {
            popover.sourceView = presenter.view
            popover.sourceRect = CGRect(
                x: presenter.view.bounds.midX,
                y: presenter.view.bounds.maxY - 60,
                width: 1,
                height: 1
            )
            popover.permittedArrowDirections = []
        }
        presenter.present(activityVC, animated: true)
    }
    return true
}
