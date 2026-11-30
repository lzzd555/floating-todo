import SwiftUI
import WidgetKit
#if canImport(AppIntents)
import AppIntents
#endif

@available(iOS 17.0, *)
struct ToggleTodoIntent: AppIntent {
    static var title: LocalizedStringResource = "切换待办状态"

    @Parameter(title: "任务 ID")
    var taskId: String

    init() {
        self.taskId = ""
    }

    init(taskId: String) {
        self.taskId = taskId
    }

    func perform() async throws -> some IntentResult {
        if !taskId.isEmpty {
            TodoWidgetStore.toggleTask(taskId: taskId)
        }
        return .result()
    }
}

struct TodoWidgetEntry: TimelineEntry {
    let date: Date
    let snapshot: WidgetSnapshotData
}

struct TodoWidgetProvider: TimelineProvider {
    func placeholder(in context: Context) -> TodoWidgetEntry {
        TodoWidgetEntry(
            date: Date(),
            snapshot: WidgetSnapshotData(
                status: .ok,
                timeZoneId: TodoWidgetDate.defaultTimeZoneId,
                today: TodoWidgetDate.todayIso(),
                incompleteCount: 2,
                completedCount: 1,
                todayTasks: [
                    WidgetTaskItem(id: "p1", title: "提交周报", time: "15:30", completed: false, kind: "one_off", day: "today", projectName: "工作", projectColor: "#007aff", streak: 0),
                    WidgetTaskItem(id: "p2", title: "晚上健身", time: "19:00", completed: false, kind: "one_off", day: "today", projectName: nil, projectColor: nil, streak: 0),
                ],
                recentTasks: [],
                dailyTasks: [
                    WidgetTaskItem(id: "d1", title: "阅读 30 分钟", time: nil, completed: true, kind: "daily", day: nil, projectName: nil, projectColor: nil, streak: 7),
                ]
            )
        )
    }

    func getSnapshot(in context: Context, completion: @escaping (TodoWidgetEntry) -> Void) {
        completion(TodoWidgetEntry(date: Date(), snapshot: TodoWidgetStore.loadSnapshot()))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<TodoWidgetEntry>) -> Void) {
        let now = Date()
        let snapshot = TodoWidgetStore.loadSnapshot()
        let entry = TodoWidgetEntry(date: now, snapshot: snapshot)
        let thirtyMin = now.addingTimeInterval(1800)
        let midnight = TodoWidgetDate.nextMidnightDate(after: now, timeZoneId: snapshot.timeZoneId)
        let nextRefresh = min(thirtyMin, midnight)
        completion(Timeline(entries: [entry], policy: .after(nextRefresh)))
    }
}

@available(iOS 16.0, *)
private struct TodoWidgetAdaptiveEntryView: View {
    @Environment(\.widgetRenderingMode) private var renderingMode
    let entry: TodoWidgetEntry

    var body: some View {
        TodoWidgetEntryView(entry: entry, isGlassOrAccented: renderingMode != .fullColor)
    }
}

struct TodoWidgetEntryView: View {
    @Environment(\.widgetFamily) private var family
    @Environment(\.colorScheme) private var colorScheme
    let entry: TodoWidgetEntry
    var isGlassOrAccented: Bool = false

    private var quickCaptureURL: URL {
        URL(string: "floatingtodo://quick-capture")!
    }

    private func openDayURL(_ day: String?) -> URL {
        let safe: String
        switch day {
        case "tomorrow", "dayAfterTomorrow":
            safe = day!
        default:
            safe = "today"
        }
        return URL(string: "floatingtodo://open?day=\(safe)")!
    }

    private var completedCheckColor: Color {
        if isGlassOrAccented {
            return .secondary
        }
        return colorScheme == .dark
            ? Color(red: 0x32 / 255.0, green: 0xD7 / 255.0, blue: 0x4B / 255.0)
            : Color(red: 0x28 / 255.0, green: 0xCD / 255.0, blue: 0x41 / 255.0)
    }

