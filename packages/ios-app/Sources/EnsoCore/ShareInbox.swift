import Foundation

public enum ShareInboxError: Error, Equatable, Sendable {
    case containerUnavailable
    case invalidItemId
    case emptyPayload
    case tooManyAttachments(Int)
    case fileTooLarge(Int)
    case totalSizeExceeded(Int)
}

public struct ShareInboxFileInput: Equatable, Sendable {
    public let fileName: String
    public let mimeType: String
    public let data: Data

    public init(fileName: String, mimeType: String, data: Data) {
        self.fileName = fileName
        self.mimeType = mimeType
        self.data = data
    }
}

public struct ShareInboxAttachment: Codable, Equatable, Sendable {
    public let id: String
    public let fileName: String
    public let mimeType: String
    public let byteSize: Int
    public let isImage: Bool

    public init(
        id: String,
        fileName: String,
        mimeType: String,
        byteSize: Int,
        isImage: Bool
    ) {
        self.id = id
        self.fileName = fileName
        self.mimeType = mimeType
        self.byteSize = byteSize
        self.isImage = isImage
    }
}

public struct ShareInboxItem: Codable, Equatable, Sendable {
    public let id: String
    public let text: String?
    public let urls: [String]
    public let attachments: [ShareInboxAttachment]
    public let createdAt: Double

    public init(
        id: String,
        text: String?,
        urls: [String],
        attachments: [ShareInboxAttachment],
        createdAt: Double
    ) {
        self.id = id
        self.text = text
        self.urls = urls
        self.attachments = attachments
        self.createdAt = createdAt
    }
}

/// 分享扩展读文件前的体积把关：扩展进程内存上限很低，超限文件必须在读进内存之前拒掉。
public final class ShareLoadBudget: @unchecked Sendable {
    private let lock = NSLock()
    private let maxFileBytes: Int
    private var remainingBytes: Int
    private var didExceed = false

    public init(
        maxFileBytes: Int = ShareInboxStore.maxAttachmentBytes,
        maxTotalBytes: Int = ShareInboxStore.maxTotalBytes
    ) {
        self.maxFileBytes = maxFileBytes
        self.remainingBytes = maxTotalBytes
    }

    public var exceeded: Bool {
        lock.lock()
        defer { lock.unlock() }
        return didExceed
    }

    public func load(_ url: URL) -> Data? {
        guard let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size > 0 else {
            return nil
        }
        lock.lock()
        let fits = size <= maxFileBytes && size <= remainingBytes
        if fits { remainingBytes -= size } else { didExceed = true }
        lock.unlock()
        return fits ? try? Data(contentsOf: url) : nil
    }
}

/// Share Extension 与主 App 共享的 App Group 收件箱（`<AppGroup>/ShareInbox/<id>/`）。
public final class ShareInboxStore: @unchecked Sendable {
    public static let appGroupId = SharedWidgetStore.appGroupId
    public static let directoryName = "ShareInbox"
    public static let manifestFileName = "manifest.json"
    public static let filesDirectoryName = "files"
    public static let localRoutePrefix = "/__enso-share/"

    public static let maxTextBytes = 256 * 1024
    public static let maxUrls = 10
    public static let maxAttachments = 10
    public static let maxAttachmentBytes = 20 * 1024 * 1024
    public static let maxTotalBytes = 32 * 1024 * 1024
    public static let maxItems = 12
    public static let defaultStaleAge: TimeInterval = 24 * 3600

    public static let shared = ShareInboxStore()

    private let directoryOverride: URL?
    private let fileManager: FileManager
    private let maxAttachmentBytesLimit: Int
    private let maxTotalBytesLimit: Int
    private let maxItemsLimit: Int

    public init(
        directory: URL? = nil,
        fileManager: FileManager = .default,
        maxAttachmentBytes: Int = ShareInboxStore.maxAttachmentBytes,
        maxTotalBytes: Int = ShareInboxStore.maxTotalBytes,
        maxItems: Int = ShareInboxStore.maxItems
    ) {
        self.directoryOverride = directory
        self.fileManager = fileManager
        self.maxAttachmentBytesLimit = max(1, maxAttachmentBytes)
        self.maxTotalBytesLimit = max(1, maxTotalBytes)
        self.maxItemsLimit = max(1, maxItems)
    }

