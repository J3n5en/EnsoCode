import Foundation
#if canImport(ActivityKit) && !os(macOS) && !targetEnvironment(macCatalyst)
import ActivityKit
#endif

/// 小组件与灵动岛展示用的会话精简条目。
public struct EnsoWidgetSessionItem: Codable, Equatable, Hashable, Sendable, Identifiable {
    public let id: String
    public let title: String
    public let projectName: String
    public let status: String
    public let pendingCount: Int
    public let unread: Bool
    public let secretaryName: String?
    public let secretaryAvatarColor: String?
    public let secretaryAvatarFile: String?
    public let secretaryTakenOver: Bool
    public let updatedAt: Double

    public init(
        id: String,
        title: String,
        projectName: String,
        status: String,
        pendingCount: Int,
        unread: Bool,
        secretaryName: String? = nil,
        secretaryAvatarColor: String? = nil,
        secretaryAvatarFile: String? = nil,
        secretaryTakenOver: Bool = false,
        updatedAt: Double
    ) {
        self.id = id
        self.title = title
        self.projectName = projectName
        self.status = status
        self.pendingCount = pendingCount
        self.unread = unread
        self.secretaryName = secretaryName
        self.secretaryAvatarColor = secretaryAvatarColor
        self.secretaryAvatarFile = secretaryAvatarFile
        self.secretaryTakenOver = secretaryTakenOver
        self.updatedAt = updatedAt
    }

    enum CodingKeys: String, CodingKey {
        case id, title, projectName, status, pendingCount, unread
        case secretaryName, secretaryAvatarColor, secretaryAvatarFile, secretaryTakenOver
        case updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.title = try c.decode(String.self, forKey: .title)
        self.projectName = try c.decode(String.self, forKey: .projectName)
        self.status = try c.decode(String.self, forKey: .status)
        self.pendingCount = try c.decode(Int.self, forKey: .pendingCount)
        self.unread = try c.decode(Bool.self, forKey: .unread)
        self.secretaryName = try c.decodeIfPresent(String.self, forKey: .secretaryName)
        self.secretaryAvatarColor = try c.decodeIfPresent(String.self, forKey: .secretaryAvatarColor)
        self.secretaryAvatarFile = try c.decodeIfPresent(String.self, forKey: .secretaryAvatarFile)
        self.secretaryTakenOver = try c.decodeIfPresent(Bool.self, forKey: .secretaryTakenOver) ?? false
        self.updatedAt = try c.decode(Double.self, forKey: .updatedAt)
    }
}

/// 小组件快捷入口展示用的秘书精简条目（按桌面侧栏顺序取前 4 个）。
public struct EnsoWidgetSecretaryItem: Codable, Equatable, Hashable, Sendable, Identifiable {
    public let id: String
    public let name: String
    public let avatarColor: String
    /// 存放在 App Group `widget-avatars/` 下的单段文件名；无自定义头像时为 nil。
    public let avatarFile: String?
    public let needsYou: Int
    public let running: Int
    public let unread: Bool

    public init(
        id: String,
        name: String,
        avatarColor: String = "#7c5cff",
        avatarFile: String? = nil,
        needsYou: Int = 0,
        running: Int = 0,
        unread: Bool = false
    ) {
        self.id = id
        self.name = name
        self.avatarColor = avatarColor
        self.avatarFile = avatarFile
        self.needsYou = needsYou
        self.running = running
        self.unread = unread
    }

    enum CodingKeys: String, CodingKey {
        case id, name, avatarColor, avatarFile, needsYou, running, unread
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.name = try c.decodeIfPresent(String.self, forKey: .name) ?? "秘书"
        self.avatarColor = try c.decodeIfPresent(String.self, forKey: .avatarColor) ?? "#7c5cff"
        self.avatarFile = try c.decodeIfPresent(String.self, forKey: .avatarFile)
        self.needsYou = try c.decodeIfPresent(Int.self, forKey: .needsYou) ?? 0
        self.running = try c.decodeIfPresent(Int.self, forKey: .running) ?? 0
        self.unread = try c.decodeIfPresent(Bool.self, forKey: .unread) ?? false
    }
}

/// 主 App、NotificationServiceExtension 与 WidgetExtension 通过 App Group 共享的实时快照。
public struct EnsoWidgetSnapshot: Codable, Equatable, Sendable {
    public let deviceLabel: String
    public let connectionState: String
    public let transport: String
    public let rttMs: Int?
    public let runningCount: Int
    public let pendingCount: Int
    public let unreadCount: Int
    public let activeTitle: String?
    public let activeProject: String?
    public let activeSessionId: String?
    public let activeStatus: String
    public let activeDetail: String?
    public let startedAt: Double?
    public let sessions: [EnsoWidgetSessionItem]
    public let secretaries: [EnsoWidgetSecretaryItem]
    public let updatedAt: Double

