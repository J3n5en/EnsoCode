import EnsoCore
import Foundation
import UIKit
import UserNotifications

/// 审批类远程通知的类别与操作按钮标识（Allow / Reply 需解锁验证，Deny 可直接拒绝）。
enum EnsoApprovalNotificationCategory {
    static let categoryIdentifier = "ENSO_APPROVAL_REQUEST"
    static let allowActionIdentifier = "ENSO_APPROVAL_ALLOW"
    static let denyActionIdentifier = "ENSO_APPROVAL_DENY"
    static let replyActionIdentifier = "ENSO_APPROVAL_REPLY"
}

/// 经请求身份校验后通过系统通知触发的审批决策载荷。
struct EnsoApprovalNotificationAction: Equatable, Sendable {
    enum Decision: String, Sendable {
        case allow
        case deny
        case reply
    }

    let sessionId: String
    let requestId: String
    let generation: String?
    let token: String?
    let decision: Decision
    let replyText: String?

    func toUserInfo() -> [String: Any] {
        var dict: [String: Any] = [
            "sessionId": sessionId,
            "requestId": requestId,
            "decision": decision.rawValue,
        ]
        if let generation, !generation.isEmpty { dict["generation"] = generation }
        if let token, !token.isEmpty { dict["token"] = token }
        if let replyText, !replyText.isEmpty { dict["replyText"] = replyText }
        return dict
    }
}

/// 管理原生 APNs 注册、端到端 Web Push 密钥（经 Keychain Access Group 与 NSE 共享）、
/// 可交互审批通知类别以及通知点击跳转。
@MainActor
final class EnsoPushManager: NSObject {
    static let shared = EnsoPushManager()

    /// 供原生壳/Web 桥监听的审批通知动作广播。
    static let approvalActionNotification = Notification.Name("EnsoApprovalNotificationDidAction")

    private struct ActiveApprovalIdentity: Equatable {
        let requestId: String
        let generation: String?
        let token: String?
    }

    private var currentTokenHex: String?
    private var lastGatewayOrigin: String?
    private var lastVapidKeyHash: String?
    private var pendingTokenContinuations: [UUID: CheckedContinuation<String, Error>] = [:]
    private var onOpenSession: ((String) -> Void)?
    private var onApprovalAction: ((EnsoApprovalNotificationAction) -> Void)?
    private var pendingSessionId: String?
    private var pendingApprovalActions: [EnsoApprovalNotificationAction] = []
    /// 每个会话当前已知的活跃审批身份（存在时强校验，防陈旧通知误答新审批）。
    private var activeApprovalsBySession: [String: ActiveApprovalIdentity] = [:]
    /// 已消费/已结束的审批身份键，防止重复点击或迟到回调重放。
    private var consumedApprovalKeys: [String] = []
    private var consumedApprovalKeySet: Set<String> = []
    private let maxConsumedApprovalKeys = 200

    private lazy var keyStore = SharedPushKeyStore(
        accessGroup: SharedPushKeyStore.resolvedAccessGroup()
    )

    func configure(
        onOpenSession: @escaping (String) -> Void,
        onApprovalAction: ((EnsoApprovalNotificationAction) -> Void)? = nil
    ) {
        self.onOpenSession = onOpenSession
        if let onApprovalAction {
            self.onApprovalAction = onApprovalAction
        }
        UNUserNotificationCenter.current().delegate = self
        registerNotificationCategories()
        if let pending = pendingSessionId {
            pendingSessionId = nil
            onOpenSession(pending)
        }
        flushPendingApprovalActions()
    }

    func setApprovalActionHandler(_ handler: @escaping (EnsoApprovalNotificationAction) -> Void) {
        self.onApprovalAction = handler
        flushPendingApprovalActions()
    }

    /// 注册审批通知交互按钮：Allow（需设备解锁）、Deny、Reply（文本输入且需解锁）。
    func registerNotificationCategories() {
        let allowAction = UNNotificationAction(
            identifier: EnsoApprovalNotificationCategory.allowActionIdentifier,
            title: "Allow",
            options: [.authenticationRequired]
        )
        let denyAction = UNNotificationAction(
            identifier: EnsoApprovalNotificationCategory.denyActionIdentifier,
            title: "Deny",
            options: [.destructive]
        )
        let replyAction = UNTextInputNotificationAction(
            identifier: EnsoApprovalNotificationCategory.replyActionIdentifier,
            title: "Reply",
            options: [.authenticationRequired],
            textInputButtonTitle: "Send",
            textInputPlaceholder: "Redirect with feedback…"
        )
        let approvalCategory = UNNotificationCategory(
            identifier: EnsoApprovalNotificationCategory.categoryIdentifier,
            actions: [allowAction, denyAction, replyAction],
            intentIdentifiers: [],
            options: [.customDismissAction]
        )
        UNUserNotificationCenter.current().setNotificationCategories([approvalCategory])
    }

    /// 登记会话当前活跃的审批请求身份，供通知按钮回传前校验。
    func registerPendingApproval(
        sessionId: String,
        requestId: String,
        generation: String? = nil,
        token: String? = nil
    ) {
        guard !sessionId.isEmpty, !requestId.isEmpty else { return }
        activeApprovalsBySession[sessionId] = ActiveApprovalIdentity(
            requestId: requestId,
            generation: nonEmpty(generation),
            token: nonEmpty(token)
        )
    }

