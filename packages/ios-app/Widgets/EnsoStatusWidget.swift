import EnsoCore
import SwiftUI
import UIKit
import WidgetKit

struct EnsoWidgetEntry: TimelineEntry {
    let date: Date
    let snapshot: EnsoWidgetSnapshot
}

struct EnsoStatusProvider: TimelineProvider {
    func placeholder(in context: Context) -> EnsoWidgetEntry {
        EnsoWidgetEntry(date: Date(), snapshot: Self.previewSnapshot)
    }

    func getSnapshot(in context: Context, completion: @escaping (EnsoWidgetEntry) -> Void) {
        let snap = SharedWidgetStore.shared.load() ?? (context.isPreview ? Self.previewSnapshot : .placeholder)
        completion(EnsoWidgetEntry(date: Date(), snapshot: snap))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<EnsoWidgetEntry>) -> Void) {
        let now = Date()
        let snap = SharedWidgetStore.shared.load() ?? .placeholder
        let nextRefresh = Calendar.current.date(byAdding: .minute, value: 15, to: now) ?? now.addingTimeInterval(900)
        completion(Timeline(entries: [EnsoWidgetEntry(date: now, snapshot: snap)], policy: .after(nextRefresh)))
    }

    static let previewSnapshot = EnsoWidgetSnapshot(
        deviceLabel: "MacBook Pro",
        connectionState: "online",
        transport: "direct",
        rttMs: 12,
        runningCount: 1,
        pendingCount: 1,
        unreadCount: 2,
        activeTitle: "优化中继延迟与灵动岛",
        activeProject: "enso-code",
        activeSessionId: "preview-1",
        activeStatus: "pending",
        activeDetail: "等待审批执行命令",
        startedAt: Date().timeIntervalSince1970 * 1000 - 45_000,
        sessions: [
            EnsoWidgetSessionItem(
                id: "preview-1",
                title: "优化中继延迟与灵动岛",
                projectName: "enso-code",
                status: "waiting",
                pendingCount: 1,
                unread: true,
                secretaryName: "小圆",
                secretaryAvatarColor: "#7c5cff",
                updatedAt: Date().timeIntervalSince1970 * 1000
            ),
            EnsoWidgetSessionItem(
                id: "preview-2",
                title: "排查 iOS 推送回调",
                projectName: "enso-code",
                status: "running",
                pendingCount: 0,
                unread: false,
                updatedAt: Date().timeIntervalSince1970 * 1000 - 120_000
            ),
        ],
        secretaries: [
            EnsoWidgetSecretaryItem(
                id: "default",
                name: "小圆",
                avatarColor: "#7c5cff",
                needsYou: 1,
                running: 1,
                unread: true
            ),
            EnsoWidgetSecretaryItem(
                id: "s-ops",
                name: "运维",
                avatarColor: "#2f9e75",
                needsYou: 0,
                running: 1,
                unread: false
            ),
            EnsoWidgetSecretaryItem(
                id: "s-design",
                name: "设计",
                avatarColor: "#c2553f",
                needsYou: 0,
                running: 0,
                unread: true
            ),
            EnsoWidgetSecretaryItem(
                id: "s-doc",
                name: "文档",
                avatarColor: "#2f7fc2",
                needsYou: 0,
                running: 0,
                unread: false
            ),
        ],
        updatedAt: Date().timeIntervalSince1970 * 1000
    )
}

struct EnsoStatusWidget: Widget {
    let kind = "EnsoStatusWidget"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: EnsoStatusProvider()) { entry in
            EnsoStatusWidgetView(entry: entry)
        }
        .configurationDisplayName("EnsoCode 状态")
        .description("实时查看桌面端 Agent 运行状态、活跃会话与秘书快捷入口。")
        .supportedFamilies([
            .systemSmall,
            .systemMedium,
            .systemLarge,
            .accessoryCircular,
            .accessoryRectangular,
            .accessoryInline,
        ])
    }
}

private struct EnsoStatusWidgetView: View {
    @Environment(\.widgetFamily) private var family
    let entry: EnsoWidgetEntry