    var body: some View {
        let snap = entry.snapshot
        let showingRecent = snap.status == .ok && snap.todayTasks.isEmpty && !snap.recentTasks.isEmpty
        let tasks = showingRecent ? snap.recentTasks : snap.todayTasks
        let maxTasks = family == .systemSmall ? 2 : (family == .systemLarge ? 5 : 3)
        let defaultOpenURL = openDayURL(showingRecent ? tasks.first?.day : "today")

        VStack(alignment: .leading, spacing: family == .systemSmall ? 6 : 7) {
            HStack(spacing: 6) {
                VStack(alignment: .leading, spacing: 1) {
                    Text(showingRecent ? "近期待办" : "今日待办")
                        .font(.system(size: family == .systemSmall ? 14 : 15, weight: .bold))
                        .foregroundStyle(.primary)
                    Text(subtitleText(for: snap, showingRecent: showingRecent))
                        .font(.system(size: 11))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                quickAddButton
            }

            switch snap.status {
            case .uninitialized:
                statusMessageView("请先打开悬浮待办以初始化数据")
            case .error:
                statusMessageView("读取待办失败，点击打开主应用")
            case .ok:
                if tasks.isEmpty {
                    statusMessageView("今天没有待办，点击右上角 + 新建")
                } else {
                    VStack(alignment: .leading, spacing: 5) {
                        ForEach(Array(tasks.prefix(maxTasks))) { task in
                            taskRow(
                                task: task,
                                showMeta: family != .systemSmall,
                                showingRecent: showingRecent
                            )
                        }
                    }
                }
            }

            if snap.status == .ok && family == .systemLarge && !snap.dailyTasks.isEmpty {
                Divider().padding(.vertical, 2)
                Text("每日打卡")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(.secondary)
                VStack(alignment: .leading, spacing: 5) {
                    ForEach(Array(snap.dailyTasks.prefix(3))) { habit in
                        dailyRow(habit: habit)
                    }
                }
            }

            Spacer(minLength: 0)
        }
        .padding(family == .systemSmall ? 12 : 14)
        .widgetURL(defaultOpenURL)
    }

    private func subtitleText(for snap: WidgetSnapshotData, showingRecent: Bool) -> String {
        switch snap.status {
        case .uninitialized:
            return "未初始化"
        case .error:
            return "加载失败"
        case .ok:
            if showingRecent {
                return "今日已清空 · 近期 \(snap.recentTasks.count) 件"
            }
            if snap.completedCount > 0 {
                return "\(snap.incompleteCount) 待办 · \(snap.completedCount) 已完成"
            }
            return "\(snap.incompleteCount) 件待办"
        }
    }

    @ViewBuilder
    private func statusMessageView(_ text: String) -> some View {
        Spacer(minLength: 4)
        Text(text)
            .font(.system(size: 12))
            .foregroundStyle(.secondary)
            .lineLimit(2)
        Spacer(minLength: 4)
    }

    @ViewBuilder
    private var quickAddButton: some View {
        Link(destination: quickCaptureURL) {
            quickAddLabel
        }
        .accessibilityLabel("快速新建待办")
    }

    @ViewBuilder
    private var quickAddLabel: some View {
        #if compiler(>=6.2)
        if #available(iOS 26.0, *) {
            Image(systemName: "plus")
                .font(.system(size: 13, weight: .bold))
                .foregroundStyle(isGlassOrAccented ? AnyShapeStyle(.primary) : AnyShapeStyle(Color.accentColor))
                .frame(width: 26, height: 26)
                .glassEffect(
                    isGlassOrAccented
                        ? .regular.interactive()
                        : .regular.tint(Color.accentColor.opacity(0.18)).interactive(),
                    in: .circle
                )
                .widgetAccentable()
        } else {
            legacyQuickAddLabel
        }
        #else
        legacyQuickAddLabel
        #endif
    }

    @ViewBuilder
    private var legacyQuickAddLabel: some View {
        if isGlassOrAccented {
            Image(systemName: "plus")
                .font(.system(size: 13, weight: .bold))
                .foregroundStyle(.primary)
                .frame(width: 26, height: 26)
                .background(.primary.opacity(0.16), in: Circle())
                .widgetAccentableIfAvailable()
        } else {
            Image(systemName: "plus")
                .font(.system(size: 13, weight: .bold))
                .foregroundStyle(.white)
                .frame(width: 26, height: 26)
                .background(Color.accentColor, in: Circle())
        }
    }

    @ViewBuilder
    private func taskRow(task: WidgetTaskItem, showMeta: Bool, showingRecent: Bool) -> some View {
        let metaText = buildMeta(task: task, showMeta: showMeta, showingRecent: showingRecent)
        HStack(spacing: 6) {
            checkButton(taskId: task.id, completed: task.completed)
            if family == .systemSmall {
                taskRowContent(task: task, metaText: metaText)
            } else {
                Link(destination: openDayURL(task.day)) {
                    taskRowContent(task: task, metaText: metaText)
                }
            }
        }
    }

