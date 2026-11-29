import Foundation
import UIKit
import WidgetKit

/// Statically compiled `UIWindowSceneDelegate` required by iOS 27+ SDK's
/// mandatory UIScene lifecycle check (`UIApplicationSceneManifest`).
///
/// `tao` registers its own `TaoSceneDelegate` lazily via `objc2::define_class!`
/// inside `application(_:configurationForConnecting:options:)`, so referencing
/// `TaoSceneDelegate` directly in `Info.plist` fails lookup at launch.
/// This delegate satisfies UIKit's static class check and forwards all scene
/// lifecycle and deep-link callbacks to `TaoSceneDelegate`.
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
    }

    public func sceneWillResignActive(_ scene: UIScene) {
        taoDelegate?.sceneWillResignActive?(scene)
    }

    public func sceneWillEnterForeground(_ scene: UIScene) {
        taoDelegate?.sceneWillEnterForeground?(scene)
    }

    public func sceneDidEnterBackground(_ scene: UIScene) {
        taoDelegate?.sceneDidEnterBackground?(scene)
    }

    public func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        taoDelegate?.scene?(scene, openURLContexts: URLContexts)
    }

    public func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        taoDelegate?.scene?(scene, continue: userActivity)
    }
}

private func resolveAppGroupContainerURL() -> URL? {
    var candidates: [String] = []
    if let bundleId = Bundle.main.bundleIdentifier, !bundleId.isEmpty {
        // Supports both standard Xcode signing (com.gaopengfei.floating-todo)
        // and SideStore/AltStore re-signing (com.gaopengfei.floating-todo.<TEAMID>).
        candidates.append("group.\(bundleId)")
    }
    if !candidates.contains("group.com.gaopengfei.floating-todo") {
        candidates.append("group.com.gaopengfei.floating-todo")
    }
    for groupId in candidates {
        if let url = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: groupId) {
            return url
        }
    }
    return nil
}

@_cdecl("floating_todo_ios_app_group_dir")
public func floatingTodoIosAppGroupDir() -> UnsafeMutablePointer<CChar>? {
    guard let url = resolveAppGroupContainerURL() else { return nil }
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
    WidgetCenter.shared.reloadAllTimelines()
}