    public func rootDirectoryURL() -> URL? {
        if let dir = directoryOverride {
            return dir.appendingPathComponent(Self.directoryName, isDirectory: true)
        }
        return fileManager.containerURL(forSecurityApplicationGroupIdentifier: Self.appGroupId)?
            .appendingPathComponent(Self.directoryName, isDirectory: true)
    }

    public static func isValidItemId(_ id: String) -> Bool {
        guard !id.isEmpty, id.count <= 64 else { return false }
        return id.unicodeScalars.allSatisfy { s in
            let v = s.value
            return (v >= 48 && v <= 57) // 0-9
                || (v >= 65 && v <= 90) // A-Z
                || (v >= 97 && v <= 122) // a-z
                || v == 45 || v == 95 // - _
        }
    }

    public static func isValidFileName(_ fileName: String) -> Bool {
        guard !fileName.isEmpty, fileName.count <= 128 else { return false }
        guard !fileName.hasPrefix("."), !fileName.contains(".."),
              !fileName.contains("/"), !fileName.contains("\\")
        else { return false }
        return fileName.unicodeScalars.allSatisfy { s in
            let v = s.value
            return (v >= 48 && v <= 57)
                || (v >= 65 && v <= 90)
                || (v >= 97 && v <= 122)
                || v == 45 || v == 46 || v == 95
        }
    }

    public static func isImageMimeType(_ mimeType: String) -> Bool {
        mimeType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().hasPrefix("image/")
    }

    public static func deepLinkURL(itemId: String) -> URL {
        var comps = URLComponents()
        comps.scheme = "enso"
        comps.host = "share"
        comps.queryItems = [URLQueryItem(name: "id", value: itemId)]
        return comps.url ?? URL(string: "enso://share")!
    }

    public static func parseShareId(from url: URL) -> String? {
        guard url.scheme?.lowercased() == "enso",
              url.host?.lowercased() == "share",
              let comps = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let raw = comps.queryItems?.first(where: { $0.name == "id" })?.value,
              isValidItemId(raw)
        else { return nil }
        return raw
    }

    public static func localAssetPath(itemId: String, fileName: String) -> String {
        "\(localRoutePrefix)\(itemId)/\(fileName)"
    }

    public static func parseLocalAssetPath(_ path: String) -> (itemId: String, fileName: String)? {
        guard path.hasPrefix(localRoutePrefix) else { return nil }
        let rest = String(path.dropFirst(localRoutePrefix.count))
        let parts = rest.split(separator: "/", omittingEmptySubsequences: false)
        guard parts.count == 2 else { return nil }
        let itemId = String(parts[0])
        let rawFile = String(parts[1])
        let fileName = rawFile.removingPercentEncoding ?? rawFile
        guard isValidItemId(itemId), isValidFileName(fileName) else { return nil }
        return (itemId, fileName)
    }

    public static func sanitizeFileName(_ raw: String, fallbackIndex: Int, mimeType: String) -> String {
        let base = (raw as NSString).lastPathComponent
        var ext = (base as NSString).pathExtension.lowercased()
            .filter { $0.isASCII && ($0.isLetter || $0.isNumber) }
        if ext.count > 10 { ext = String(ext.prefix(10)) }
        if ext.isEmpty {
            ext = defaultExtension(for: mimeType)
        }
        let stemRaw = (base as NSString).deletingPathExtension
        let stemChars = stemRaw.unicodeScalars.map { s -> Character in
            let v = s.value
            if (v >= 48 && v <= 57) || (v >= 65 && v <= 90) || (v >= 97 && v <= 122) || v == 45 || v == 95 {
                return Character(s)
            }
            return "_"
        }
        var stem = String(stemChars).trimmingCharacters(in: CharacterSet(charactersIn: "._-"))
        if stem.isEmpty {
            stem = isImageMimeType(mimeType) ? "image-\(fallbackIndex)" : "file-\(fallbackIndex)"
        }
        if stem.count > 80 {
            stem = String(stem.prefix(80))
        }
        let candidate = ext.isEmpty ? stem : "\(stem).\(ext)"
        return isValidFileName(candidate) ? candidate : "file-\(fallbackIndex).bin"
    }

