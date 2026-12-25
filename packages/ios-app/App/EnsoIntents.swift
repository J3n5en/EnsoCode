import AppIntents
import EnsoCore
import Foundation

/// App Intents + iPhone Action Button 入口：将快捷指令意图写入 `PendingSystemActionCoordinator`，
/// 冷启动时暂存至 WebView 加载完毕后再无缝路由到前端壳与桌面会话。
@available(iOS 16.0, *)
struct OpenSecretaryIntent: AppIntent {
    static var title: LocalizedStringResource = "打开 Enso 秘书"
    static var description = IntentDescription("直接打开 EnsoCode 秘书对话")
    static var openAppWhenRun: Bool = true

    @MainActor
    func perform() async throws -> some IntentResult {
        PendingSystemActionCoordinator.shared.enqueueIntent(.openSecretary())
        return .result()
    }
}

@available(iOS 16.0, *)
struct NewChatIntent: AppIntent {
    static var title: LocalizedStringResource = "新建 Enso 会话"
    static var description = IntentDescription("在 EnsoCode 中新建一条会话")
    static var openAppWhenRun: Bool = true

    @MainActor
    func perform() async throws -> some IntentResult {
        PendingSystemActionCoordinator.shared.enqueueIntent(.newChat())
        return .result()
    }
}

@available(iOS 16.0, *)
struct OpenApprovalsIntent: AppIntent {
    static var title: LocalizedStringResource = "查看待审批"
    static var description = IntentDescription("打开 EnsoCode 中等待审批或回答的会话")
    static var openAppWhenRun: Bool = true

    @MainActor
    func perform() async throws -> some IntentResult {
        PendingSystemActionCoordinator.shared.enqueueIntent(.openApprovals())
        return .result()
    }
}

@available(iOS 16.0, *)
struct SendMessageIntent: AppIntent {
    static var title: LocalizedStringResource = "发消息给 Enso"
    static var description = IntentDescription("向 EnsoCode 秘书或当前会话发送一条消息")
    static var openAppWhenRun: Bool = true

    @Parameter(
        title: "消息内容",
        requestValueDialog: IntentDialog("想对 Enso 说什么？")
    )
    var text: String

    static var parameterSummary: some ParameterSummary {
        Summary("向 Enso 发送 \(\.$text)")
    }

    @MainActor
    func perform() async throws -> some IntentResult {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return .result() }
        PendingSystemActionCoordinator.shared.enqueueIntent(.shortcutMessage(text: trimmed))
        return .result()
    }
}

@available(iOS 16.0, *)
struct EnsoAppShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: OpenSecretaryIntent(),
            phrases: [
                "打开 \(.applicationName) 秘书",
                "Open \(.applicationName) secretary",
            ],
            shortTitle: "打开秘书",
            systemImageName: "sparkles"
        )
        AppShortcut(
            intent: NewChatIntent(),
            phrases: [
                "在 \(.applicationName) 新建会话",
                "New chat in \(.applicationName)",
            ],
            shortTitle: "新建会话",
            systemImageName: "square.and.pencil"
        )
        AppShortcut(
            intent: OpenApprovalsIntent(),
            phrases: [
                "查看 \(.applicationName) 待审批",
                "Pending approvals in \(.applicationName)",
            ],
            shortTitle: "待审批",
            systemImageName: "checkmark.shield"
        )
        AppShortcut(
            intent: SendMessageIntent(),
            phrases: [
                "用 \(.applicationName) 发消息",
                "Send message with \(.applicationName)",
            ],
            shortTitle: "发消息",
            systemImageName: "paperplane"
        )
    }
}
