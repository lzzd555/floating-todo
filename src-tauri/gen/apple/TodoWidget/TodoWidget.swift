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
                today: TodoWidgetStore.todayIso(),
                incompleteCount: 2,
                completedCount: 1,
                todayTasks: [
                    WidgetTaskItem(id: "p1", title: "提交周报", time: "15:30", completed: false, kind: "one_off", projectName: "工作", projectColor: "#007aff", streak: 0),
                    WidgetTaskItem(id: "p2", title: "晚上健身", time: "19:00", completed: false, kind: "one_off", projectName: nil, projectColor: nil, streak: 0),
                ],
                recentTasks: [],
                dailyTasks: [
                    WidgetTaskItem(id: "d1", title: "阅读 30 分钟", time: nil, completed: true, kind: "daily", projectName: nil, projectColor: nil, streak: 7),
                ]
            )
        )
    }

    func getSnapshot(in context: Context, completion: @escaping (TodoWidgetEntry) -> Void) {
        completion(TodoWidgetEntry(date: Date(), snapshot: TodoWidgetStore.loadSnapshot()))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<TodoWidgetEntry>) -> Void) {
        let entry = TodoWidgetEntry(date: Date(), snapshot: TodoWidgetStore.loadSnapshot())
        let nextRefresh = Calendar.current.date(byAdding: .minute, value: 30, to: Date()) ?? Date().addingTimeInterval(1800)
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
    let entry: TodoWidgetEntry
    var isGlassOrAccented: Bool = false

    private var quickCaptureURL: URL {
        URL(string: "floatingtodo://quick-capture")!
    }

    private var openTodayURL: URL {
        URL(string: "floatingtodo://open?day=today")!
    }

    var body: some View {
        let snap = entry.snapshot
        let tasks = snap.todayTasks.isEmpty ? snap.recentTasks : snap.todayTasks
        let maxTasks = family == .systemSmall ? 2 : (family == .systemLarge ? 5 : 3)

        VStack(alignment: .leading, spacing: family == .systemSmall ? 6 : 7) {
            HStack(spacing: 6) {
                VStack(alignment: .leading, spacing: 1) {
                    Text("今日待办")
                        .font(.system(size: family == .systemSmall ? 14 : 15, weight: .bold))
                        .foregroundStyle(.primary)
                    Text(snap.completedCount > 0 ? "\(snap.incompleteCount) 待办 · \(snap.completedCount) 已完成" : "\(snap.incompleteCount) 件待办")
                        .font(.system(size: 11))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                quickAddButton
            }

            if tasks.isEmpty {
                Spacer(minLength: 4)
                Text("今天没有待办")
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
                Spacer(minLength: 4)
            } else {
                VStack(alignment: .leading, spacing: 5) {
                    ForEach(Array(tasks.prefix(maxTasks))) { task in
                        taskRow(task: task, showMeta: family != .systemSmall)
                    }
                }
            }

            if family == .systemLarge && !snap.dailyTasks.isEmpty {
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
        .widgetURL(openTodayURL)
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
    private func taskRow(task: WidgetTaskItem, showMeta: Bool) -> some View {
        HStack(spacing: 7) {
            checkButton(taskId: task.id, completed: task.completed)
            Text(task.title)
                .font(.system(size: 13))
                .strikethrough(task.completed)
                .foregroundStyle(task.completed ? .secondary : .primary)
                .lineLimit(1)
            Spacer(minLength: 2)
            if showMeta, let time = task.time, !time.isEmpty {
                Text(time)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(.secondary)
            }
        }
    }

    @ViewBuilder
    private func dailyRow(habit: WidgetTaskItem) -> some View {
        HStack(spacing: 7) {
            checkButton(taskId: habit.id, completed: habit.completed)
            Text(habit.title)
                .font(.system(size: 12.5))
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
            .foregroundStyle(completed ? AnyShapeStyle(.secondary) : AnyShapeStyle(Color.accentColor))
            .widgetAccentableIfAvailable(!completed)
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