    public init(
        deviceLabel: String,
        connectionState: String,
        transport: String,
        rttMs: Int?,
        runningCount: Int,
        pendingCount: Int,
        unreadCount: Int,
        activeTitle: String?,
        activeProject: String?,
        activeSessionId: String?,
        activeStatus: String,
        activeDetail: String?,
        startedAt: Double?,
        sessions: [EnsoWidgetSessionItem],
        secretaries: [EnsoWidgetSecretaryItem] = [],
        updatedAt: Double
    ) {
        self.deviceLabel = deviceLabel
        self.connectionState = connectionState
        self.transport = transport
        self.rttMs = rttMs
        self.runningCount = runningCount
        self.pendingCount = pendingCount
        self.unreadCount = unreadCount
        self.activeTitle = activeTitle
        self.activeProject = activeProject
        self.activeSessionId = activeSessionId
        self.activeStatus = activeStatus
        self.activeDetail = activeDetail
        self.startedAt = startedAt
        self.sessions = sessions
        self.secretaries = secretaries
        self.updatedAt = updatedAt
    }

    enum CodingKeys: String, CodingKey {
        case deviceLabel, connectionState, transport, rttMs
        case runningCount, pendingCount, unreadCount
        case activeTitle, activeProject, activeSessionId, activeStatus, activeDetail
        case startedAt, sessions, secretaries, updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.deviceLabel = try c.decode(String.self, forKey: .deviceLabel)
        self.connectionState = try c.decode(String.self, forKey: .connectionState)
        self.transport = try c.decode(String.self, forKey: .transport)
        self.rttMs = try c.decodeIfPresent(Int.self, forKey: .rttMs)
        self.runningCount = try c.decode(Int.self, forKey: .runningCount)
        self.pendingCount = try c.decode(Int.self, forKey: .pendingCount)
        self.unreadCount = try c.decode(Int.self, forKey: .unreadCount)
        self.activeTitle = try c.decodeIfPresent(String.self, forKey: .activeTitle)
        self.activeProject = try c.decodeIfPresent(String.self, forKey: .activeProject)
        self.activeSessionId = try c.decodeIfPresent(String.self, forKey: .activeSessionId)
        self.activeStatus = try c.decode(String.self, forKey: .activeStatus)
        self.activeDetail = try c.decodeIfPresent(String.self, forKey: .activeDetail)
        self.startedAt = try c.decodeIfPresent(Double.self, forKey: .startedAt)
        self.sessions = try c.decodeIfPresent([EnsoWidgetSessionItem].self, forKey: .sessions) ?? []
        self.secretaries = try c.decodeIfPresent([EnsoWidgetSecretaryItem].self, forKey: .secretaries) ?? []
        self.updatedAt = try c.decode(Double.self, forKey: .updatedAt)
    }

    public func withSecretaries(_ secretaries: [EnsoWidgetSecretaryItem]) -> EnsoWidgetSnapshot {
        EnsoWidgetSnapshot(
            deviceLabel: deviceLabel,
            connectionState: connectionState,
            transport: transport,
            rttMs: rttMs,
            runningCount: runningCount,
            pendingCount: pendingCount,
            unreadCount: unreadCount,
            activeTitle: activeTitle,
            activeProject: activeProject,
            activeSessionId: activeSessionId,
            activeStatus: activeStatus,
            activeDetail: activeDetail,
            startedAt: startedAt,
            sessions: sessions,
            secretaries: secretaries,
            updatedAt: updatedAt
        )
    }

    public static let placeholder = EnsoWidgetSnapshot(
        deviceLabel: "EnsoCode",
        connectionState: "offline",
        transport: "",
        rttMs: nil,
        runningCount: 0,
        pendingCount: 0,
        unreadCount: 0,
        activeTitle: nil,
        activeProject: nil,
        activeSessionId: nil,
        activeStatus: "idle",
        activeDetail: "打开 EnsoCode 连接桌面端",
        startedAt: nil,
        sessions: [],
        secretaries: [],
        updatedAt: 0
    )

    /// 构造点击跳转到指定会话（或默认首页）的 `enso://` 深链。
    public static func deepLinkURL(sessionId: String?) -> URL {
        if let sessionId, !sessionId.isEmpty {
            var comps = URLComponents()
            comps.scheme = "enso"
            comps.host = "open"
            comps.queryItems = [URLQueryItem(name: "session", value: sessionId)]
            if let url = comps.url {
                return url
            }
        }
        return URL(string: "enso://open")!
    }

