import ActivityKit
import EnsoCore
import Foundation
import ImageIO
import UIKit
import WidgetKit

/// 转发给宿主/中继桥的 Live Activity 远程推送令牌及节流元数据（对齐 `packages/relay/src/apns.ts` 的 `liveactivity` 推送类型）。
struct EnsoLiveActivityPushTokenPayload: Codable, Equatable, Sendable {
    let activityId: String
    let sessionId: String
    let pushType: String
    let apnsEnvironment: String
    let pushToken: String?
    let endpoint: String?
    /// 宿主/中继推送更新最小间隔（ms），固定 >= 3000ms，避免触发 APNs Live Activity 限流。
    let minPushIntervalMs: Int
    let updatedAtMs: Int64

    func toDictionary() -> [String: Any] {
        var dict: [String: Any] = [
            "activityId": activityId,
            "sessionId": sessionId,
            "pushType": pushType,
            "apnsEnvironment": apnsEnvironment,
            "minPushIntervalMs": minPushIntervalMs,
            "updatedAtMs": updatedAtMs,
        ]
        if let pushToken { dict["pushToken"] = pushToken }
        if let endpoint { dict["endpoint"] = endpoint }
        return dict
    }
}

/// 负责把前端推送过来的实时会话状态落盘到 App Group（供主屏幕/锁屏小组件读取），
/// 并自动驱动 iOS 灵动岛与锁屏实时活动（ActivityKit Live Activity + 远程推送令牌转发）。
@MainActor
final class EnsoWidgetBridge {
    static let shared = EnsoWidgetBridge()

    /// 供原生壳/Web 桥监听的 Live Activity 推送令牌更新广播。
    static let liveActivityPushTokenNotification = Notification.Name("EnsoLiveActivityPushTokenDidUpdate")
    /// Live Activity 远程更新与高频本地刷新的最小节流间隔（>= 3s）。
    static let minLiveActivityPushIntervalSeconds: TimeInterval = 3.0
    static let minLiveActivityPushIntervalMs: Int = 3000

    /// 可选回调：收到 Live Activity 令牌或活动结束时转发给宿主/中继桥。
    var onLiveActivityPushToken: ((EnsoLiveActivityPushTokenPayload) -> Void)?
    private(set) var latestLiveActivityPushToken: EnsoLiveActivityPushTokenPayload?

    private var lastSnapshot: EnsoWidgetSnapshot?
    private var lastWidgetReloadAt: Date = .distantPast
    private var lastLiveActivityUpdateAt: Date = .distantPast
    private var lastLiveActivityStatus: String?
    private var lastLiveActivityPendingCount: Int = 0
    private var activeStartedAt: Date = Date()
    private var activeSessionIdForTimer: String?
    private var hadLiveWork = false
    private var tokenObservationTasks: [String: Task<Void, Never>] = [:]
    private var lastForwardedTokens: [String: String] = [:]

    private let minWidgetReloadInterval: TimeInterval = 5
    private let maxRawAvatarBytes = 5 * 1024 * 1024
    private let maxThumbnailPixelSize = 120

    /// 处理前端 `window.__ensoNative.updateWidgetState(snapshot)` 推送。
    func update(from rawObject: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: rawObject, options: []),
              let decoded = try? JSONDecoder().decode(EnsoWidgetSnapshot.self, from: data)
        else { return }

        let hasExplicitSecretaries = rawObject["secretaries"] is [Any]
        let snapshot: EnsoWidgetSnapshot
        if hasExplicitSecretaries {
            snapshot = decoded
        } else {
            let preserved = lastSnapshot?.secretaries ?? SharedWidgetStore.shared.load()?.secretaries ?? []
            snapshot = decoded.withSecretaries(preserved)
        }

        let changed = isMeaningfullyChanged(old: lastSnapshot, new: snapshot)
        lastSnapshot = snapshot
        _ = SharedWidgetStore.shared.save(snapshot)
        if hasExplicitSecretaries {
            var keepFiles = Set(snapshot.secretaries.compactMap(\.avatarFile))
            for file in snapshot.sessions.compactMap(\.secretaryAvatarFile) {
                keepFiles.insert(file)
            }
            SharedWidgetStore.shared.pruneAvatars(keeping: keepFiles)
        }

        let now = Date()
        if changed || now.timeIntervalSince(lastWidgetReloadAt) >= minWidgetReloadInterval {
            lastWidgetReloadAt = now
            WidgetCenter.shared.reloadAllTimelines()
        }

