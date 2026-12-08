import SwiftUI
import WidgetKit
import WorkaMobileCore

struct WorkaHomeMessageEntry: TimelineEntry {
    let date: Date
    let message: StoredHomeWidgetMessage?
    let deepLink: URL?
}

struct WorkaHomeMessageProvider: TimelineProvider {
    static let widgetKind = "WorkaNoteWidget"

    func placeholder(in context: Context) -> WorkaHomeMessageEntry {
        Self.sampleEntry()
    }

    func getSnapshot(in context: Context, completion: @escaping (WorkaHomeMessageEntry) -> Void) {
        let entry = loadEntry(isPreview: context.isPreview)
        completion(entry)
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<WorkaHomeMessageEntry>) -> Void) {
        let entry = loadEntry(isPreview: false)
        let nextRefresh = Calendar.current.date(byAdding: .minute, value: 15, to: Date()) ?? Date().addingTimeInterval(900)
        completion(Timeline(entries: [entry], policy: .after(nextRefresh)))
    }

    private func loadEntry(isPreview: Bool) -> WorkaHomeMessageEntry {
        let store = WidgetNoteStore()
        if let message = store.readHomeMessage() {
            let link = (try? HomeWidgetDeepLink(connectionId: message.connectionId, desktopId: message.desktopId))?.url
            return WorkaHomeMessageEntry(date: Date(), message: message, deepLink: link)
        }
        if isPreview {
            return Self.sampleEntry()
        }
        return WorkaHomeMessageEntry(date: Date(), message: nil, deepLink: URL(string: "worka://open-home"))
    }

    static func sampleEntry() -> WorkaHomeMessageEntry {
        WorkaHomeMessageEntry(
            date: Date(),
            message: StoredHomeWidgetMessage(
                connectionId: "preview",
                connectionName: "我的电脑",
                desktopId: "main",
                working: false,
                reply: "已整理好今天的重点事项，点按可直接继续对话。"
            ),
            deepLink: nil
        )
    }
}

struct WorkaHomeMessageWidgetView: View {
    let entry: WorkaHomeMessageEntry
    @Environment(\.widgetFamily) private var family
    @Environment(\.colorScheme) private var colorScheme

    private var isDark: Bool { colorScheme == .dark }
    private var working: Bool { entry.message?.working == true }
    private var replyText: String {
        if let reply = entry.message?.reply, !reply.isEmpty {
            return reply
        }
        if working {
            return "正在回复…"
        }
        return entry.message == nil ? "打开 Worka 连接桌面" : "暂无最新消息"
    }

    var body: some View {
        Group {
            switch family {
            case .accessoryInline:
                inlineView
            case .accessoryRectangular:
                rectangularAccessoryView
            default:
                smallHomeView
            }
        }
        .widgetURL(entry.deepLink)
    }

    private var smallHomeView: some View {
        let background = isDark
            ? Color(red: 0.145, green: 0.149, blue: 0.165)
            : Color(red: 0.969, green: 0.969, blue: 0.973)
        let primary = isDark
            ? Color(red: 0.945, green: 0.941, blue: 0.925)
            : Color(red: 0.094, green: 0.094, blue: 0.106)
        let secondary = isDark
            ? Color(red: 0.65, green: 0.66, blue: 0.69)
            : Color(red: 0.44, green: 0.45, blue: 0.49)

        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 6) {
                mascotEyes(color: primary)
                if working {
                    Text("回复中")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(secondary)
                }
                Spacer(minLength: 0)
            }

            Text(replyText)
                .font(.system(size: 13, weight: entry.message?.reply == nil ? .regular : .medium))
                .foregroundStyle(entry.message?.reply == nil ? secondary : primary)
                .lineSpacing(2.5)
                .lineLimit(6)
                .multilineTextAlignment(.leading)
                .frame(maxWidth: .infinity, alignment: .leading)

            Spacer(minLength: 0)
        }
        .padding(12)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .containerBackground(for: .widget) {
            background
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(working ? "Worka 正在回复，\(replyText)" : "Worka 最新消息：\(replyText)")
    }

    private var rectangularAccessoryView: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(working ? "Worka · 回复中" : "Worka")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(.secondary)
                .lineLimit(1)
            Text(replyText)
                .font(.caption)
                .lineLimit(3)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .containerBackground(for: .widget) {
            Color.clear
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(working ? "Worka 正在回复，\(replyText)" : "Worka 最新消息：\(replyText)")
    }

    private var inlineView: some View {
        Text(working ? "Worka 回复中…" : replyText)
            .lineLimit(1)
    }

    private func mascotEyes(color: Color) -> some View {
        HStack(spacing: 4.5) {
            Capsule().frame(width: 4, height: 11)
            Capsule().frame(width: 4, height: working ? 6.5 : 11)
        }
        .foregroundStyle(color)
        .frame(height: 11)
        .accessibilityHidden(true)
    }
}

@main
struct WorkaNoteWidgetBundle: WidgetBundle {
    var body: some Widget {
        WorkaNoteWidget()
    }
}

struct WorkaNoteWidget: Widget {
    let kind: String = WorkaHomeMessageProvider.widgetKind

    var body: some WidgetConfiguration {
        StaticConfiguration(
            kind: kind,
            provider: WorkaHomeMessageProvider()
        ) { entry in
            WorkaHomeMessageWidgetView(entry: entry)
        }
        .configurationDisplayName("Worka 最新消息")
        .description("紧凑显示 Home 最新一条回复，点按直达对话。")
        .supportedFamilies([.systemSmall, .accessoryRectangular, .accessoryInline])
        .contentMarginsDisabled()
    }
}
