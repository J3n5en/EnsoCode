import CryptoKit
import Foundation
import Network

public struct LocalProxyAsset: Sendable {
    public let status: Int
    public let mime: String
    public let body: Data

    public init(status: Int, mime: String, body: Data) {
        self.status = status
        self.mime = mime
        self.body = body
    }
}

/// 仅绑定 127.0.0.1 的本机嵌入式 HTTP 服务：
/// 1. 托管打包进 iOS App Bundle 的 `packages/phone/dist` 静态文件（毫秒级冷启、零网络开销，
///    且赋予 WKWebView `http://127.0.0.1:<port>` 安全上下文，WebCrypto/Cache API/IndexedDB 全可用）；
/// 2. 将 `/desk/<pairId>/<version>/*` 与 `/desk/li/<pairId>/*` 请求缓存于本地磁盘，
///    未命中时通过回调向 JS 加密隧道拉取（在 WKWebView 缺少 Service Worker 时完整跑通 Desk 完整版）。
@available(iOS 16.0, macOS 13.0, *)
public final class LocalWebServer: @unchecked Sendable {
    public typealias DeskAssetFetcher = (_ deskPath: String, _ completion: @escaping (LocalProxyAsset) -> Void) -> Void

    private let webRoot: URL
    private let cacheRoot: URL
    private let maxCacheBytes: Int
    private let queue = DispatchQueue(label: "com.ensocode.localweb")
    private let cacheQueue = DispatchQueue(label: "com.ensocode.localweb.cache", qos: .utility)
    private let stateLock = NSLock()
    private var listener: NWListener?
    private var cancelGroup: DispatchGroup?
    private var assignedPort: UInt16 = 0
    private var running = false
    private var inFlightDeskFetches: [String: [(LocalProxyAsset) -> Void]] = [:]
    private var cacheWritesSincePrune = 0
    public var deskAssetFetcher: DeskAssetFetcher?
    public var shareInbox: ShareInboxStore?

    private static let keepAliveIdleTimeout: TimeInterval = 15.0
    private static let defaultMaxCacheBytes = 150 * 1024 * 1024
    private static let pruneEveryNWrites = 16

