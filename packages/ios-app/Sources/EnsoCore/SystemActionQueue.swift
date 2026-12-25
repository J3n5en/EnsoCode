import Foundation

public enum EnsoNotificationActionIdentifiers {
    public static let allow = "enso.action.allow"
    public static let deny = "enso.action.deny"
    public static let reply = "enso.action.reply"
}

public enum NativeNotificationActionKind: String, Codable, Equatable, Sendable {
    case allow
    case deny
    case reply

    public init?(actionIdentifier: String) {
        switch actionIdentifier {
        case EnsoNotificationActionIdentifiers.allow: self = .allow
        case EnsoNotificationActionIdentifiers.deny: self = .deny
        case EnsoNotificationActionIdentifiers.reply: self = .reply
        default: return nil
        }
    }
}

public struct NativeNotificationActionPayload: Codable, Equatable, Sendable {
    public let id: String
    public let action: NativeNotificationActionKind
    public let sessionId: String
    public let kind: PushNotificationKind
    public let actionId: String?
    public let text: String?
    public let actionSummary: String?
    public let createdAt: Double

    public init(
        id: String = UUID().uuidString.lowercased(),
        action: NativeNotificationActionKind,
        sessionId: String,
        kind: PushNotificationKind,
        actionId: String? = nil,
        text: String? = nil,
        actionSummary: String? = nil,
        createdAt: Double = Date().timeIntervalSince1970 * 1000
    ) {
        self.id = id
        self.action = action
        self.sessionId = sessionId
        self.kind = kind
        self.actionId = actionId?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        self.text = text?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        self.actionSummary = actionSummary?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        self.createdAt = createdAt
    }

    public var isExecutable: Bool {
        guard !sessionId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        switch action {
        case .allow, .deny:
            return kind == .approval && actionId != nil
        case .reply:
            guard text != nil else { return false }
            if kind == .ask { return actionId != nil }
            return kind == .turnEnd
        }
    }
}

public enum EnsoAppIntentKind: String, Codable, Equatable, Sendable {
    case openSecretary = "open-secretary"
    case newChat = "new-chat"
    case openApprovals = "open-approvals"
    case sendMessage = "send-message"
}

public struct PendingAppIntent: Codable, Equatable, Sendable {
    public let id: String
    public let kind: EnsoAppIntentKind
    public let secretaryId: String?
    public let text: String?
    /// 只有用户亲手运行的快捷指令为 true；`enso://` 链接任何网页和 App 都能打开，文字只能填进输入框。
    public let autoSend: Bool
    public let createdAt: Double

    public init(
        id: String = UUID().uuidString.lowercased(),
        kind: EnsoAppIntentKind,
        secretaryId: String? = nil,
        text: String? = nil,
        autoSend: Bool = false,
        createdAt: Double = Date().timeIntervalSince1970 * 1000
    ) {
        self.id = id
        self.kind = kind
        self.secretaryId = secretaryId?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        self.text = text?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        self.autoSend = autoSend
        self.createdAt = createdAt
    }

    public static func openSecretary(secretaryId: String? = nil) -> PendingAppIntent {
        PendingAppIntent(kind: .openSecretary, secretaryId: secretaryId)
    }

    public static func newChat() -> PendingAppIntent {
        PendingAppIntent(kind: .newChat)
    }

    public static func openApprovals() -> PendingAppIntent {
        PendingAppIntent(kind: .openApprovals)
    }

    /// App 内「发消息给 Enso」快捷指令：用户已在系统界面确认内容，直接发送。
    public static func shortcutMessage(text: String) -> PendingAppIntent {
        PendingAppIntent(kind: .sendMessage, text: text, autoSend: true)
    }

    public static func fromDeepLinkURL(_ url: URL) -> PendingAppIntent? {
        guard url.scheme?.lowercased() == "enso",
              url.host?.lowercased() == "intent",
              let comps = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let rawKind = comps.queryItems?.first(where: { $0.name == "kind" })?.value,
              let kind = EnsoAppIntentKind(rawValue: rawKind)
        else { return nil }
        let secretaryId = comps.queryItems?.first(where: { $0.name == "secretary" })?.value
        let text = comps.queryItems?.first(where: { $0.name == "text" })?.value
        if kind == .sendMessage, text?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true {
            return nil
        }
        return PendingAppIntent(kind: kind, secretaryId: secretaryId, text: text)
    }
}