        if #available(iOS 16.1, *) {
            syncLiveActivity(with: snapshot)
        }
    }

    /// 处理前端 `window.__ensoNative.saveWidgetAvatar(fileName, base64)`：
    /// 下采样至 <=120px 后落盘到 App Group，避免 WidgetExtension 解码大图触发内存上限。
    func saveAvatar(fileName: String, base64: String) {
        guard SharedWidgetStore.isValidAvatarFileName(fileName) else { return }
        if SharedWidgetStore.shared.avatarExists(fileName: fileName) { return }
        guard let rawData = Data(base64Encoded: base64),
              !rawData.isEmpty,
              rawData.count <= maxRawAvatarBytes
        else { return }

        let finalData = Self.downsampleAvatar(rawData, maxPixelSize: maxThumbnailPixelSize)
            ?? (rawData.count <= 256 * 1024 ? rawData : nil)
        guard let finalData else { return }
        if SharedWidgetStore.shared.saveAvatarData(finalData, fileName: fileName) {
            lastWidgetReloadAt = Date()
            WidgetCenter.shared.reloadAllTimelines()
        }
    }

    private static func downsampleAvatar(_ data: Data, maxPixelSize: Int) -> Data? {
        let sourceOpts = [kCGImageSourceShouldCache: false] as CFDictionary
        guard let source = CGImageSourceCreateWithData(data as CFData, sourceOpts) else { return nil }
        let thumbOpts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
        ]
        guard let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, thumbOpts as CFDictionary) else {
            return nil
        }
        let uiImage = UIImage(cgImage: cgImage)
        let alpha = cgImage.alphaInfo
        let hasAlpha = alpha == .first || alpha == .last || alpha == .premultipliedFirst || alpha == .premultipliedLast
        if hasAlpha, let png = uiImage.pngData(), !png.isEmpty {
            return png
        }
        if let jpeg = uiImage.jpegData(compressionQuality: 0.85), !jpeg.isEmpty {
            return jpeg
        }
        return uiImage.pngData()
    }

    private func isMeaningfullyChanged(old: EnsoWidgetSnapshot?, new: EnsoWidgetSnapshot) -> Bool {
        guard let old else { return true }
        return old.deviceLabel != new.deviceLabel
            || old.connectionState != new.connectionState
            || old.runningCount != new.runningCount
            || old.pendingCount != new.pendingCount
            || old.unreadCount != new.unreadCount
            || old.activeSessionId != new.activeSessionId
            || old.activeTitle != new.activeTitle
            || old.activeStatus != new.activeStatus
            || old.activeDetail != new.activeDetail
            || old.sessions != new.sessions
            || old.secretaries != new.secretaries
    }

    @available(iOS 16.1, *)
    private func observePushTokenUpdates(
        for activity: Activity<EnsoSessionActivityAttributes>,
        sessionId: String
    ) {
        let activityId = activity.id
        if let initialToken = activity.pushToken {
            forwardLiveActivityToken(
                tokenData: initialToken,
                activityId: activityId,
                sessionId: sessionId
            )
        }
        guard tokenObservationTasks[activityId] == nil else { return }
        tokenObservationTasks[activityId] = Task { @MainActor [weak self] in
            for await tokenData in activity.pushTokenUpdates {
                guard let self else { break }
                self.forwardLiveActivityToken(
                    tokenData: tokenData,
                    activityId: activityId,
                    sessionId: sessionId
                )
            }
            self?.tokenObservationTasks.removeValue(forKey: activityId)
        }
    }

    private func forwardLiveActivityToken(
        tokenData: Data?,
        activityId: String,
        sessionId: String
    ) {
        let tokenHex = tokenData?.map { String(format: "%02x", $0) }.joined()
        if let tokenHex {
            if lastForwardedTokens[activityId] == tokenHex { return }
            lastForwardedTokens[activityId] = tokenHex
        } else {
            lastForwardedTokens.removeValue(forKey: activityId)
        }

        let endpoint = tokenHex.flatMap { EnsoPushManager.shared.liveActivityEndpoint(for: $0) }
        let payload = EnsoLiveActivityPushTokenPayload(
            activityId: activityId,
            sessionId: sessionId,
            pushType: "liveactivity",
            apnsEnvironment: EnsoPushManager.shared.apnsEnvironment(),
            pushToken: tokenHex,
            endpoint: endpoint,
            minPushIntervalMs: max(3000, Self.minLiveActivityPushIntervalMs),
            updatedAtMs: Int64(Date().timeIntervalSince1970 * 1000)
        )
        latestLiveActivityPushToken = payload
        onLiveActivityPushToken?(payload)
        NotificationCenter.default.post(
            name: Self.liveActivityPushTokenNotification,
            object: nil,
            userInfo: payload.toDictionary()
        )
    }

    private func stopObservingPushTokens(for activityId: String, sessionId: String) {
        tokenObservationTasks.removeValue(forKey: activityId)?.cancel()
        if lastForwardedTokens[activityId] != nil {
            forwardLiveActivityToken(tokenData: nil, activityId: activityId, sessionId: sessionId)
        }
    }

    @available(iOS 16.1, *)
    private func syncLiveActivity(with snapshot: EnsoWidgetSnapshot) {
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return }

        let hasWork = snapshot.runningCount > 0 || snapshot.pendingCount > 0
        let existing = Activity<EnsoSessionActivityAttributes>.activities.first

        if hasWork {
            let sid = snapshot.activeSessionId ?? ""
            if let ms = snapshot.startedAt, ms > 0 {
                activeStartedAt = Date(timeIntervalSince1970: ms / 1000)
                activeSessionIdForTimer = sid
            } else if !hadLiveWork || activeSessionIdForTimer != sid {
                activeStartedAt = Date()
                activeSessionIdForTimer = sid
            }
            hadLiveWork = true

            // runningCount 含「回合已结束、后台任务仍在跑」：灵动岛显示等待后台任务而不是已完成
            let status = snapshot.pendingCount > 0
                ? "pending"
                : (snapshot.activeStatus == "background" ? "background" : "running")
            let title = nonEmpty(snapshot.activeTitle) ?? "EnsoCode 正在执行"
            let project = nonEmpty(snapshot.activeProject) ?? snapshot.deviceLabel
            let detail: String = {
                if let d = nonEmpty(snapshot.activeDetail) { return d }
                if snapshot.pendingCount > 0 {
                    return "有 \(snapshot.pendingCount) 项等待你的确认"
                }
                if status == "background" { return "等待后台任务" }
                return snapshot.runningCount > 1
                    ? "\(snapshot.runningCount) 个会话运行中"
                    : "Agent 正在执行"
            }()

            let state = EnsoSessionActivityAttributes.ContentState(
                status: status,
                title: title,
                projectName: project,
                detail: detail,
                runningCount: snapshot.runningCount,
                pendingCount: snapshot.pendingCount,
                startedAt: activeStartedAt
            )

            if let activity = existing {
                observePushTokenUpdates(for: activity, sessionId: sid)
                let now = Date()
                let urgentStateChange =
                    status != lastLiveActivityStatus || snapshot.pendingCount != lastLiveActivityPendingCount
                if !urgentStateChange &&
                    now.timeIntervalSince(lastLiveActivityUpdateAt) < Self.minLiveActivityPushIntervalSeconds
                {
                    return
                }
                lastLiveActivityUpdateAt = now
                lastLiveActivityStatus = status
                lastLiveActivityPendingCount = snapshot.pendingCount
                Task {
                    if #available(iOS 16.2, *) {
                        await activity.update(
                            ActivityContent(
                                state: state,
                                staleDate: Date().addingTimeInterval(30 * 60)
                            )
                        )
                    } else {
                        await activity.update(using: state)
                    }
                }
            } else {
                let attrs = EnsoSessionActivityAttributes(
                    sessionId: sid,
                    deviceLabel: snapshot.deviceLabel
                )
                do {
                    let activity: Activity<EnsoSessionActivityAttributes>
                    if #available(iOS 16.2, *) {
                        activity = try Activity.request(
                            attributes: attrs,
                            content: ActivityContent(
                                state: state,
                                staleDate: Date().addingTimeInterval(30 * 60)
                            ),
                            pushType: .token
                        )
                    } else {
                        activity = try Activity.request(
                            attributes: attrs,
                            contentState: state,
                            pushType: .token
                        )
                    }
                    lastLiveActivityUpdateAt = Date()
                    lastLiveActivityStatus = status
                    lastLiveActivityPendingCount = snapshot.pendingCount
                    observePushTokenUpdates(for: activity, sessionId: sid)
                } catch {
                    NSLog("[EnsoWidgetBridge] Activity.request failed: %@", String(describing: error))
                }
            }
            return
        }

        // 没有进行中任务且没有待审批：把现有灵动岛切换为「已完成」并在 15 秒后优雅收起
        hadLiveWork = false
        activeSessionIdForTimer = nil
        lastLiveActivityStatus = nil
        lastLiveActivityPendingCount = 0
        let activities = Activity<EnsoSessionActivityAttributes>.activities
        guard !activities.isEmpty else { return }

        let doneTitle = nonEmpty(snapshot.activeTitle) ?? "EnsoCode"
        let doneProject = nonEmpty(snapshot.activeProject) ?? snapshot.deviceLabel
        let doneState = EnsoSessionActivityAttributes.ContentState(
            status: "done",
            title: doneTitle,
            projectName: doneProject,
            detail: "任务已完成",
            runningCount: 0,
            pendingCount: 0,
            startedAt: activeStartedAt
        )
        let dismissAt = Date().addingTimeInterval(15)
        for activity in activities {
            stopObservingPushTokens(for: activity.id, sessionId: activity.attributes.sessionId)
            Task {
                if #available(iOS 16.2, *) {
                    await activity.end(
                        ActivityContent(state: doneState, staleDate: dismissAt),
                        dismissalPolicy: .after(dismissAt)
                    )
                } else {
                    await activity.end(using: doneState, dismissalPolicy: .after(dismissAt))
                }
            }
        }
    }

    private func nonEmpty(_ text: String?) -> String? {
        guard let trimmed = text?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }
}