    var body: some View {
        Group {
            switch family {
            case .systemSmall:
                SmallWidgetView(snapshot: entry.snapshot)
            case .systemMedium:
                MediumWidgetView(snapshot: entry.snapshot)
            case .systemLarge:
                LargeWidgetView(snapshot: entry.snapshot)
            case .accessoryCircular:
                CircularLockView(snapshot: entry.snapshot)
            case .accessoryRectangular:
                RectangularLockView(snapshot: entry.snapshot)
            case .accessoryInline:
                InlineLockView(snapshot: entry.snapshot)
            default:
                SmallWidgetView(snapshot: entry.snapshot)
            }
        }
        .widgetURL(EnsoWidgetSnapshot.deepLinkURL(sessionId: entry.snapshot.activeSessionId))
        .ensoWidgetBackground()
    }
}

private func statusAccent(_ snapshot: EnsoWidgetSnapshot) -> Color {
    if snapshot.pendingCount > 0 { return Color(red: 0.96, green: 0.62, blue: 0.04) }
    if snapshot.runningCount > 0 { return Color(red: 0.39, green: 0.40, blue: 0.95) }
    if snapshot.connectionState == "online" { return Color(red: 0.06, green: 0.72, blue: 0.51) }
    return .secondary
}

private func connectionBadgeText(_ snapshot: EnsoWidgetSnapshot) -> String {
    if snapshot.pendingCount > 0 { return "待确认" }
    if snapshot.activeStatus == "background" { return "等后台" }
    if snapshot.runningCount > 0 { return "运行中" }
    switch snapshot.connectionState {
    case "online": return snapshot.transport == "direct" ? "直连" : "在线"
    case "connecting": return "连接中"
    case "host-offline": return "桌面离线"
    default: return "未连接"
    }
}

private func sessionDotColor(_ item: EnsoWidgetSessionItem) -> Color {
    if item.pendingCount > 0 || item.status == "waiting" {
        return Color(red: 0.96, green: 0.62, blue: 0.04)
    }
    // 等待后台任务与运行中同色：与桌面侧栏一致都不算完成
    if item.status == "running" || item.status == "background" {
        return Color(red: 0.39, green: 0.40, blue: 0.95)
    }
    if item.status == "reminder" {
        return Color(red: 0.05, green: 0.65, blue: 0.91)
    }
    if item.unread {
        return Color(red: 0.06, green: 0.72, blue: 0.51)
    }
    return Color.secondary.opacity(0.45)
}

private struct SmallWidgetView: View {
    let snapshot: EnsoWidgetSnapshot

    var body: some View {
        let accent = statusAccent(snapshot)
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 5) {
                EnsoMarkView(
                    size: 13,
                    color: accent,
                    badge: snapshot.pendingCount > 0 ? .pending : .none
                )
                Text(snapshot.deviceLabel)
                    .font(.caption.weight(.semibold))
                    .lineLimit(1)
                Spacer(minLength: 0)
            }

            Spacer(minLength: 0)

            HStack(alignment: .firstTextBaseline, spacing: 12) {
                MetricBlock(
                    value: snapshot.runningCount,
                    label: "运行",
                    color: snapshot.runningCount > 0 ? Color(red: 0.39, green: 0.40, blue: 0.95) : .secondary
                )
                MetricBlock(
                    value: snapshot.pendingCount,
                    label: "待办",
                    color: snapshot.pendingCount > 0 ? Color(red: 0.96, green: 0.62, blue: 0.04) : .secondary
                )
            }

            Spacer(minLength: 0)

            VStack(alignment: .leading, spacing: 2) {
                Text(snapshot.activeTitle ?? connectionBadgeText(snapshot))
                    .font(.caption.weight(.medium))
                    .lineLimit(1)
                Text(snapshot.activeProject ?? snapshot.activeDetail ?? "点击打开 EnsoCode")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
        }
        .padding(2)
    }
}

private struct MetricBlock: View {
    let value: Int
    let label: String
    let color: Color

    var body: some View {
        VStack(alignment: .leading, spacing: 1) {
            Text("\(value)")
                .font(.system(size: 28, weight: .bold, design: .rounded))
                .foregroundStyle(color)
                .monospacedDigit()
            Text(label)
                .font(.caption2)
                .foregroundStyle(.secondary)
        }
    }
}

private func hexColor(_ hex: String) -> Color {
    let cleaned = hex.trimmingCharacters(in: .whitespacesAndNewlines)
        .trimmingCharacters(in: CharacterSet(charactersIn: "#"))
    guard cleaned.count == 6, let value = UInt64(cleaned, radix: 16) else {
        return Color(red: 0.49, green: 0.36, blue: 1.0)
    }
    let r = Double((value >> 16) & 0xFF) / 255.0
    let g = Double((value >> 8) & 0xFF) / 255.0
    let b = Double(value & 0xFF) / 255.0
    return Color(red: r, green: g, blue: b)
}