    private static func defaultExtension(for mimeType: String) -> String {
        switch mimeType.lowercased() {
        case "image/png": return "png"
        case "image/jpeg", "image/jpg": return "jpg"
        case "image/webp": return "webp"
        case "image/gif": return "gif"
        case "image/heic": return "heic"
        case "application/pdf": return "pdf"
        case "text/plain": return "txt"
        case "text/markdown": return "md"
        case "application/json": return "json"
        default: return "bin"
        }
    }

    private static func truncateUTF8(_ text: String, maxBytes: Int) -> String {
        let data = Data(text.utf8)
        guard data.count > maxBytes else { return text }
        var end = maxBytes
        while end > 0 && (data[end] & 0xC0) == 0x80 {
            end -= 1
        }
        return String(decoding: data.prefix(end), as: UTF8.self)
    }

    public func save(
        text: String? = nil,
        urls: [String] = [],
        files: [ShareInboxFileInput] = [],
        id: String = UUID().uuidString.lowercased(),
        now: Date = Date()
    ) throws -> ShareInboxItem {
        guard Self.isValidItemId(id) else { throw ShareInboxError.invalidItemId }
        guard let root = rootDirectoryURL() else { throw ShareInboxError.containerUnavailable }

        pruneStale(now: now)

        if files.count > Self.maxAttachments {
            throw ShareInboxError.tooManyAttachments(files.count)
        }

        let cleanText: String? = {
            guard let raw = text?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
                return nil
            }
            return Self.truncateUTF8(raw, maxBytes: Self.maxTextBytes)
        }()

        var seenUrls = Set<String>()
        var cleanUrls: [String] = []
        for raw in urls {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, !seenUrls.contains(trimmed) else { continue }
            seenUrls.insert(trimmed)
            cleanUrls.append(trimmed)
            if cleanUrls.count >= Self.maxUrls { break }
        }

        var totalBytes = (cleanText?.utf8.count ?? 0) + cleanUrls.reduce(0) { $0 + $1.utf8.count }
        for file in files {
            if file.data.count > maxAttachmentBytesLimit {
                throw ShareInboxError.fileTooLarge(file.data.count)
            }
            totalBytes += file.data.count
            if totalBytes > maxTotalBytesLimit {
                throw ShareInboxError.totalSizeExceeded(totalBytes)
            }
        }

        if cleanText == nil && cleanUrls.isEmpty && files.isEmpty {
            throw ShareInboxError.emptyPayload
        }

        let itemDir = root.appendingPathComponent(id, isDirectory: true)
        let filesDir = itemDir.appendingPathComponent(Self.filesDirectoryName, isDirectory: true)
        try fileManager.createDirectory(at: filesDir, withIntermediateDirectories: true)

        var usedNames = Set<String>()
        var savedAttachments: [ShareInboxAttachment] = []
        for (idx, file) in files.enumerated() {
            let mime = file.mimeType.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                ? "application/octet-stream"
                : file.mimeType.trimmingCharacters(in: .whitespacesAndNewlines)
            var safeName = Self.sanitizeFileName(file.fileName, fallbackIndex: idx + 1, mimeType: mime)
            if usedNames.contains(safeName) {
                let stem = (safeName as NSString).deletingPathExtension
                let ext = (safeName as NSString).pathExtension
                var suffix = 2
                while usedNames.contains(safeName) {
                    safeName = ext.isEmpty ? "\(stem)-\(suffix)" : "\(stem)-\(suffix).\(ext)"
                    suffix += 1
                }
            }
            usedNames.insert(safeName)
            let dest = filesDir.appendingPathComponent(safeName)
            try file.data.write(to: dest, options: .atomic)
            savedAttachments.append(
                ShareInboxAttachment(
                    id: "att-\(idx + 1)",
                    fileName: safeName,
                    mimeType: mime,
                    byteSize: file.data.count,
                    isImage: Self.isImageMimeType(mime)
                )
            )
        }