    /// 构造点击跳转到指定秘书对话的 `enso://` 深链。
    public static func deepLinkURL(secretaryId: String) -> URL {
        let trimmed = secretaryId.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            var comps = URLComponents()
            comps.scheme = "enso"
            comps.host = "open"
            comps.queryItems = [URLQueryItem(name: "secretary", value: trimmed)]
            if let url = comps.url {
                return url
            }
        }
        return URL(string: "enso://open")!
    }
}

/// 跨主 App、NSE、Widgets 共享的 App Group 快照读写仓。
public final class SharedWidgetStore: @unchecked Sendable {
    public static let appGroupId = "group.com.j3n5en.ensocode"
    public static let fileName = "enso-widget-state.json"
    public static let avatarsDirectoryName = "widget-avatars"

    public static let shared = SharedWidgetStore()

    private let directoryOverride: URL?
    private let fileManager: FileManager

    public init(directory: URL? = nil, fileManager: FileManager = .default) {
        self.directoryOverride = directory
        self.fileManager = fileManager
    }

    private func containerDirectoryURL() -> URL? {
        if let dir = directoryOverride {
            return dir
        }
        return fileManager.containerURL(
            forSecurityApplicationGroupIdentifier: Self.appGroupId
        )
    }

    private func stateFileURL() -> URL? {
        containerDirectoryURL()?.appendingPathComponent(Self.fileName)
    }

    /// 校验小组件头像文件名：仅允许安全单段文件名，防止目录穿越。
    public static func isValidAvatarFileName(_ fileName: String) -> Bool {
        guard !fileName.isEmpty, fileName.count <= 128 else { return false }
        guard !fileName.hasPrefix("."), !fileName.contains(".."),
              !fileName.contains("/"), !fileName.contains("\\")
        else { return false }
        return fileName.unicodeScalars.allSatisfy { scalar in
            let v = scalar.value
            return (v >= 48 && v <= 57) // 0-9
                || (v >= 65 && v <= 90) // A-Z
                || (v >= 97 && v <= 122) // a-z
                || v == 45 || v == 46 || v == 95 // - . _
        }
    }

    public func avatarDirectoryURL() -> URL? {
        containerDirectoryURL()?.appendingPathComponent(Self.avatarsDirectoryName, isDirectory: true)
    }

    public func avatarFileURL(fileName: String) -> URL? {
        guard Self.isValidAvatarFileName(fileName),
              let dir = avatarDirectoryURL()
        else { return nil }
        return dir.appendingPathComponent(fileName)
    }

    public func avatarExists(fileName: String) -> Bool {
        guard let url = avatarFileURL(fileName: fileName) else { return false }
        return fileManager.fileExists(atPath: url.path)
    }

    public func loadAvatarData(fileName: String) -> Data? {
        guard let url = avatarFileURL(fileName: fileName) else { return nil }
        return try? Data(contentsOf: url)
    }

    @discardableResult
    public func saveAvatarData(_ data: Data, fileName: String) -> Bool {
        guard !data.isEmpty, let url = avatarFileURL(fileName: fileName) else { return false }
        let dir = url.deletingLastPathComponent()
        try? fileManager.createDirectory(at: dir, withIntermediateDirectories: true)
        do {
            try data.write(to: url, options: .atomic)
            return true
        } catch {
            return false
        }
    }

    /// 清理 App Group `widget-avatars/` 中不再被当前快照引用的旧版本头像。
    public func pruneAvatars(keeping validFileNames: Set<String>) {
        guard let dir = avatarDirectoryURL(),
              let entries = try? fileManager.contentsOfDirectory(
                  at: dir,
                  includingPropertiesForKeys: nil,
                  options: [.skipsHiddenFiles]
              )
        else { return }
        for url in entries where !validFileNames.contains(url.lastPathComponent) {
            try? fileManager.removeItem(at: url)
        }
    }

    public func load() -> EnsoWidgetSnapshot? {
        guard let url = stateFileURL(),
              let data = try? Data(contentsOf: url)
        else { return nil }
        return try? JSONDecoder().decode(EnsoWidgetSnapshot.self, from: data)
    }

    @discardableResult
    public func save(_ snapshot: EnsoWidgetSnapshot) -> Bool {
        guard let url = stateFileURL() else { return false }
        let dir = url.deletingLastPathComponent()
        try? fileManager.createDirectory(at: dir, withIntermediateDirectories: true)
        guard let data = try? JSONEncoder().encode(snapshot) else { return false }
        do {
            try data.write(to: url, options: .atomic)
            return true
        } catch {
            return false
        }
    }

