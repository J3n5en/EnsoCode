import EnsoCore
import Foundation
import UIKit
import UserNotifications

/// 管理原生 APNs 注册、端到端 Web Push 密钥（经 Keychain Access Group 与 NSE 共享）以及通知点击/快捷动作。
@MainActor
final class EnsoPushManager: NSObject {
    static let shared = EnsoPushManager()

    private static let quickActionTimeoutSeconds: UInt64 = 18

    private var currentTokenHex: String?
    private var lastGatewayOrigin: String?
    private var lastVapidKeyHash: String?
    private var pendingTokenContinuations: [UUID: CheckedContinuation<String, Error>] = [:]
    private var onOpenSession: ((String) -> Void)?
    private var onWakeWebShell: (() -> Void)?
    private var pendingSessionId: String?

    private lazy var keyStore = SharedPushKeyStore(
        accessGroup: SharedPushKeyStore.resolvedAccessGroup()
    )

    func ensureDelegateInstalled() {
        registerNotificationCategories()
        UNUserNotificationCenter.current().delegate = self
    }

    func configure(
        onOpenSession: @escaping (String) -> Void,
        onWakeWebShell: (() -> Void)? = nil
    ) {
        self.onOpenSession = onOpenSession
        self.onWakeWebShell = onWakeWebShell
        ensureDelegateInstalled()
        if let pending = pendingSessionId {
            pendingSessionId = nil
            onOpenSession(pending)
        }
    }

    func registerNotificationCategories() {
        let allowAction = UNNotificationAction(
            identifier: EnsoNotificationActionIdentifiers.allow,
            title: "允许",
            options: [.authenticationRequired]
        )
        let denyAction = UNNotificationAction(
            identifier: EnsoNotificationActionIdentifiers.deny,
            title: "拒绝",
            options: [.destructive]
        )
        let approvalCategory = UNNotificationCategory(
            identifier: PushNotificationKind.approvalCategoryIdentifier,
            actions: [allowAction, denyAction],
            intentIdentifiers: [],
            options: []
        )

        let askReplyAction = UNTextInputNotificationAction(
            identifier: EnsoNotificationActionIdentifiers.reply,
            title: "回复",
            options: [.authenticationRequired],
            textInputButtonTitle: "发送",
            textInputPlaceholder: "输入回答…"
        )
        let askCategory = UNNotificationCategory(
            identifier: PushNotificationKind.askCategoryIdentifier,
            actions: [askReplyAction],
            intentIdentifiers: [],
            options: []
        )

        let turnReplyAction = UNTextInputNotificationAction(
            identifier: EnsoNotificationActionIdentifiers.reply,
            title: "回复",
            options: [.authenticationRequired],
            textInputButtonTitle: "发送",
            textInputPlaceholder: "继续追问…"
        )
        let turnEndCategory = UNNotificationCategory(
            identifier: PushNotificationKind.turnEndCategoryIdentifier,
            actions: [turnReplyAction],
            intentIdentifiers: [],
            options: []
        )

        UNUserNotificationCenter.current().setNotificationCategories([
            approvalCategory,
            askCategory,
            turnEndCategory,
        ])
    }

    func apnsEnvironment() -> String {
        #if DEBUG
        return "sandbox"
        #else
        return "prod"
        #endif
    }

    /// 按中继 `packages/relay/src/apns.ts` 协议拼接 ActivityKit 远程推送 endpoint（`?type=liveactivity`）。
    func liveActivityEndpoint(for pushTokenHex: String) -> String? {
        let token = pushTokenHex.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !token.isEmpty,
              let origin = lastGatewayOrigin, !origin.isEmpty,
              let vHash = lastVapidKeyHash, !vHash.isEmpty
        else { return nil }
        return "\(origin)/v1/push/apns/\(apnsEnvironment())/\(token)?k=\(vHash)&type=liveactivity"
    }

    func didRegisterForRemoteNotifications(deviceToken: Data) {
        let hex = deviceToken.map { String(format: "%02x", $0) }.joined()
        currentTokenHex = hex
        let waiters = Array(pendingTokenContinuations.values)
        pendingTokenContinuations.removeAll()
        for c in waiters {
            c.resume(returning: hex)
        }
    }

    func didFailToRegisterForRemoteNotifications(error: Error) {
        let waiters = Array(pendingTokenContinuations.values)
        pendingTokenContinuations.removeAll()
        for c in waiters {
            c.resume(throwing: error)
        }
    }

