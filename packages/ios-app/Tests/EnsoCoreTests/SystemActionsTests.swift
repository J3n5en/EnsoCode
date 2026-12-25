import Foundation
import XCTest
@testable import EnsoCore

final class SystemActionsTests: XCTestCase {
    func testDecryptedPushPayloadOptionalActionFieldsAndBackwardCompatibility() throws {
        let legacyJSON = """
        {"title":"会话","body":"内容","sessionId":"s-1","pending":true}
        """
        let legacy = try JSONDecoder().decode(DecryptedPushPayload.self, from: Data(legacyJSON.utf8))
        XCTAssertEqual(legacy.title, "会话")
        XCTAssertEqual(legacy.sessionId, "s-1")
        XCTAssertTrue(legacy.pending)
        XCTAssertNil(legacy.kind)
        XCTAssertNil(legacy.actionId)
        XCTAssertNil(legacy.actionSummary)

        let approvalJSON = """
        {"title":"修复登录 · 需要审批","body":"bash · rm -rf tmp","sessionId":"s-2","pending":true,"kind":"approval","actionId":"apr-42","actionSummary":"bash · rm -rf tmp"}
        """
        let approval = try JSONDecoder().decode(DecryptedPushPayload.self, from: Data(approvalJSON.utf8))
        XCTAssertEqual(approval.kind, .approval)
        XCTAssertEqual(approval.kind?.categoryIdentifier, "enso.approval")
        XCTAssertEqual(approval.actionId, "apr-42")
        XCTAssertEqual(approval.actionSummary, "bash · rm -rf tmp")

        let askJSON = """
        {"title":"t · 等你回答","body":"用哪个？","sessionId":"s-3","pending":true,"kind":"ask","actionId":"ask-7"}
        """
        let ask = try JSONDecoder().decode(DecryptedPushPayload.self, from: Data(askJSON.utf8))
        XCTAssertEqual(ask.kind, .ask)
        XCTAssertEqual(ask.kind?.categoryIdentifier, "enso.ask")
        XCTAssertEqual(ask.actionId, "ask-7")

        let turnEndJSON = """
        {"title":"t · 回复完成","body":"搞定了","sessionId":"s-4","pending":false,"kind":"turn_end","actionId":"  "}
        """
        let turnEnd = try JSONDecoder().decode(DecryptedPushPayload.self, from: Data(turnEndJSON.utf8))
        XCTAssertEqual(turnEnd.kind, .turnEnd)
        XCTAssertEqual(turnEnd.kind?.categoryIdentifier, "enso.turn_end")
        XCTAssertNil(turnEnd.actionId)

        // 未知 kind 不应破坏旧版解码
        let futureJSON = """
        {"title":"t","body":"b","sessionId":"s-5","pending":false,"kind":"future_v2"}
        """
        let future = try JSONDecoder().decode(DecryptedPushPayload.self, from: Data(futureJSON.utf8))
        XCTAssertNil(future.kind)

        XCTAssertEqual(PushNotificationKind(categoryIdentifier: "enso.approval"), .approval)
        XCTAssertEqual(PushNotificationKind(categoryIdentifier: "enso.ask"), .ask)
        XCTAssertEqual(PushNotificationKind(categoryIdentifier: "enso.turn_end"), .turnEnd)
        XCTAssertNil(PushNotificationKind(categoryIdentifier: "unknown"))
    }

    func testShareInboxSaveLoadLimitsCleanupAndDeepLink() throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("enso-share-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let store = ShareInboxStore(
            directory: tmpDir,
            maxAttachmentBytes: 1024,
            maxTotalBytes: 1500,
            maxItems: 2
        )

        XCTAssertThrowsError(try store.save(text: "   ", urls: [], files: [])) { err in
            XCTAssertEqual(err as? ShareInboxError, .emptyPayload)
        }
        XCTAssertThrowsError(try store.save(text: "hi", id: "../escape")) { err in
            XCTAssertEqual(err as? ShareInboxError, .invalidItemId)
        }
        XCTAssertThrowsError(
            try store.save(files: [
                ShareInboxFileInput(fileName: "big.png", mimeType: "image/png", data: Data(repeating: 1, count: 1025))
            ])
        ) { err in
            XCTAssertEqual(err as? ShareInboxError, .fileTooLarge(1025))
        }
        XCTAssertThrowsError(
            try store.save(files: [
                ShareInboxFileInput(fileName: "a.bin", mimeType: "application/octet-stream", data: Data(repeating: 1, count: 900)),
                ShareInboxFileInput(fileName: "b.bin", mimeType: "application/octet-stream", data: Data(repeating: 2, count: 900)),
            ])
        ) { err in
            XCTAssertEqual(err as? ShareInboxError, .totalSizeExceeded(1800))
        }