private func secretaryPipColor(_ item: EnsoWidgetSecretaryItem) -> Color? {
    if item.needsYou > 0 { return Color(red: 0.96, green: 0.62, blue: 0.04) }
    if item.running > 0 { return Color(red: 0.39, green: 0.40, blue: 0.95) }
    if item.unread { return Color(red: 0.06, green: 0.72, blue: 0.51) }
    return nil
}

private func secretaryInitial(_ name: String) -> String {
    let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let first = trimmed.first else { return "秘" }
    return String(first).uppercased()
}

private struct SecretaryFaceView: View {
    let name: String
    let color: String
    let avatarFile: String?
    let size: CGFloat
    let cornerRadius: CGFloat
    var ringColor: Color? = nil

    var body: some View {
        let baseColor = hexColor(color)
        let image: UIImage? = {
            guard let file = avatarFile,
                  let data = SharedWidgetStore.shared.loadAvatarData(fileName: file)
            else { return nil }
            return UIImage(data: data)
        }()

        Group {
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFill()
            } else {
                ZStack {
                    LinearGradient(
                        colors: [baseColor, baseColor.opacity(0.75)],
                        startPoint: .topLeading,
                        endPoint: .bottomTrailing
                    )
                    Text(secretaryInitial(name))
                        .font(.system(size: size * 0.48, weight: .bold, design: .rounded))
                        .foregroundStyle(.white)
                }
            }
        }
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                .strokeBorder(
                    ringColor ?? Color.primary.opacity(0.08),
                    lineWidth: ringColor == nil ? 0.5 : 1.0
                )
        )
    }
}

private struct SecretaryAvatarBadge: View {
    let item: EnsoWidgetSecretaryItem
    let size: CGFloat
    let cornerRadius: CGFloat

    var body: some View {
        ZStack(alignment: .topTrailing) {
            SecretaryFaceView(
                name: item.name,
                color: item.avatarColor,
                avatarFile: item.avatarFile,
                size: size,
                cornerRadius: cornerRadius
            )

            if let pip = secretaryPipColor(item) {
                Circle()
                    .fill(pip)
                    .frame(width: size >= 34 ? 9 : 7.5, height: size >= 34 ? 9 : 7.5)
                    .overlay(
                        Circle()
                            .stroke(Color(.systemBackground), lineWidth: 1.5)
                    )
                    .offset(x: 2.5, y: -2.5)
            }
        }
    }
}

private struct SessionRowLink: View {
    let item: EnsoWidgetSessionItem
    var compact: Bool = false

    var body: some View {
        Link(destination: EnsoWidgetSnapshot.deepLinkURL(sessionId: item.id)) {
            HStack(spacing: 6) {
                Circle()
                    .fill(sessionDotColor(item))
                    .frame(width: 6, height: 6)
                VStack(alignment: .leading, spacing: compact ? 0 : 1) {
                    Text(item.title)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                    Text(item.projectName)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                Spacer(minLength: 0)
                if let secName = item.secretaryName, !secName.isEmpty {
                    SecretaryFaceView(
                        name: secName,
                        color: item.secretaryAvatarColor ?? "#7c5cff",
                        avatarFile: item.secretaryAvatarFile,
                        size: compact ? 15 : 16,
                        cornerRadius: 4.5,
                        ringColor: item.secretaryTakenOver ? Color.accentColor.opacity(0.55) : nil
                    )
                }
                if item.pendingCount > 0 {
                    Text("\(item.pendingCount)")
                        .font(.caption2.weight(.bold))
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(
                            Color(red: 0.96, green: 0.62, blue: 0.04).opacity(0.2),
                            in: Capsule()
                        )
                        .foregroundStyle(Color(red: 0.96, green: 0.62, blue: 0.04))
                }
            }
        }
    }
}

private struct MediumWidgetView: View {
    let snapshot: EnsoWidgetSnapshot

    var body: some View {
        let accent = statusAccent(snapshot)
        let topSecretaries = Array(snapshot.secretaries.prefix(4))
        let hasSecretaries = !topSecretaries.isEmpty

        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 5) {
                    EnsoMarkView(
                        size: 13,
                        color: accent,
                        badge: snapshot.pendingCount > 0 ? .pending : .none
                    )
                    Text(snapshot.deviceLabel)
                        .font(.caption.weight(.semibold))
                        .lineLimit(1)
                }