    /// 后台 NSE 本地解密 APNs 推送后直接合入小组件快照，即使主 App 被系统挂起也能实时刷新桌面/锁屏小组件。
    @discardableResult
    public func mergePushNotification(
        title: String,
        body: String,
        sessionId: String,
        pending: Bool,
        nowMs: Double = Date().timeIntervalSince1970 * 1000
    ) -> EnsoWidgetSnapshot {
        let prev = load() ?? .placeholder
        var nextSessions = prev.sessions
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanBody = body.trimmingCharacters(in: .whitespacesAndNewlines)
        let displayTitle = cleanTitle.isEmpty ? "EnsoCode" : cleanTitle

        if let idx = nextSessions.firstIndex(where: { $0.id == sessionId }) {
            let old = nextSessions[idx]
            let updated = EnsoWidgetSessionItem(
                id: old.id,
                title: old.title.isEmpty ? displayTitle : old.title,
                projectName: old.projectName,
                status: pending ? "waiting" : "idle",
                pendingCount: pending ? max(1, old.pendingCount) : old.pendingCount,
                unread: true,
                secretaryName: old.secretaryName,
                secretaryAvatarColor: old.secretaryAvatarColor,
                secretaryAvatarFile: old.secretaryAvatarFile,
                secretaryTakenOver: old.secretaryTakenOver,
                updatedAt: nowMs
            )
            nextSessions.remove(at: idx)
            nextSessions.insert(updated, at: 0)
        } else if !sessionId.isEmpty {
            let item = EnsoWidgetSessionItem(
                id: sessionId,
                title: displayTitle,
                projectName: prev.deviceLabel,
                status: pending ? "waiting" : "idle",
                pendingCount: pending ? 1 : 0,
                unread: true,
                updatedAt: nowMs
            )
            nextSessions.insert(item, at: 0)
            if nextSessions.count > 6 {
                nextSessions = Array(nextSessions.prefix(6))
            }
        }

        let pendingCount = max(
            pending ? 1 : 0,
            nextSessions.reduce(0) { $0 + $1.pendingCount }
        )
        let unreadCount = max(
            1,
            nextSessions.reduce(0) { $0 + ($1.unread ? 1 : 0) }
        )
        let runningCount = pending ? max(0, prev.runningCount) : max(0, prev.runningCount - 1)

        let merged = EnsoWidgetSnapshot(
            deviceLabel: prev.deviceLabel,
            connectionState: prev.connectionState == "offline" ? "online" : prev.connectionState,
            transport: prev.transport,
            rttMs: prev.rttMs,
            runningCount: runningCount,
            pendingCount: pendingCount,
            unreadCount: unreadCount,
            activeTitle: displayTitle,
            activeProject: nextSessions.first?.projectName ?? prev.activeProject,
            activeSessionId: sessionId.isEmpty ? prev.activeSessionId : sessionId,
            activeStatus: pending ? "pending" : (runningCount > 0 ? "running" : "idle"),
            activeDetail: cleanBody.isEmpty ? (pending ? "等待你的确认" : "有新消息") : cleanBody,
            startedAt: prev.startedAt,
            sessions: nextSessions,
            secretaries: prev.secretaries,
            updatedAt: nowMs
        )
        _ = save(merged)
        return merged
    }
}

#if canImport(ActivityKit) && !os(macOS) && !targetEnvironment(macCatalyst)
/// iOS 灵动岛与锁屏实时活动（Live Activity）的共享状态契约。
@available(iOS 16.1, *)
public struct EnsoSessionActivityAttributes: ActivityAttributes {
    public struct ContentState: Codable, Hashable, Sendable {
        /// "running" | "background"（等待后台任务）| "pending" | "done" | "offline"
        public var status: String
        public var title: String
        public var projectName: String
        public var detail: String
        public var runningCount: Int
        public var pendingCount: Int
        public var startedAt: Date

        public init(
            status: String,
            title: String,
            projectName: String,
            detail: String,
            runningCount: Int,
            pendingCount: Int,
            startedAt: Date
        ) {
            self.status = status
            self.title = title
            self.projectName = projectName
            self.detail = detail
            self.runningCount = runningCount
            self.pendingCount = pendingCount
            self.startedAt = startedAt
        }
    }

    public var sessionId: String
    public var deviceLabel: String

    public init(sessionId: String, deviceLabel: String) {
        self.sessionId = sessionId
        self.deviceLabel = deviceLabel
    }
}
#endif