    @ViewBuilder
    private func taskRowContent(task: WidgetTaskItem, metaText: String) -> some View {
        HStack(spacing: 5) {
            if !isGlassOrAccented, let color = parseHexColor(task.projectColor) {
                Circle()
                    .fill(color)
                    .frame(width: 6, height: 6)
            }
            Text(task.title)
                .font(.system(size: 13))
                .strikethrough(task.completed)
                .foregroundStyle(task.completed ? .secondary : .primary)
                .lineLimit(1)
            Spacer(minLength: 2)
            if !metaText.isEmpty {
                Text(metaText)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
        }
    }

    @ViewBuilder
    private func dailyRow(habit: WidgetTaskItem) -> some View {
        HStack(spacing: 6) {
            checkButton(taskId: habit.id, completed: habit.completed)
            Text(habit.title)
                .font(.system(size: 12.5))
                .strikethrough(habit.completed)
                .foregroundStyle(habit.completed ? .secondary : .primary)
                .lineLimit(1)
            Spacer(minLength: 2)
            if habit.streak > 0 {
                Text("🔥 \(habit.streak)天")
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
            }
        }
    }

    @ViewBuilder
    private func checkButton(taskId: String, completed: Bool) -> some View {
        if #available(iOS 17.0, *) {
            Button(intent: ToggleTodoIntent(taskId: taskId)) {
                checkIcon(completed: completed)
            }
            .buttonStyle(.plain)
        } else {
            checkIcon(completed: completed)
        }
    }

    @ViewBuilder
    private func checkIcon(completed: Bool) -> some View {
        Image(systemName: completed ? "checkmark.circle.fill" : "circle")
            .font(.system(size: 16))
            .foregroundStyle(completed ? AnyShapeStyle(completedCheckColor) : AnyShapeStyle(Color.accentColor))
            .widgetAccentableIfAvailable(!completed)
    }

    private func buildMeta(task: WidgetTaskItem, showMeta: Bool, showingRecent: Bool) -> String {
        let dayBadge: String? = showingRecent ? dayLabel(task.day) : nil
        if !showMeta {
            return dayBadge ?? ""
        }
        var parts: [String] = []
        if let dayBadge = dayBadge, !dayBadge.isEmpty { parts.append(dayBadge) }
        if let time = task.time, !time.isEmpty { parts.append(time) }
        if let project = task.projectName, !project.isEmpty { parts.append(project) }
        return parts.joined(separator: " · ")
    }

    private func dayLabel(_ dayKey: String?) -> String? {
        switch dayKey {
        case "tomorrow": return "明天"
        case "dayAfterTomorrow": return "后天"
        default: return nil
        }
    }

    private func parseHexColor(_ raw: String?) -> Color? {
        guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              raw.hasPrefix("#")
        else { return nil }
        let hex = String(raw.dropFirst())
        guard hex.count == 6, let value = UInt64(hex, radix: 16) else { return nil }
        let r = Double((value >> 16) & 0xFF) / 255.0
        let g = Double((value >> 8) & 0xFF) / 255.0
        let b = Double(value & 0xFF) / 255.0
        return Color(red: r, green: g, blue: b)
    }
}

private extension View {
    @ViewBuilder
    func widgetAccentableIfAvailable(_ enabled: Bool = true) -> some View {
        if #available(iOS 16.0, *), enabled {
            self.widgetAccentable()
        } else {
            self
        }
    }
}

private extension WidgetConfiguration {
    func disableContentMarginsIfAvailable() -> some WidgetConfiguration {
        if #available(iOS 17.0, *) {
            return self.contentMarginsDisabled()
        } else {
            return self
        }
    }
}

@main
struct TodoWidget: Widget {
    let kind: String = "TodoWidget"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: TodoWidgetProvider()) { entry in
            if #available(iOS 17.0, *) {
                TodoWidgetAdaptiveEntryView(entry: entry)
                    .containerBackground(for: .widget) {
                        WidgetGlassBackground()
                    }
            } else if #available(iOS 16.0, *) {
                TodoWidgetAdaptiveEntryView(entry: entry)
                    .background(Color(UIColor.systemBackground))
            } else {
                TodoWidgetEntryView(entry: entry)
                    .background(Color(UIColor.systemBackground))
            }
        }
        .configurationDisplayName("悬浮待办")
        .description("查看今日待办与每日打卡，支持桌面直接勾选完成与快速新建。")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
        .disableContentMarginsIfAvailable()
    }
}

@available(iOS 17.0, *)
private struct WidgetGlassBackground: View {
    @Environment(\.widgetRenderingMode) private var renderingMode

    var body: some View {
        if renderingMode == .fullColor {
            LinearGradient(
                colors: [
                    Color(UIColor.systemBackground),
                    Color(UIColor.secondarySystemBackground).opacity(0.85),
                ],
                startPoint: .topLeading,
                endPoint: .bottomTrailing
            )
        } else {
            // In iOS 26+ Liquid Glass / Clear and iOS 18+ Tinted modes,
            // WidgetKit renders the native glass platter automatically.
            Color.clear
        }
    }
}
