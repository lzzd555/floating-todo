import Foundation

/// Shared App Group container resolver compiled into both the main iOS app
/// (`floating-todo_iOS`) and the WidgetKit extension (`TodoWidgetExtension`).
///
/// Prioritizes the app's own `group.<mainBundleId>` / `floating-todo` groups
/// from `embedded.mobileprovision` so standard Xcode signing and SideStore /
/// AltStore re-signing both resolve to the same shared SQLite container.
enum AppGroupResolver {
    static let fallbackGroupId = "group.com.gaopengfei.floating-todo"
    static let databaseFilename = "todo-v3.sqlite3"

    static func provisionedAppGroups() -> [String] {
        guard let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"),
              let data = try? Data(contentsOf: url),
              let raw = String(data: data, encoding: .isoLatin1),
              let start = raw.range(of: "<?xml"),
              let end = raw.range(of: "</plist>")
        else {
            return []
        }
        let plistString = String(raw[start.lowerBound..<end.upperBound])
        guard let plistData = plistString.data(using: .utf8),
              let plist = try? PropertyListSerialization.propertyList(
                  from: plistData,
                  options: [],
                  format: nil
              ) as? [String: Any],
              let entitlements = plist["Entitlements"] as? [String: Any],
              let groups = entitlements["com.apple.security.application-groups"] as? [String]
        else {
            return []
        }
        return groups
    }

    static func candidateGroupIds() -> [String] {
        let derivedMainGroup = deriveMainAppGroupId()
        let provisioned = provisionedAppGroups()

        var ordered: [String] = []
        func appendUnique(_ id: String?) {
            guard let id = id, !id.isEmpty, !ordered.contains(id) else { return }
            ordered.append(id)
        }

        // 1. Exact provisioned match for the derived main app group (handles re-signing with <TEAMID>).
        if let derived = derivedMainGroup, provisioned.contains(derived) {
            appendUnique(derived)
        }
        // 2. Provisioned groups belonging to floating-todo.
        for group in provisioned where group.localizedCaseInsensitiveContains("floating-todo") {
            appendUnique(group)
        }
        // 3. Derived main app group & canonical fallback (works on Simulator / ad-hoc builds without mobileprovision).
        appendUnique(derivedMainGroup)
        appendUnique(fallbackGroupId)
        // 4. Any remaining provisioned group as last resort.
        for group in provisioned {
            appendUnique(group)
        }
        return ordered
    }

    static func containerURL() -> URL? {
        for groupId in candidateGroupIds() {
            if let url = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: groupId) {
                return url
            }
        }
        return nil
    }

    static func sharedDatabaseURL() -> URL? {
        containerURL()?.appendingPathComponent(databaseFilename)
    }

    private static func deriveMainAppGroupId() -> String? {
        guard let bundleId = Bundle.main.bundleIdentifier, !bundleId.isEmpty else {
            return nil
        }
        let isExtension = Bundle.main.bundleURL.pathExtension == "appex"
            || bundleId.hasSuffix(".TodoWidget")
        if isExtension {
            let parts = bundleId.split(separator: ".")
            if parts.count > 1 {
                return "group.\(parts.dropLast().joined(separator: "."))"
            }
        }
        return "group.\(bundleId)"
    }
}