public struct NativeShareAttachmentRef: Codable, Equatable, Sendable {
    public let fileName: String
    public let mimeType: String
    public let byteSize: Int
    public let isImage: Bool
    public let url: String

    public init(
        fileName: String,
        mimeType: String,
        byteSize: Int,
        isImage: Bool,
        url: String
    ) {
        self.fileName = fileName
        self.mimeType = mimeType
        self.byteSize = byteSize
        self.isImage = isImage
        self.url = url
    }
}

public struct PendingShareHandoff: Codable, Equatable, Sendable {
    public let id: String
    public let shareId: String
    public let text: String?
    public let urls: [String]
    public let attachments: [NativeShareAttachmentRef]
    public let createdAt: Double

    public init(
        id: String = UUID().uuidString.lowercased(),
        item: ShareInboxItem
    ) {
        self.id = id
        self.shareId = item.id
        self.text = item.text
        self.urls = item.urls
        self.attachments = item.attachments.map { att in
            NativeShareAttachmentRef(
                fileName: att.fileName,
                mimeType: att.mimeType,
                byteSize: att.byteSize,
                isImage: att.isImage,
                url: ShareInboxStore.localAssetPath(itemId: item.id, fileName: att.fileName)
            )
        }
        self.createdAt = item.createdAt
    }
}

/// 跨原生壳 → `window.__ensoNative` 的统一系统动作信封。
public enum NativeSystemAction: Equatable, Sendable {
    case notificationAction(NativeNotificationActionPayload)
    case appIntent(PendingAppIntent)
    case shareHandoff(PendingShareHandoff)

    public var id: String {
        switch self {
        case .notificationAction(let p): return p.id
        case .appIntent(let p): return p.id
        case .shareHandoff(let p): return p.id
        }
    }

    /// 序列化为前端 `window.__ensoNative.onSystemAction` 约定的扁平 JSON 对象。
    public func wireJSONString() -> String? {
        let obj: [String: Any]
        switch self {
        case .notificationAction(let p):
            var dict: [String: Any] = [
                "id": p.id,
                "type": "notification-action",
                "action": p.action.rawValue,
                "sessionId": p.sessionId,
                "kind": p.kind.rawValue,
                "createdAt": p.createdAt,
            ]
            if let actionId = p.actionId { dict["actionId"] = actionId }
            if let text = p.text { dict["text"] = text }
            if let summary = p.actionSummary { dict["actionSummary"] = summary }
            obj = dict
        case .appIntent(let p):
            var dict: [String: Any] = [
                "id": p.id,
                "type": "app-intent",
                "intent": p.kind.rawValue,
                "createdAt": p.createdAt,
            ]
            if let sec = p.secretaryId { dict["secretaryId"] = sec }
            if let text = p.text { dict["text"] = text }
            if p.autoSend { dict["autoSend"] = true }
            obj = dict
        case .shareHandoff(let p):
            var dict: [String: Any] = [
                "id": p.id,
                "type": "share-handoff",
                "shareId": p.shareId,
                "urls": p.urls,
                "attachments": p.attachments.map { att in
                    [
                        "fileName": att.fileName,
                        "mimeType": att.mimeType,
                        "byteSize": att.byteSize,
                        "isImage": att.isImage,
                        "url": att.url,
                    ] as [String: Any]
                },
                "createdAt": p.createdAt,
            ]
            if let text = p.text { dict["text"] = text }
            obj = dict
        }
        guard JSONSerialization.isValidJSONObject(obj),
              let data = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]),
              let str = String(data: data, encoding: .utf8)
        else { return nil }
        return str
    }
}

public struct SystemActionAckResult: Equatable, Sendable {
    public let ok: Bool
    public let error: String?

    public init(ok: Bool, error: String? = nil) {
        self.ok = ok
        self.error = error
    }
}

/// 跨冷启动、App Intent、通知快捷动作与 Share Extension 的线程安全动作队列与确认协调器。
public final class PendingSystemActionCoordinator: @unchecked Sendable {
    public static let shared = PendingSystemActionCoordinator()

    private let lock = NSLock()
    private let maxQueued: Int
    private var webReady = false
    private var deliveryHandler: ((NativeSystemAction) -> Void)?
    private var queue: [NativeSystemAction] = []
    /// 已投给页面但还没回执：页面重载会丢掉它们，下次就绪时重投。审批类有时限，不在此列。
    private var unacknowledged: [NativeSystemAction] = []
    private var ackCallbacks: [String: (SystemActionAckResult) -> Void] = [:]