    /// 申请系统通知权限并拿 APNs token + 本地 E2E 密钥，拼出标准 WebPushSubscription 字典回传前端。
    func subscribe(vapidPublicKey: String, gatewayOrigin: String) async -> [String: Any] {
        let vHash: String
        do {
            vHash = try WebPushCrypto.vapidKeyHash(vapidPublicKeyBase64Url: vapidPublicKey)
        } catch {
            return ["ok": false, "reason": "subscribe-failed"]
        }

        let center = UNUserNotificationCenter.current()
        let granted: Bool
        do {
            granted = try await center.requestAuthorization(options: [.alert, .badge, .sound])
        } catch {
            return ["ok": false, "reason": "permission-denied"]
        }
        guard granted else {
            return ["ok": false, "reason": "permission-denied"]
        }
        registerNotificationCategories()

        let tokenHex: String
        do {
            tokenHex = try await awaitDeviceToken(timeoutSeconds: 12)
        } catch {
            return ["ok": false, "reason": "subscribe-failed"]
        }

        let keys = keyStore.loadOrCreate()
        let cleanOrigin = gatewayOrigin.hasSuffix("/") ? String(gatewayOrigin.dropLast()) : gatewayOrigin
        lastGatewayOrigin = cleanOrigin
        lastVapidKeyHash = vHash
        let endpoint = "\(cleanOrigin)/v1/push/apns/\(apnsEnvironment())/\(tokenHex)?k=\(vHash)"
        return [
            "ok": true,
            "subscription": [
                "endpoint": endpoint,
                "keys": [
                    "p256dh": keys.p256dhBase64Url,
                    "auth": keys.authBase64Url,
                ],
            ],
        ]
    }

    func clearBadge() {
        if #available(iOS 16.0, *) {
            UNUserNotificationCenter.current().setBadgeCount(0, withCompletionHandler: nil)
        } else {
            UIApplication.shared.applicationIconBadgeNumber = 0
        }
    }

    private func awaitDeviceToken(timeoutSeconds: UInt64) async throws -> String {
        if let existing = currentTokenHex, !existing.isEmpty {
            return existing
        }
        UIApplication.shared.registerForRemoteNotifications()
        let waiterId = UUID()
        return try await withCheckedThrowingContinuation { continuation in
            self.pendingTokenContinuations[waiterId] = continuation
            Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: timeoutSeconds * 1_000_000_000)
                guard let self, let pending = self.pendingTokenContinuations.removeValue(forKey: waiterId) else {
                    return
                }
                pending.resume(throwing: URLError(.timedOut))
            }
        }
    }
}