    public var port: UInt16 { assignedPort }
    public var baseURL: URL { URL(string: "http://127.0.0.1:\(assignedPort)/")! }
    public var isRunning: Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return running
    }

    public init(webRoot: URL, cacheRoot: URL, maxCacheBytes: Int = 150 * 1024 * 1024) {
        self.webRoot = webRoot
        self.cacheRoot = cacheRoot
        self.maxCacheBytes = max(0, maxCacheBytes)
        try? FileManager.default.createDirectory(at: cacheRoot, withIntermediateDirectories: true)
    }

    public func start(preferredPort: UInt16 = 0) throws -> UInt16 {
        do {
            return try bind(port: preferredPort)
        } catch {
            if preferredPort != 0 {
                return try bind(port: 0)
            }
            throw error
        }
    }

    /// iOS 长时间挂起后台后系统可能回收 NWListener 套接字；切回前台调用此方法确保原端口恢复监听。
    /// `forceRestart` 为 true 时无条件重建监听：iOS 挂起后 NWListener 可能处于假 ready/waiting，
    /// 仍报 `isRunning == true` 但已不再接受 127.0.0.1 建连，导致 iframe 重载卡死。
    @discardableResult
    public func ensureRunning(forceRestart: Bool = false) throws -> UInt16 {
        if !forceRestart, isRunning { return assignedPort }
        let targetPort = assignedPort
        stop()
        return try start(preferredPort: targetPort)
    }

    /// 回环 TCP 探活（带短超时）：确认当前监听套接字真正可接新连接，避免假活。
    public func probeListening(timeout: TimeInterval = 0.25) -> Bool {
        guard isRunning, assignedPort > 0, let nwPort = NWEndpoint.Port(rawValue: assignedPort) else {
            return false
        }
        let conn = NWConnection(host: .ipv4(.loopback), port: nwPort, using: .tcp)
        let sema = DispatchSemaphore(value: 0)
        let lock = NSLock()
        var settled = false
        var ok = false
        let finish: (Bool) -> Void = { value in
            lock.lock()
            let first = !settled
            settled = true
            if first { ok = value }
            lock.unlock()
            if first { sema.signal() }
        }
        conn.stateUpdateHandler = { state in
            switch state {
            case .ready:
                finish(true)
            case .failed, .cancelled:
                finish(false)
            default:
                break
            }
        }
        let probeQueue = DispatchQueue(label: "com.ensocode.localweb.probe")
        conn.start(queue: probeQueue)
        _ = sema.wait(timeout: .now() + timeout)
        conn.cancel()
        return ok
    }

    private func bind(port preferredPort: UInt16) throws -> UInt16 {
        let params = NWParameters.tcp
        params.allowLocalEndpointReuse = true
        params.requiredLocalEndpoint = NWEndpoint.hostPort(
            host: .ipv4(.loopback),
            port: preferredPort == 0 ? .any : NWEndpoint.Port(rawValue: preferredPort)!
        )
        let listener = try NWListener(using: params)
        self.listener = listener

        let ready = DispatchSemaphore(value: 0)
        let group = DispatchGroup()
        group.enter()
        var leftGroup = false
        self.cancelGroup = group
        var signaled = false
        var startError: Error?

        listener.stateUpdateHandler = { [weak self] state in
            guard let self else { return }
            switch state {
            case .ready:
                self.stateLock.lock()
                self.assignedPort = listener.port?.rawValue ?? 0
                self.running = true
                let shouldSignal = !signaled
                signaled = true
                self.stateLock.unlock()
                if shouldSignal { ready.signal() }
            case .waiting:
                self.stateLock.lock()
                self.running = false
                self.stateLock.unlock()
            case .failed(let err):
                self.stateLock.lock()
                self.running = false
                let shouldSignal = !signaled
                signaled = true
                if shouldSignal { startError = err }
                self.stateLock.unlock()
                if shouldSignal { ready.signal() }
            case .cancelled:
                self.stateLock.lock()
                self.running = false
                let shouldLeave = !leftGroup
                leftGroup = true
                self.stateLock.unlock()
                if shouldLeave { group.leave() }
            default:
                break
            }
        }
        listener.newConnectionHandler = { [weak self] conn in
            self?.handleConnection(conn)
        }
        listener.start(queue: queue)
        ready.wait()
        if let startError {
            listener.cancel()
            self.listener = nil
            throw startError
        }
        return assignedPort
    }

    public func stop() {
        stateLock.lock()
        running = false
        let current = listener
        let group = cancelGroup
        listener = nil
        cancelGroup = nil
        stateLock.unlock()
        current?.cancel()
        _ = group?.wait(timeout: .now() + .milliseconds(300))
    }

    private func handleConnection(_ conn: NWConnection) {
        conn.start(queue: queue)
        readRequest(from: conn, buffer: Data())
    }

    private func readRequest(from conn: NWConnection, buffer: Data) {
        // 先检查粘包缓冲区中是否已有完整请求头（HTTP/1.1 Keep-Alive 连续请求）
        if let headerRange = buffer.range(of: Data("\r\n\r\n".utf8)) {
            let headerData = buffer.subdata(in: 0..<headerRange.lowerBound)
            let leftover = buffer.subdata(in: headerRange.upperBound..<buffer.count)
            routeRequest(headerData: headerData, leftover: leftover, on: conn)
            return
        }
        let idleWork = DispatchWorkItem { [weak conn] in
            conn?.cancel()
        }
        queue.asyncAfter(deadline: .now() + Self.keepAliveIdleTimeout, execute: idleWork)
        conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, isComplete, error in
            idleWork.cancel()
            guard let self else { return }
            if error != nil {
                conn.cancel()
                return
            }
            var next = buffer
            if let data { next.append(data) }
            if let headerRange = next.range(of: Data("\r\n\r\n".utf8)) {
                let headerData = next.subdata(in: 0..<headerRange.lowerBound)
                let leftover = next.subdata(in: headerRange.upperBound..<next.count)
                self.routeRequest(headerData: headerData, leftover: leftover, on: conn)
                return
            }
            if isComplete || next.count > 65536 {
                conn.cancel()
                return
            }
            self.readRequest(from: conn, buffer: next)
        }
    }

    private static func wantsKeepAlive(headerLines: [Substring], httpVersion: Substring) -> Bool {
        for line in headerLines.dropFirst() {
            guard let colon = line.firstIndex(of: ":") else { continue }
            let name = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
            if name == "connection" {
                let val = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces).lowercased()
                if val.contains("close") { return false }
                if val.contains("keep-alive") { return true }
            }
        }
        return httpVersion != "HTTP/1.0"
    }

    private func routeRequest(headerData: Data, leftover: Data, on conn: NWConnection) {
        guard let headerText = String(data: headerData, encoding: .utf8) else {
            sendResponse(status: 400, mime: "text/plain", body: Data("bad request".utf8), keepAlive: false, leftover: Data(), on: conn)
            return
        }
        let lines = headerText.split(separator: "\r\n", omittingEmptySubsequences: false)
        guard let firstLine = lines.first else {
            sendResponse(status: 400, mime: "text/plain", body: Data("bad request".utf8), keepAlive: false, leftover: Data(), on: conn)
            return
        }
        let parts = firstLine.split(separator: " ")
        guard parts.count >= 2 else {
            sendResponse(status: 400, mime: "text/plain", body: Data("bad request".utf8), keepAlive: false, leftover: Data(), on: conn)
            return
        }
        let method = String(parts[0])
        let rawTarget = String(parts[1])
        let httpVersion = parts.count >= 3 ? parts[2] : Substring("HTTP/1.1")
        let keepAlive = Self.wantsKeepAlive(headerLines: lines, httpVersion: httpVersion)
        let pathOnly = rawTarget.split(separator: "?", maxSplits: 1).first.map(String.init) ?? "/"

        if method != "GET" && method != "HEAD" {
            sendResponse(status: 405, mime: "text/plain", body: Data("method not allowed".utf8), keepAlive: false, leftover: Data(), on: conn)
            return
        }

        // 1. 拦截 /__enso-share/<itemId>/<fileName>：本地回环读取 Share Extension 附件
        if pathOnly.hasPrefix(ShareInboxStore.localRoutePrefix) {
            handleShareInboxAsset(
                pathOnly: pathOnly,
                headOnly: method == "HEAD",
                keepAlive: keepAlive,
                leftover: leftover,
                on: conn
            )
            return
        }

        // 2. 拦截 /desk/li/<pairId>/<encoded> 与 /desk/r/<pairId>/<version>/<rest>（保留原始百分号编码以对齐 sw.js）
        if let deskTunnelPath = Self.extractDeskTunnelPath(from: pathOnly) {
            handleDeskProxy(
                rawPath: pathOnly,
                tunnelPath: deskTunnelPath,
                headOnly: method == "HEAD",
                keepAlive: keepAlive,
                leftover: leftover,
                on: conn
            )
            return
        }

        // 3. 其余路径直接读 App Bundle 内的 phone dist 静态文件
        let decodedPath = pathOnly.removingPercentEncoding ?? pathOnly
        serveStatic(path: decodedPath, headOnly: method == "HEAD", keepAlive: keepAlive, leftover: leftover, on: conn)
    }

    private func handleShareInboxAsset(
        pathOnly: String,
        headOnly: Bool,
        keepAlive: Bool,
        leftover: Data,
        on conn: NWConnection
    ) {
        guard let inbox = shareInbox,
              let parsed = ShareInboxStore.parseLocalAssetPath(pathOnly),
              let data = inbox.loadAttachmentData(itemId: parsed.itemId, fileName: parsed.fileName)
        else {
            sendResponse(
                status: 404,
                mime: "text/plain",
                body: Data("not found".utf8),
                cacheControl: "no-store",
                keepAlive: keepAlive,
                leftover: leftover,
                on: conn
            )
            return
        }
        let manifestMime = inbox.load(id: parsed.itemId)?
            .attachments.first(where: { $0.fileName == parsed.fileName })?.mimeType
        let mime = manifestMime ?? Self.mimeType(for: (parsed.fileName as NSString).pathExtension)
        sendResponse(
            status: 200,
            mime: mime,
            body: headOnly ? Data() : data,
            contentLengthOverride: data.count,
            cacheControl: "no-store",
            keepAlive: keepAlive,
            leftover: leftover,
            on: conn
        )
    }

    /// 把浏览器请求的 `/desk/...` URL 转换为与 `packages/phone/public/sw.js` 完全一致的隧道资源路径：
    /// - `/desk/li/<pairId>/<rest>` -> `li/<rest>`
    /// - `/desk/r/<pairId>/<version>/<rest>` -> `r/<rest>`（保留 index.html 回退）
    /// - `/desk` 或 `/desk.html` 本身属于壳页，返回 nil 走静态文件。
    public static func extractDeskTunnelPath(from path: String) -> String? {
        let trimmed = path.hasPrefix("/") ? String(path.dropFirst()) : path
        guard trimmed.hasPrefix("desk/") else { return nil }
        let sub = String(trimmed.dropFirst("desk/".count))
        if sub.hasPrefix("li/") {
            let parts = sub.split(separator: "/", maxSplits: 2, omittingEmptySubsequences: false)
            guard parts.count == 3, !parts[1].isEmpty, !parts[2].isEmpty else { return nil }
            return "li/\(parts[2])"
        }
        if sub.hasPrefix("r/") {
            let parts = sub.split(separator: "/", maxSplits: 3, omittingEmptySubsequences: false)
            guard parts.count == 4, !parts[1].isEmpty, !parts[2].isEmpty else { return nil }
            let rest = parts[3].isEmpty ? "index.html" : String(parts[3])
            return "r/\(rest)"
        }
        return nil
    }

    /// 与 `sw.js` `FINGERPRINTED` 同口径：识别 `r/assets/<name>-<hash8+>.<ext>`，
    /// 桌面升级换构建号后直接跨版本复用内容未变的静态大文件（字体/语法包/Mermaid 等）。
    public static func extractFingerprintedAssetKey(from tunnelPath: String) -> String? {
        guard tunnelPath.hasPrefix("r/assets/") else { return nil }
        let file = String(tunnelPath.dropFirst("r/assets/".count))
        guard !file.isEmpty, !file.contains("/"), !file.contains("..") else { return nil }
        guard let dot = file.lastIndex(of: ".") else { return nil }
        let ext = file[file.index(after: dot)...]
        guard !ext.isEmpty, ext.allSatisfy({ $0.isASCII && ($0.isLowercase || $0.isNumber) }) else { return nil }
        let stem = file[..<dot]
        guard let dash = stem.lastIndex(of: "-") else { return nil }
        let hash = stem[stem.index(after: dash)...]
        guard hash.count >= 8, hash.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "_" || $0 == "-") }) else {
            return nil
        }
        return "fp/assets/\(file)"
    }

    private func loadCachedAsset(for key: String) -> (Data, String)? {
        let dataURL = cacheURL(for: key)
        let metaURL = dataURL.appendingPathExtension("mime")
        guard let cachedData = try? Data(contentsOf: dataURL),
              let cachedMime = try? String(contentsOf: metaURL, encoding: .utf8)
        else { return nil }
        // 更新访问/修改时间戳用于 LRU 淘汰
        let now = Date()
        try? FileManager.default.setAttributes([.modificationDate: now], ofItemAtPath: dataURL.path)
        return (cachedData, cachedMime.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    private func handleDeskProxy(
        rawPath: String,
        tunnelPath: String,
        headOnly: Bool,
        keepAlive: Bool,
        leftover: Data,
        on conn: NWConnection
    ) {
        // 安全校验：禁止目录穿越
        let decoded = rawPath.removingPercentEncoding ?? rawPath
        guard !rawPath.contains(".."), !decoded.contains("..") else {
            sendResponse(status: 400, mime: "text/plain", body: Data("invalid path".utf8), keepAlive: false, leftover: Data(), on: conn)
            return
        }
        let fpKey = Self.extractFingerprintedAssetKey(from: tunnelPath)
        if let (cachedData, cachedMime) = loadCachedAsset(for: rawPath)
            ?? fpKey.flatMap({ loadCachedAsset(for: $0) })
        {
            sendResponse(
                status: 200,
                mime: cachedMime,
                body: headOnly ? Data() : cachedData,
                contentLengthOverride: cachedData.count,
                cacheControl: "public, max-age=31536000, immutable",
                keepAlive: keepAlive,
                leftover: leftover,
                on: conn
            )
            return
        }

        guard let fetcher = deskAssetFetcher else {
            sendResponse(status: 503, mime: "text/plain", body: Data("desk tunnel not ready".utf8), keepAlive: false, leftover: Data(), on: conn)
            return
        }

        let deliver: (LocalProxyAsset) -> Void = { [weak self] asset in
            guard let self else { return }
            self.sendResponse(
                status: asset.status,
                mime: asset.mime,
                body: headOnly ? Data() : asset.body,
                contentLengthOverride: asset.body.count,
                cacheControl: asset.status == 200 ? "public, max-age=31536000, immutable" : "no-store",
                keepAlive: keepAlive && asset.status < 500,
                leftover: leftover,
                on: conn
            )
        }

        // 同路径并发请求去重（例如 modulepreload 与 import 同时触发）
        let dedupeKey = fpKey ?? rawPath
        if var waiters = inFlightDeskFetches[dedupeKey] {
            waiters.append(deliver)
            inFlightDeskFetches[dedupeKey] = waiters
            return
        }
        inFlightDeskFetches[dedupeKey] = [deliver]

        fetcher(tunnelPath) { [weak self] asset in
            guard let self else { return }
            self.queue.async {
                if asset.status == 200 && !asset.body.isEmpty {
                    let cacheFile = self.cacheURL(for: rawPath)
                    self.saveCache(
                        data: asset.body,
                        mime: asset.mime,
                        dataURL: cacheFile,
                        metaURL: cacheFile.appendingPathExtension("mime")
                    )
                    if let fpKey {
                        let fpFile = self.cacheURL(for: fpKey)
                        self.saveCache(
                            data: asset.body,
                            mime: asset.mime,
                            dataURL: fpFile,
                            metaURL: fpFile.appendingPathExtension("mime")
                        )
                    }
                    self.maybeScheduleCachePrune()
                }
                let waiters = self.inFlightDeskFetches.removeValue(forKey: dedupeKey) ?? []
                for cb in waiters {
                    cb(asset)
                }
            }
        }
    }

    private func cacheURL(for rawPath: String) -> URL {
        let digest = SHA256.hash(data: Data(rawPath.utf8))
        let hex = digest.map { String(format: "%02x", $0) }.joined()
        return cacheRoot.appendingPathComponent(hex)
    }

    private func saveCache(data: Data, mime: String, dataURL: URL, metaURL: URL) {
        try? data.write(to: dataURL, options: .atomic)
        try? mime.data(using: .utf8)?.write(to: metaURL, options: .atomic)
    }

    private func maybeScheduleCachePrune() {
        guard maxCacheBytes > 0 else { return }
        cacheWritesSincePrune += 1
        if cacheWritesSincePrune < Self.pruneEveryNWrites { return }
        cacheWritesSincePrune = 0
        cacheQueue.async { [weak self] in
            self?.pruneCacheSync()
        }
    }

    /// 按修改时间 LRU 淘汰超出 `maxCacheBytes` 配额的旧缓存项（含配对 `.mime` 文件）。
    public func pruneCacheSync() {
        guard maxCacheBytes > 0 else { return }
        let fm = FileManager.default
        let keys: [URLResourceKey] = [.fileSizeKey, .contentModificationDateKey, .isRegularFileKey]
        guard let urls = try? fm.contentsOfDirectory(
            at: cacheRoot,
            includingPropertiesForKeys: keys,
            options: [.skipsHiddenFiles]
        ) else { return }

        struct Entry {
            let url: URL
            let size: Int
            let mtime: Date
        }
        var entries: [Entry] = []
        var total = 0
        for url in urls {
            if url.pathExtension == "mime" { continue }
            guard let vals = try? url.resourceValues(forKeys: Set(keys)),
                  vals.isRegularFile == true
            else { continue }
            let size = vals.fileSize ?? 0
            total += size
            entries.append(Entry(url: url, size: size, mtime: vals.contentModificationDate ?? .distantPast))
        }
        guard total > maxCacheBytes else { return }
        entries.sort { $0.mtime < $1.mtime }
        for entry in entries {
            if total <= maxCacheBytes { break }
            try? fm.removeItem(at: entry.url)
            try? fm.removeItem(at: entry.url.appendingPathExtension("mime"))
            total -= entry.size
        }
    }

    private func serveStatic(path: String, headOnly: Bool, keepAlive: Bool, leftover: Data, on conn: NWConnection) {
        var rel = path.hasPrefix("/") ? String(path.dropFirst()) : path
        if rel.isEmpty { rel = "index.html" }
        if rel.contains("..") {
            sendResponse(status: 400, mime: "text/plain", body: Data("bad path".utf8), keepAlive: false, leftover: Data(), on: conn)
            return
        }
        var candidate = webRoot.appendingPathComponent(rel)
        let fm = FileManager.default
        if !fm.fileExists(atPath: candidate.path) {
            if !rel.contains(".") || rel == "desk.html" {
                candidate = webRoot.appendingPathComponent("index.html")
            } else {
                sendResponse(status: 404, mime: "text/plain", body: Data("not found".utf8), keepAlive: keepAlive, leftover: leftover, on: conn)
                return
            }
        }
        guard let data = try? Data(contentsOf: candidate) else {
            sendResponse(status: 404, mime: "text/plain", body: Data("not found".utf8), keepAlive: keepAlive, leftover: leftover, on: conn)
            return
        }
        let mime = Self.mimeType(for: candidate.pathExtension)
        let cc = rel.hasPrefix("assets/") ? "public, max-age=31536000, immutable" : "no-cache"
        sendResponse(
            status: 200,
            mime: mime,
            body: headOnly ? Data() : data,
            contentLengthOverride: data.count,
            cacheControl: cc,
            keepAlive: keepAlive,
            leftover: leftover,
            on: conn
        )
    }

    private func sendResponse(
        status: Int,
        mime: String,
        body: Data,
        contentLengthOverride: Int? = nil,
        cacheControl: String = "no-cache",
        keepAlive: Bool,
        leftover: Data,
        on conn: NWConnection
    ) {
        let reason: String
        switch status {
        case 200: reason = "OK"
        case 400: reason = "Bad Request"
        case 404: reason = "Not Found"
        case 405: reason = "Method Not Allowed"
        case 502: reason = "Bad Gateway"
        case 503: reason = "Service Unavailable"
        case 504: reason = "Gateway Timeout"
        default: reason = "Error"
        }
        let contentLength = contentLengthOverride ?? body.count
        let connHeader = keepAlive ? "keep-alive\r\nKeep-Alive: timeout=15" : "close"
        let header =
            "HTTP/1.1 \(status) \(reason)\r\n" +
            "Content-Type: \(mime)\r\n" +
            "Content-Length: \(contentLength)\r\n" +
            "Cache-Control: \(cacheControl)\r\n" +
            "Connection: \(connHeader)\r\n\r\n"
        var out = Data(header.utf8)
        out.append(body)
        conn.send(content: out, completion: .contentProcessed { [weak self] error in
            guard let self, error == nil, keepAlive else {
                conn.cancel()
                return
            }
            self.readRequest(from: conn, buffer: leftover)
        })
    }

    public static func mimeType(for ext: String) -> String {
        switch ext.lowercased() {
        case "html", "htm": return "text/html; charset=utf-8"
        case "js", "mjs": return "application/javascript; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        case "json": return "application/json; charset=utf-8"
        case "webmanifest": return "application/manifest+json; charset=utf-8"
        case "svg": return "image/svg+xml"
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "webp": return "image/webp"
        case "gif": return "image/gif"
        case "woff2": return "font/woff2"
        case "wasm": return "application/wasm"
        default: return "application/octet-stream"
        }
    }
}