    public init(maxQueued: Int = 32) {
        self.maxQueued = max(1, maxQueued)
    }

    public func enqueue(
        _ action: NativeSystemAction,
        onAck: ((SystemActionAckResult) -> Void)? = nil
    ) {
        var toDeliver: NativeSystemAction?
        var evictedCallback: ((SystemActionAckResult) -> Void)?
        var delivery: ((NativeSystemAction) -> Void)?

        lock.lock()
        if let onAck {
            ackCallbacks[action.id] = onAck
        }
        if webReady, let handler = deliveryHandler {
            toDeliver = action
            delivery = handler
            trackUnacknowledged([action])
        } else {
            if !queue.contains(where: { $0.id == action.id }) {
                if queue.count >= maxQueued {
                    let dropped = queue.removeFirst()
                    evictedCallback = ackCallbacks.removeValue(forKey: dropped.id)
                }
                queue.append(action)
            }
        }
        lock.unlock()

        evictedCallback?(SystemActionAckResult(ok: false, error: "evicted"))
        if let toDeliver, let delivery {
            delivery(toDeliver)
        }
    }

    public func enqueueIntent(
        _ intent: PendingAppIntent,
        onAck: ((SystemActionAckResult) -> Void)? = nil
    ) {
        enqueue(.appIntent(intent), onAck: onAck)
    }

    public func enqueueNotificationAction(
        _ action: NativeNotificationActionPayload,
        onAck: ((SystemActionAckResult) -> Void)? = nil
    ) {
        enqueue(.notificationAction(action), onAck: onAck)
    }

    public func enqueueShareHandoff(
        item: ShareInboxItem,
        onAck: ((SystemActionAckResult) -> Void)? = nil
    ) {
        enqueue(.shareHandoff(PendingShareHandoff(item: item)), onAck: onAck)
    }

    public func setDeliveryHandler(_ handler: ((NativeSystemAction) -> Void)?) {
        var toFlush: [NativeSystemAction] = []
        lock.lock()
        deliveryHandler = handler
        if webReady, handler != nil, !queue.isEmpty {
            toFlush = queue
            queue.removeAll()
            trackUnacknowledged(toFlush)
        }
        lock.unlock()

        if let handler {
            for item in toFlush {
                handler(item)
            }
        }
    }

    public func markWebReady() {
        var toFlush: [NativeSystemAction] = []
        var delivery: ((NativeSystemAction) -> Void)?
        lock.lock()
        webReady = true
        if let handler = deliveryHandler, !queue.isEmpty {
            toFlush = queue
            queue.removeAll()
            trackUnacknowledged(toFlush)
            delivery = handler
        }
        lock.unlock()

        if let delivery {
            for item in toFlush {
                delivery(item)
            }
        }
    }

    public func markWebUnloaded() {
        lock.lock()
        webReady = false
        queue = unacknowledged + queue
        unacknowledged.removeAll()
        lock.unlock()
    }

    /// 调用方须持锁
    private func trackUnacknowledged(_ actions: [NativeSystemAction]) {
        for action in actions {
            if case .notificationAction = action { continue }
            unacknowledged.append(action)
        }
        if unacknowledged.count > maxQueued {
            unacknowledged.removeFirst(unacknowledged.count - maxQueued)
        }
    }

    /// 了结一个动作。超时了结的动作连同排队副本一起撤下：用户已被告知失败，之后不能再执行。
    @discardableResult
    public func acknowledge(id: String, ok: Bool, error: String? = nil) -> Bool {
        lock.lock()
        queue.removeAll { $0.id == id }
        unacknowledged.removeAll { $0.id == id }
        let callback = ackCallbacks.removeValue(forKey: id)
        lock.unlock()
        guard let callback else { return false }
        callback(SystemActionAckResult(ok: ok, error: error))
        return true
    }

    public func pendingCount() -> Int {
        lock.lock()
        defer { lock.unlock() }
        return queue.count
    }

    public func awaitingAckCount() -> Int {
        lock.lock()
        defer { lock.unlock() }
        return ackCallbacks.count
    }
}

private extension String {
    var nilIfEmpty: String? {
        isEmpty ? nil : self
    }
}
