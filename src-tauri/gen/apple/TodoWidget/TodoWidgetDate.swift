import Foundation

/// Pure civil-date helpers matching Rust `widget_core` / JS `sync-model.js`
/// with zero `DateFormatter` allocations inside projection loops.
enum TodoWidgetDate {
    static let defaultTimeZoneId = "Asia/Shanghai"

    static func resolveTimeZone(_ identifier: String?) -> TimeZone {
        if let id = identifier?.trimmingCharacters(in: .whitespacesAndNewlines),
           !id.isEmpty,
           let tz = TimeZone(identifier: id) {
            return tz
        }
        return TimeZone(identifier: defaultTimeZoneId) ?? .current
    }

    static func todayIso(timeZoneId: String? = nil, now: Date = Date()) -> String {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = resolveTimeZone(timeZoneId)
        let comps = cal.dateComponents([.year, .month, .day], from: now)
        let y = comps.year ?? 1970
        let m = comps.month ?? 1
        let d = comps.day ?? 1
        return String(format: "%04d-%02d-%02d", y, m, d)
    }

    static func nextMidnightDate(after now: Date = Date(), timeZoneId: String? = nil) -> Date {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = resolveTimeZone(timeZoneId)
        let startOfToday = cal.startOfDay(for: now)
        return cal.date(byAdding: .day, value: 1, to: startOfToday) ?? now.addingTimeInterval(1800)
    }

    /// Howard Hinnant's civil-date to days-since-1970-01-01 conversion.
    static func daysFromCivil(_ year: Int64, _ month: Int64, _ day: Int64) -> Int64 {
        let y = year - (month <= 2 ? 1 : 0)
        let era = (y >= 0 ? y : y - 399) / 400
        let yoe = y - era * 400
        let doy = (153 * (month + (month > 2 ? -3 : 9)) + 2) / 5 + day - 1
        let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy
        return era * 146_097 + doe - 719_468
    }

    /// Inverse of `daysFromCivil`.
    static func civilFromDays(_ z: Int64) -> (Int64, Int64, Int64) {
        let shifted = z + 719_468
        let era = (shifted >= 0 ? shifted : shifted - 146_096) / 146_097
        let doe = shifted - era * 146_097
        let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365
        let y = yoe + era * 400
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100)
        let mp = (5 * doy + 2) / 153
        let d = doy - (153 * mp + 2) / 5 + 1
        let m = mp + (mp < 10 ? 3 : -9)
        return (y + (m <= 2 ? 1 : 0), m, d)
    }

    static func parseIsoDays(_ raw: String) -> Int64? {
        let parts = raw.split(separator: "-", omittingEmptySubsequences: false)
        guard parts.count == 3,
              let y = Int64(parts[0]),
              let m = Int64(parts[1]),
              let d = Int64(parts[2]),
              (1...12).contains(m),
              (1...31).contains(d),
              (-9999...9999).contains(y)
        else {
            return nil
        }
        let days = daysFromCivil(y, m, d)
        let (ry, rm, rd) = civilFromDays(days)
        guard ry == y && rm == m && rd == d else { return nil }
        return days
    }

    static func formatIsoDays(_ days: Int64) -> String {
        let (y, m, d) = civilFromDays(days)
        return String(format: "%04lld-%02lld-%02lld", y, m, d)
    }

    static func shiftIsoDate(_ s: String, days delta: Int64) -> String? {
        guard let base = parseIsoDays(s) else { return nil }
        let (next, overflow) = base.addingReportingOverflow(delta)
        guard !overflow else { return nil }
        return formatIsoDays(next)
    }

    static func daysBetween(_ from: String, _ to: String) -> Int64? {
        guard let a = parseIsoDays(from), let b = parseIsoDays(to) else { return nil }
        let (diff, overflow) = b.subtractingReportingOverflow(a)
        return overflow ? nil : diff
    }
}