                Text(connectionBadgeText(snapshot))
                    .font(.caption2.weight(.medium))
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(accent.opacity(0.16), in: Capsule())
                    .foregroundStyle(accent)

                Spacer(minLength: 0)

                HStack(spacing: 12) {
                    MetricBlock(
                        value: snapshot.runningCount,
                        label: "运行",
                        color: snapshot.runningCount > 0 ? Color(red: 0.39, green: 0.40, blue: 0.95) : .secondary
                    )
                    MetricBlock(
                        value: snapshot.pendingCount,
                        label: "待办",
                        color: snapshot.pendingCount > 0 ? Color(red: 0.96, green: 0.62, blue: 0.04) : .secondary
                    )
                }
            }
            .frame(maxWidth: 108, alignment: .leading)

            Divider()

            VStack(alignment: .leading, spacing: hasSecretaries ? 5 : 6) {
                if snapshot.sessions.isEmpty {
                    Spacer(minLength: 0)
                    Text("暂无活跃会话")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.secondary)
                    if !hasSecretaries {
                        Text("点击打开 EnsoCode 开始任务")
                            .font(.caption2)
                            .foregroundStyle(.tertiary)
                    }
                    Spacer(minLength: 0)
                } else {
                    ForEach(Array(snapshot.sessions.prefix(hasSecretaries ? 2 : 3))) { item in
                        SessionRowLink(item: item, compact: hasSecretaries)
                    }
                    Spacer(minLength: 0)
                }

                if hasSecretaries {
                    Divider()
                        .opacity(0.6)
                    HStack(spacing: 6) {
                        ForEach(topSecretaries) { secretary in
                            Link(destination: EnsoWidgetSnapshot.deepLinkURL(secretaryId: secretary.id)) {
                                VStack(spacing: 2) {
                                    SecretaryAvatarBadge(item: secretary, size: 26, cornerRadius: 7)
                                    Text(secretary.name)
                                        .font(.system(size: 9.5, weight: .medium))
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                }
                                .frame(maxWidth: .infinity)
                            }
                        }
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(2)
    }
}

private struct LargeWidgetView: View {
    let snapshot: EnsoWidgetSnapshot

    var body: some View {
        let accent = statusAccent(snapshot)
        let topSecretaries = Array(snapshot.secretaries.prefix(4))
        let hasSecretaries = !topSecretaries.isEmpty

        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                HStack(spacing: 6) {
                    EnsoMarkView(
                        size: 15,
                        color: accent,
                        badge: snapshot.pendingCount > 0 ? .pending : .none
                    )
                    Text(snapshot.deviceLabel)
                        .font(.subheadline.weight(.semibold))
                        .lineLimit(1)
                    Text(connectionBadgeText(snapshot))
                        .font(.caption2.weight(.medium))
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(accent.opacity(0.16), in: Capsule())
                        .foregroundStyle(accent)
                }
                Spacer(minLength: 0)
                HStack(spacing: 10) {
                    CompactMetricPill(
                        value: snapshot.runningCount,
                        label: "运行",
                        color: snapshot.runningCount > 0 ? Color(red: 0.39, green: 0.40, blue: 0.95) : .secondary
                    )
                    CompactMetricPill(
                        value: snapshot.pendingCount,
                        label: "待办",
                        color: snapshot.pendingCount > 0 ? Color(red: 0.96, green: 0.62, blue: 0.04) : .secondary
                    )
                }
            }