        let item = ShareInboxItem(
            id: id,
            text: cleanText,
            urls: cleanUrls,
            attachments: savedAttachments,
            createdAt: now.timeIntervalSince1970 * 1000
        )
        let manifestData = try JSONEncoder().encode(item)
        try manifestData.write(
            to: itemDir.appendingPathComponent(Self.manifestFileName),
            options: .atomic
        )
        try? fileManager.setAttributes([.modificationDate: now], ofItemAtPath: itemDir.path)

        enforceItemCap(in: root)
        return item
    }

    public func load(id: String) -> ShareInboxItem? {
        guard Self.isValidItemId(id), let root = rootDirectoryURL() else { return nil }
        let manifestURL = root
            .appendingPathComponent(id, isDirectory: true)
            .appendingPathComponent(Self.manifestFileName)
        guard let data = try? Data(contentsOf: manifestURL) else { return nil }
        return try? JSONDecoder().decode(ShareInboxItem.self, from: data)
    }

    public func attachmentURL(itemId: String, fileName: String) -> URL? {
        guard Self.isValidItemId(itemId),
              Self.isValidFileName(fileName),
              let root = rootDirectoryURL()
        else { return nil }
        return root
            .appendingPathComponent(itemId, isDirectory: true)
            .appendingPathComponent(Self.filesDirectoryName, isDirectory: true)
            .appendingPathComponent(fileName)
    }

    public func loadAttachmentData(itemId: String, fileName: String) -> Data? {
        guard let url = attachmentURL(itemId: itemId, fileName: fileName) else { return nil }
        return try? Data(contentsOf: url)
    }

    public func remove(id: String) {
        guard Self.isValidItemId(id), let root = rootDirectoryURL() else { return }
        let itemDir = root.appendingPathComponent(id, isDirectory: true)
        try? fileManager.removeItem(at: itemDir)
    }

    public func listItemIds() -> [String] {
        guard let root = rootDirectoryURL(),
              let entries = try? fileManager.contentsOfDirectory(
                  at: root,
                  includingPropertiesForKeys: nil,
                  options: [.skipsHiddenFiles]
              )
        else { return [] }
        return entries.map(\.lastPathComponent).filter { Self.isValidItemId($0) }.sorted()
    }

    public func pruneStale(now: Date = Date(), maxAge: TimeInterval = defaultStaleAge) {
        guard let root = rootDirectoryURL(),
              let entries = try? fileManager.contentsOfDirectory(
                  at: root,
                  includingPropertiesForKeys: [.contentModificationDateKey],
                  options: [.skipsHiddenFiles]
              )
        else { return }
        let cutoffMs = (now.timeIntervalSince1970 - maxAge) * 1000
        for dir in entries {
            let id = dir.lastPathComponent
            if let item = load(id: id) {
                if item.createdAt < cutoffMs {
                    try? fileManager.removeItem(at: dir)
                }
                continue
            }
            let mtime = (try? dir.resourceValues(forKeys: [.contentModificationDateKey]))?
                .contentModificationDate ?? .distantPast
            if now.timeIntervalSince(mtime) > maxAge {
                try? fileManager.removeItem(at: dir)
            }
        }
    }

    private func enforceItemCap(in root: URL) {
        guard let entries = try? fileManager.contentsOfDirectory(
            at: root,
            includingPropertiesForKeys: [.contentModificationDateKey],
            options: [.skipsHiddenFiles]
        ), entries.count > maxItemsLimit else { return }
        let sorted = entries.sorted { a, b in
            let tsA = load(id: a.lastPathComponent)?.createdAt
                ?? ((try? a.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate?.timeIntervalSince1970) ?? 0) * 1000
            let tsB = load(id: b.lastPathComponent)?.createdAt
                ?? ((try? b.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate?.timeIntervalSince1970) ?? 0) * 1000
            return tsA < tsB
        }
        let excess = sorted.count - maxItemsLimit
        for dir in sorted.prefix(excess) {
            try? fileManager.removeItem(at: dir)
        }
    }
}