// 这两个方法不能写成 `nonisolated ... async`：那样系统的完成回调会在 Swift 并发的后台线程上被调用，
// 而 UIKit 在 didReceive 的回调里同步做状态快照，断言必须在主线程，点通知就会 abort。
extension EnsoPushManager: UNUserNotificationCenterDelegate {
    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .sound, .list])
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        Task { @MainActor in
            await self.handleResponse(response)
            completionHandler()
        }
    }

    @MainActor
    private func handleResponse(_ response: UNNotificationResponse) async {
        let content = response.notification.request.content
        let userInfo = content.userInfo
        let sessionId = userInfo["sessionId"] as? String
        let actionIdentifier = response.actionIdentifier
        let replyText = (response as? UNTextInputNotificationResponse)?.userText
        let kindRaw = userInfo["kind"] as? String
        let categoryId = content.categoryIdentifier
        let actionId = userInfo["actionId"] as? String
        let actionSummary = userInfo["actionSummary"] as? String

        if actionIdentifier == UNNotificationDismissActionIdentifier {
            clearBadge()
            return
        }

        if let actionKind = NativeNotificationActionKind(actionIdentifier: actionIdentifier) {
            await handleQuickAction(
                actionKind: actionKind,
                sessionId: sessionId,
                kindRaw: kindRaw,
                categoryId: categoryId,
                actionId: actionId,
                actionSummary: actionSummary,
                replyText: replyText
            )
            return
        }

        clearBadge()
        guard let sessionId, !sessionId.isEmpty else { return }
        if let handler = onOpenSession {
            handler(sessionId)
        } else {
            pendingSessionId = sessionId
        }
    }

    @MainActor
    private func handleQuickAction(
        actionKind: NativeNotificationActionKind,
        sessionId: String?,
        kindRaw: String?,
        categoryId: String,
        actionId: String?,
        actionSummary: String?,
        replyText: String?
    ) async {
        clearBadge()
        guard let sessionId, !sessionId.isEmpty else { return }
        let resolvedKind = kindRaw.flatMap(PushNotificationKind.init(rawValue:))
            ?? PushNotificationKind(categoryIdentifier: categoryId)
        guard let resolvedKind else {
            openOrPrompt(sessionId: sessionId, summary: actionSummary)
            return
        }

        let payload = NativeNotificationActionPayload(
            action: actionKind,
            sessionId: sessionId,
            kind: resolvedKind,
            actionId: actionId,
            text: replyText,
            actionSummary: actionSummary
        )
        guard payload.isExecutable else {
            openOrPrompt(sessionId: sessionId, summary: actionSummary)
            return
        }

        onWakeWebShell?()

        var bgTask: UIBackgroundTaskIdentifier = .invalid
        let endBgTask: @MainActor () -> Void = {
            if bgTask != .invalid {
                UIApplication.shared.endBackgroundTask(bgTask)
                bgTask = .invalid
            }
        }

        var settled = false
        let actionResult: SystemActionAckResult = await withCheckedContinuation { continuation in
            let finish: @MainActor (SystemActionAckResult) -> Void = { result in
                guard !settled else { return }
                settled = true
                endBgTask()
                continuation.resume(returning: result)
            }

            bgTask = UIApplication.shared.beginBackgroundTask(withName: "enso.notification-action") {
                Task { @MainActor in
                    _ = PendingSystemActionCoordinator.shared.acknowledge(
                        id: payload.id,
                        ok: false,
                        error: "background-expired"
                    )
                    finish(SystemActionAckResult(ok: false, error: "background-expired"))
                }
            }

            PendingSystemActionCoordinator.shared.enqueueNotificationAction(payload) { result in
                Task { @MainActor in
                    finish(result)
                }
            }

            Task { @MainActor in
                try? await Task.sleep(nanoseconds: Self.quickActionTimeoutSeconds * 1_000_000_000)
                guard !settled else { return }
                _ = PendingSystemActionCoordinator.shared.acknowledge(
                    id: payload.id,
                    ok: false,
                    error: "timeout"
                )
                finish(SystemActionAckResult(ok: false, error: "timeout"))
            }
        }

        if !actionResult.ok {
            await postFallbackLocalNotification(
                sessionId: sessionId,
                actionKind: actionKind,
                summary: actionSummary,
                replyText: replyText
            )
        }
    }

    @MainActor
    private func openOrPrompt(sessionId: String, summary: String?) {
        if UIApplication.shared.applicationState == .active {
            if let handler = onOpenSession {
                handler(sessionId)
            } else {
                pendingSessionId = sessionId
            }
            return
        }
        Task {
            await postFallbackLocalNotification(sessionId: sessionId, actionKind: nil, summary: summary)
        }
    }

    private func postFallbackLocalNotification(
        sessionId: String,
        actionKind: NativeNotificationActionKind?,
        summary: String?,
        replyText: String? = nil
    ) async {
        let content = UNMutableNotificationContent()
        content.title = "EnsoCode · 请打开 App 完成操作"
        let actionLabel: String
        switch actionKind {
        case .allow: actionLabel = "后台未能发送「允许」"
        case .deny: actionLabel = "后台未能发送「拒绝」"
        case .reply: actionLabel = "后台未能发送回复"
        case nil: actionLabel = "无法在后台直接处理该通知"
        }
        if let summary, !summary.isEmpty {
            content.body = "\(actionLabel)（\(summary)），轻点打开会话继续。"
        } else {
            content.body = "\(actionLabel)，轻点打开会话继续。"
        }
        // 用户打的字没送出去，原样带回来，免得重打
        if let replyText, !replyText.isEmpty {
            content.body += "\n你的回复：\(replyText)"
        }
        content.sound = .default
        content.threadIdentifier = sessionId
        content.userInfo = ["sessionId": sessionId]
        let req = UNNotificationRequest(
            identifier: "enso.fallback.\(UUID().uuidString)",
            content: content,
            trigger: nil
        )
        try? await UNUserNotificationCenter.current().add(req)
    }
}