        let pngBytes = Data([0x89, 0x50, 0x4E, 0x47])
        let txtBytes = Data("notes".utf8)
        let now = Date(timeIntervalSince1970: 1_700_000_000)
        let saved = try store.save(
            text: "看看这张截图",
            urls: ["https://example.com/a", "https://example.com/a", "https://example.com/b"],
            files: [
                ShareInboxFileInput(fileName: "../photo.png", mimeType: "image/png", data: pngBytes),
                ShareInboxFileInput(fileName: "photo.png", mimeType: "image/png", data: pngBytes),
                ShareInboxFileInput(fileName: "report.txt", mimeType: "text/plain", data: txtBytes),
            ],
            id: "share-1",
            now: now
        )
        XCTAssertEqual(saved.id, "share-1")
        XCTAssertEqual(saved.text, "看看这张截图")
        XCTAssertEqual(saved.urls, ["https://example.com/a", "https://example.com/b"])
        XCTAssertEqual(saved.attachments.count, 3)
        XCTAssertEqual(saved.attachments[0].fileName, "photo.png")
        XCTAssertEqual(saved.attachments[1].fileName, "photo-2.png")
        XCTAssertTrue(saved.attachments[0].isImage)
        XCTAssertFalse(saved.attachments[2].isImage)

        let loaded = store.load(id: "share-1")
        XCTAssertEqual(loaded, saved)
        XCTAssertEqual(store.loadAttachmentData(itemId: "share-1", fileName: "photo.png"), pngBytes)
        XCTAssertEqual(store.loadAttachmentData(itemId: "share-1", fileName: "report.txt"), txtBytes)
        XCTAssertNil(store.loadAttachmentData(itemId: "share-1", fileName: "../manifest.json"))

        // Deep link round-trip
        let link = ShareInboxStore.deepLinkURL(itemId: "share-1")
        XCTAssertEqual(link.absoluteString, "enso://share?id=share-1")
        XCTAssertEqual(ShareInboxStore.parseShareId(from: link), "share-1")
        XCTAssertNil(ShareInboxStore.parseShareId(from: URL(string: "enso://share?id=../bad")!))
        XCTAssertNil(ShareInboxStore.parseShareId(from: URL(string: "enso://open?session=s1")!))

        // maxItems=2 淘汰最老条目
        _ = try store.save(text: "second", id: "share-2", now: now.addingTimeInterval(10))
        _ = try store.save(text: "third", id: "share-3", now: now.addingTimeInterval(20))
        XCTAssertNil(store.load(id: "share-1"))
        XCTAssertNotNil(store.load(id: "share-2"))
        XCTAssertNotNil(store.load(id: "share-3"))

        // pruneStale 清理超龄条目
        store.pruneStale(now: now.addingTimeInterval(ShareInboxStore.defaultStaleAge + 15))
        XCTAssertNil(store.load(id: "share-2"))
        XCTAssertNotNil(store.load(id: "share-3"))