            if hasSecretaries {
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Text("秘书")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                        Spacer(minLength: 0)
                        Text("点击快速对话")
                            .font(.caption2)
                            .foregroundStyle(.tertiary)
                    }
                    HStack(spacing: 8) {
                        ForEach(topSecretaries) { secretary in
                            Link(destination: EnsoWidgetSnapshot.deepLinkURL(secretaryId: secretary.id)) {
                                VStack(spacing: 4) {
                                    SecretaryAvatarBadge(item: secretary, size: 38, cornerRadius: 11)
                                    Text(secretary.name)
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(.primary)
                                        .lineLimit(1)
                                    Text(secretaryStatusLabel(secretary))
                                        .font(.system(size: 9.5, weight: .medium))
                                        .foregroundStyle(secretaryStatusColor(secretary))
                                        .lineLimit(1)
                                }
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 7)
                                .padding(.horizontal, 4)
                                .background(
                                    Color(.secondarySystemFill).opacity(0.55),
                                    in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                                )
                            }
                        }
                    }
                }
            }

            Divider()

            VStack(alignment: .leading, spacing: 7) {
                HStack {
                    Text("活跃会话")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                    Spacer(minLength: 0)
                    if snapshot.unreadCount > 0 {
                        Text("\(snapshot.unreadCount) 未读")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(Color(red: 0.06, green: 0.72, blue: 0.51))
                    }
                }

                if snapshot.sessions.isEmpty {
                    Spacer(minLength: 0)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("暂无活跃会话")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(.secondary)
                        Text("点击打开 EnsoCode 开始任务")
                            .font(.caption2)
                            .foregroundStyle(.tertiary)
                    }
                    Spacer(minLength: 0)
                } else {
                    ForEach(Array(snapshot.sessions.prefix(hasSecretaries ? 4 : 6))) { item in
                        SessionRowLink(item: item)
                    }
                    Spacer(minLength: 0)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(2)
    }

    private func secretaryStatusLabel(_ item: EnsoWidgetSecretaryItem) -> String {
        if item.needsYou > 0 { return "\(item.needsYou) 待办" }
        if item.running > 0 { return "运行中" }
        if item.unread { return "有新消息" }
        return "就绪"
    }

    private func secretaryStatusColor(_ item: EnsoWidgetSecretaryItem) -> Color {
        if item.needsYou > 0 { return Color(red: 0.96, green: 0.62, blue: 0.04) }
        if item.running > 0 { return Color(red: 0.39, green: 0.40, blue: 0.95) }
        if item.unread { return Color(red: 0.06, green: 0.72, blue: 0.51) }
        return .secondary
    }
}

private struct CompactMetricPill: View {
    let value: Int
    let label: String
    let color: Color

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 3) {
            Text("\(value)")
                .font(.system(size: 16, weight: .bold, design: .rounded))
                .foregroundStyle(color)
                .monospacedDigit()
            Text(label)
                .font(.caption2)
                .foregroundStyle(.secondary)
        }
    }
}

private struct CircularLockView: View {
    let snapshot: EnsoWidgetSnapshot

    var body: some View {
        let count = snapshot.pendingCount > 0 ? snapshot.pendingCount : snapshot.runningCount
        ZStack {
            AccessoryWidgetBackground()
            VStack(spacing: 1) {
                EnsoMarkView(
                    size: 15,
                    color: .primary,
                    badge: snapshot.pendingCount > 0 ? .pending : .none
                )
                Text(count > 0 ? "\(count)" : "就绪")
                    .font(.system(size: 16, weight: .bold, design: .rounded))
                    .monospacedDigit()
            }
        }
    }
}

private struct RectangularLockView: View {
    let snapshot: EnsoWidgetSnapshot

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 4) {
                EnsoMarkView(
                    size: 12,
                    color: .primary,
                    badge: snapshot.pendingCount > 0 ? .pending : .none
                )
                Text("Enso · \(connectionBadgeText(snapshot))")
                    .font(.caption.weight(.semibold))
                    .lineLimit(1)
            }
            Text(snapshot.activeTitle ?? "无活跃任务")
                .font(.caption)
                .lineLimit(1)
            Text("运行 \(snapshot.runningCount) · 待办 \(snapshot.pendingCount)")
                .font(.caption2)
                .foregroundStyle(.secondary)
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct InlineLockView: View {
    let snapshot: EnsoWidgetSnapshot

    var body: some View {
        if snapshot.pendingCount > 0 {
            Label("Enso · \(snapshot.pendingCount) 项待确认", systemImage: "exclamationmark.bubble.fill")
        } else if snapshot.runningCount > 0 {
            Label("Enso · \(snapshot.runningCount) 个运行中", systemImage: "sparkles")
        } else {
            Label("Enso · \(connectionBadgeText(snapshot))", systemImage: "terminal.fill")
        }
    }
}

private extension View {
    @ViewBuilder
    func ensoWidgetBackground() -> some View {
        if #available(iOS 17.0, *) {
            self.containerBackground(for: .widget) {
                Color(.systemBackground)
            }
        } else {
            self.padding(12)
                .background(Color(.systemBackground))
        }
    }
}