    /// 标记审批已结束，令该请求对应的通知按钮失效。
    func markApprovalResolved(
        sessionId: String,
        requestId: String,
        generation: String? = nil,
        token: String? = nil
    ) {
        guard !sessionId.isEmpty, !requestId.isEmpty else { return }
        if activeApprovalsBySession[sessionId]?.requestId == requestId {
            activeApprovalsBySession.removeValue(forKey: sessionId)
        }
        recordConsumedKey(approvalIdentityKey(
            sessionId: sessionId,
            requestId: requestId,
            generation: nonEmpty(generation),
            token: nonEmpty(token)
        ))
        recordConsumedKey(approvalIdentityKey(
            sessionId: sessionId,
            requestId: requestId,
            generation: nil,
            token: nil
        ))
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

    private func flushPendingApprovalActions() {
        guard let handler = onApprovalAction, !pendingApprovalActions.isEmpty else { return }
        let queued = pendingApprovalActions
        pendingApprovalActions.removeAll()
        for action in queued {
            handler(action)
        }
    }

    private func approvalIdentityKey(
        sessionId: String,
        requestId: String,
        generation: String?,
        token: String?
    ) -> String {
        "\(sessionId)|\(generation ?? "")|\(requestId)|\(token ?? "")"
    }

    private func recordConsumedKey(_ key: String) {
        if consumedApprovalKeySet.contains(key) { return }
        consumedApprovalKeySet.insert(key)
        consumedApprovalKeys.append(key)
        if consumedApprovalKeys.count > maxConsumedApprovalKeys {
            let evicted = consumedApprovalKeys.removeFirst()
            consumedApprovalKeySet.remove(evicted)
        }
    }

    /// 核验通知中的审批请求身份并原子消费：缺少 requestId、已被处理或与当前活跃审批不符时一律拒绝。
    private func verifyAndConsumeApprovalIdentity(
        sessionId: String,
        requestId: String,
        generation: String?,
        token: String?
    ) -> Bool {
        guard !sessionId.isEmpty, !requestId.isEmpty else { return false }
        let exactKey = approvalIdentityKey(
            sessionId: sessionId,
            requestId: requestId,
            generation: generation,
            token: token
        )
        let baseKey = approvalIdentityKey(
            sessionId: sessionId,
            requestId: requestId,
            generation: nil,
            token: nil
        )
        if consumedApprovalKeySet.contains(exactKey) || consumedApprovalKeySet.contains(baseKey) {
            return false
        }
        if let active = activeApprovalsBySession[sessionId] {
            guard active.requestId == requestId else { return false }
            if let expectedGen = active.generation, let providedGen = generation, expectedGen != providedGen {
                return false
            }
            if let expectedToken = active.token, let providedToken = token, expectedToken != providedToken {
                return false
            }
            activeApprovalsBySession.removeValue(forKey: sessionId)
        }
        recordConsumedKey(exactKey)
        recordConsumedKey(baseKey)
        return true
    }

    private func handleApprovalActionResponse(
        actionIdentifier: String,
        replyText: String?,
        userInfo: [AnyHashable: Any]
    ) {
        let decision: EnsoApprovalNotificationAction.Decision?
        switch actionIdentifier {
        case EnsoApprovalNotificationCategory.allowActionIdentifier:
            decision = .allow
        case EnsoApprovalNotificationCategory.denyActionIdentifier:
            decision = .deny
        case EnsoApprovalNotificationCategory.replyActionIdentifier:
            decision = .reply
        default:
            decision = nil
        }

        let enso = userInfo["enso"] as? [String: Any]
        let sessionId = nonEmpty(userInfo["sessionId"] as? String ?? enso?["sessionId"] as? String)
        let requestId = nonEmpty(
            (userInfo["requestId"] as? String)
                ?? (userInfo["approvalRequestId"] as? String)
                ?? (enso?["requestId"] as? String)
        )
        let generation = nonEmpty((userInfo["generation"] as? String) ?? (enso?["generation"] as? String))
        let token = nonEmpty(
            (userInfo["requestToken"] as? String)
                ?? (userInfo["token"] as? String)
                ?? (enso?["token"] as? String)
        )

        clearBadge()

        guard let decision else {
            guard let sessionId else { return }
            if let handler = onOpenSession {
                handler(sessionId)
            } else {
                pendingSessionId = sessionId
            }
            return
        }

        let trimmedReply = nonEmpty(replyText)
        if decision == .reply, trimmedReply == nil {
            return
        }
        guard let sessionId, let requestId else {
            // 缺少请求身份时不盲目提交审批，避免误操作其它请求
            if let sessionId {
                if let handler = onOpenSession {
                    handler(sessionId)
                } else {
                    pendingSessionId = sessionId
                }
            }
            return
        }
        guard verifyAndConsumeApprovalIdentity(
            sessionId: sessionId,
            requestId: requestId,
            generation: generation,
            token: token
        ) else {
            return
        }

        let payload = EnsoApprovalNotificationAction(
            sessionId: sessionId,
            requestId: requestId,
            generation: generation,
            token: token,
            decision: decision,
            replyText: decision == .reply ? trimmedReply : nil
        )
        NotificationCenter.default.post(
            name: Self.approvalActionNotification,
            object: nil,
            userInfo: payload.toUserInfo()
        )
        if let handler = onApprovalAction {
            handler(payload)
        } else {
            pendingApprovalActions.append(payload)
        }
    }

    private func nonEmpty(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }
}

extension EnsoPushManager: UNUserNotificationCenterDelegate {
    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        return [.banner, .sound, .list]
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        let actionIdentifier = response.actionIdentifier
        let userInfo = response.notification.request.content.userInfo
        let replyText = (response as? UNTextInputNotificationResponse)?.userText
        await MainActor.run {
            self.handleApprovalActionResponse(
                actionIdentifier: actionIdentifier,
                replyText: replyText,
                userInfo: userInfo
            )
        }
    }
}