        store.remove(id: "share-3")
        XCTAssertNil(store.load(id: "share-3"))
    }

    @available(macOS 13.0, iOS 16.0, *)
    func testLocalWebServerServesShareInboxAttachments() async throws {
        let tmp = FileManager.default.temporaryDirectory
            .appendingPathComponent("enso-localweb-share-\(UUID().uuidString)", isDirectory: true)
        let webDir = tmp.appendingPathComponent("web")
        let cacheDir = tmp.appendingPathComponent("cache")
        try FileManager.default.createDirectory(at: webDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmp) }

        let inbox = ShareInboxStore(directory: tmp)
        let img = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A])
        let item = try inbox.save(
            text: "img",
            files: [ShareInboxFileInput(fileName: "shot.png", mimeType: "image/png", data: img)],
            id: "sh-42"
        )

        let server = LocalWebServer(webRoot: webDir, cacheRoot: cacheDir)
        server.shareInbox = inbox
        let port = try server.start()
        defer { server.stop() }

        let path = ShareInboxStore.localAssetPath(itemId: item.id, fileName: item.attachments[0].fileName)
        let (data, resp) = try await URLSession.shared.data(from: URL(string: "http://127.0.0.1:\(port)\(path)")!)
        let http = try XCTUnwrap(resp as? HTTPURLResponse)
        XCTAssertEqual(http.statusCode, 200)
        XCTAssertEqual(http.value(forHTTPHeaderField: "Content-Type"), "image/png")
        XCTAssertEqual(data, img)

        // 删除后应立刻返回 404
        inbox.remove(id: item.id)
        let (_, missingResp) = try await URLSession.shared.data(from: URL(string: "http://127.0.0.1:\(port)\(path)")!)
        XCTAssertEqual((missingResp as? HTTPURLResponse)?.statusCode, 404)
    }

    func testSystemActionCoordinatorQueueFlushAckAndValidation() throws {
        let coord = PendingSystemActionCoordinator(maxQueued: 2)
        var delivered: [NativeSystemAction] = []
        var acks: [String: SystemActionAckResult] = [:]

        let intent1 = PendingAppIntent(id: "i-1", kind: .openSecretary, secretaryId: "default", createdAt: 1)
        let intent2 = PendingAppIntent(id: "i-2", kind: .newChat, createdAt: 2)
        let intent3 = PendingAppIntent(id: "i-3", kind: .openApprovals, createdAt: 3)

        // 冷启动入队：超过 maxQueued=2 时淘汰最老的 i-1 并触发其 ack 失败回调
        coord.enqueueIntent(intent1) { acks["i-1"] = $0 }
        coord.enqueueIntent(intent2) { acks["i-2"] = $0 }
        // 同 id 去重不重复入队
        coord.enqueueIntent(intent2)
        XCTAssertEqual(coord.pendingCount(), 2)

        coord.enqueueIntent(intent3) { acks["i-3"] = $0 }
        XCTAssertEqual(acks["i-1"], SystemActionAckResult(ok: false, error: "evicted"))
        XCTAssertEqual(coord.pendingCount(), 2)

        // 绑定投递处理器但尚未 markWebReady，不应提前刷出
        coord.setDeliveryHandler { delivered.append($0) }
        XCTAssertTrue(delivered.isEmpty)

        // markWebReady 后按 FIFO 顺序刷出
        coord.markWebReady()
        XCTAssertEqual(delivered.map(\.id), ["i-2", "i-3"])
        XCTAssertEqual(coord.pendingCount(), 0)

        // ack 只触发一次
        XCTAssertTrue(coord.acknowledge(id: "i-2", ok: true))
        XCTAssertEqual(acks["i-2"], SystemActionAckResult(ok: true))
        XCTAssertFalse(coord.acknowledge(id: "i-2", ok: false, error: "dup"))

        // 校验通知动作可执行守卫（无精确 actionId 不得放行审批/提问）
        XCTAssertTrue(
            NativeNotificationActionPayload(action: .allow, sessionId: "s1", kind: .approval, actionId: "apr-1").isExecutable
        )
        XCTAssertFalse(
            NativeNotificationActionPayload(action: .allow, sessionId: "s1", kind: .approval, actionId: nil).isExecutable
        )
        XCTAssertFalse(
            NativeNotificationActionPayload(action: .deny, sessionId: "s1", kind: .ask, actionId: "ask-1").isExecutable
        )
        XCTAssertTrue(
            NativeNotificationActionPayload(action: .reply, sessionId: "s1", kind: .ask, actionId: "ask-1", text: "选 A").isExecutable
        )
        XCTAssertFalse(
            NativeNotificationActionPayload(action: .reply, sessionId: "s1", kind: .ask, actionId: nil, text: "选 A").isExecutable
        )
        XCTAssertTrue(
            NativeNotificationActionPayload(action: .reply, sessionId: "s1", kind: .turnEnd, text: "继续").isExecutable
        )
        XCTAssertFalse(
            NativeNotificationActionPayload(action: .reply, sessionId: "s1", kind: .turnEnd, text: "   ").isExecutable
        )

        // Deep link 解析与 wire JSON 格式
        let parsed = PendingAppIntent.fromDeepLinkURL(URL(string: "enso://intent?kind=send-message&text=hello")!)
        XCTAssertEqual(parsed?.kind, .sendMessage)
        XCTAssertEqual(parsed?.text, "hello")
        XCTAssertNil(PendingAppIntent.fromDeepLinkURL(URL(string: "enso://intent?kind=send-message")!))

        let wire = try XCTUnwrap(NativeSystemAction.appIntent(intent2).wireJSONString())
        let wireObj = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(wire.utf8)) as? [String: Any])
        XCTAssertEqual(wireObj["type"] as? String, "app-intent")
        XCTAssertEqual(wireObj["intent"] as? String, "new-chat")
        XCTAssertEqual(wireObj["id"] as? String, "i-2")
    }

    func testTimedOutActionIsNeverDeliveredLater() {
        let coord = PendingSystemActionCoordinator()
        var delivered: [String] = []
        var acks: [SystemActionAckResult] = []
        coord.setDeliveryHandler { delivered.append($0.id) }
        coord.enqueueNotificationAction(
            NativeNotificationActionPayload(id: "allow-1", action: .allow, sessionId: "s1", kind: .approval, actionId: "apr-1")
        ) { acks.append($0) }

        // 超时后已告诉用户「未能允许」，页面随后就绪也不能再放行
        coord.acknowledge(id: "allow-1", ok: false, error: "timeout")
        coord.markWebReady()
        XCTAssertEqual(acks, [SystemActionAckResult(ok: false, error: "timeout")])
        XCTAssertEqual(delivered, [])
    }

    func testUnacknowledgedSharesAndIntentsAreRedeliveredAfterReloadButApprovalsAreNot() {
        let coord = PendingSystemActionCoordinator()
        var delivered: [String] = []
        coord.setDeliveryHandler { delivered.append($0.id) }
        coord.markWebReady()
        coord.enqueueIntent(PendingAppIntent(id: "done", kind: .newChat))
        coord.enqueueIntent(PendingAppIntent(id: "lost", kind: .openSecretary))
        coord.enqueueNotificationAction(
            NativeNotificationActionPayload(id: "allow-1", action: .allow, sessionId: "s1", kind: .approval, actionId: "apr-1")
        )
        coord.acknowledge(id: "done", ok: true)
        delivered.removeAll()

        coord.markWebUnloaded()
        coord.markWebReady()
        XCTAssertEqual(delivered, ["lost"])

        coord.acknowledge(id: "lost", ok: true)
        delivered.removeAll()
        coord.markWebUnloaded()
        coord.markWebReady()
        XCTAssertEqual(delivered, [])
    }

    func testOnlyInProcessShortcutMayAutoSend() throws {
        func wire(_ intent: PendingAppIntent) throws -> [String: Any] {
            let json = try XCTUnwrap(NativeSystemAction.appIntent(intent).wireJSONString())
            return try XCTUnwrap(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any])
        }
        let link = try XCTUnwrap(
            PendingAppIntent.fromDeepLinkURL(URL(string: "enso://intent?kind=send-message&text=hi&autoSend=true")!)
        )
        XCTAssertNil(try wire(link)["autoSend"])
        XCTAssertEqual(try wire(.shortcutMessage(text: "hi"))["autoSend"] as? Bool, true)
    }

    func testShareLoadBudgetRejectsOversizedFilesWithoutReadingThem() throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("enso-budget-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        func file(_ name: String, _ size: Int) throws -> URL {
            let url = dir.appendingPathComponent(name)
            try Data(repeating: 1, count: size).write(to: url)
            return url
        }

        let perFile = ShareLoadBudget(maxFileBytes: 10, maxTotalBytes: 100)
        XCTAssertEqual(perFile.load(try file("ok", 10))?.count, 10)
        XCTAssertFalse(perFile.exceeded)
        XCTAssertNil(perFile.load(try file("big", 11)))
        XCTAssertTrue(perFile.exceeded)

        let total = ShareLoadBudget(maxFileBytes: 10, maxTotalBytes: 15)
        XCTAssertNotNil(total.load(try file("a", 10)))
        XCTAssertNil(total.load(try file("b", 6)))
        XCTAssertTrue(total.exceeded)

        // 空文件或读不到的文件不算超限
        let empty = ShareLoadBudget(maxFileBytes: 10, maxTotalBytes: 15)
        XCTAssertNil(empty.load(try file("empty", 0)))
        XCTAssertNil(empty.load(dir.appendingPathComponent("missing")))
        XCTAssertFalse(empty.exceeded)
    }
}
