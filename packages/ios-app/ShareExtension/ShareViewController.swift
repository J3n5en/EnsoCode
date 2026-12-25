import EnsoCore
import Foundation
import UIKit
import UniformTypeIdentifiers

/// iOS Share Extension：接收文本、网页链接、图片与文件，写入共享 App Group `ShareInbox`，
/// 再通过 `enso://share?id=<id>` 拉起主 App 投递至当前会话输入框或秘书。
final class ShareViewController: UIViewController {
    private let statusLabel = UILabel()
    private let spinner = UIActivityIndicatorView(style: .medium)
    private let closeButton = UIButton(type: .system)
    private var didStart = false
    private let loadBudget = ShareLoadBudget()

    override func viewDidLoad() {
        super.viewDidLoad()
        setupUI()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        guard !didStart else { return }
        didStart = true
        Task { @MainActor [weak self] in
            await self?.processSharedItems()
        }
    }

    private func setupUI() {
        view.backgroundColor = UIColor.black.withAlphaComponent(0.35)

        let card = UIView()
        card.backgroundColor = .secondarySystemBackground
        card.layer.cornerRadius = 16
        card.translatesAutoresizingMaskIntoConstraints = false

        spinner.translatesAutoresizingMaskIntoConstraints = false
        spinner.startAnimating()

        statusLabel.text = "正在发送到 EnsoCode…"
        statusLabel.font = .preferredFont(forTextStyle: .callout)
        statusLabel.textColor = .label
        statusLabel.numberOfLines = 3
        statusLabel.textAlignment = .center
        statusLabel.translatesAutoresizingMaskIntoConstraints = false

        closeButton.setTitle("关闭", for: .normal)
        closeButton.isHidden = true
        closeButton.translatesAutoresizingMaskIntoConstraints = false
        closeButton.addTarget(self, action: #selector(dismissExtension), for: .touchUpInside)

        let stack = UIStackView(arrangedSubviews: [spinner, statusLabel, closeButton])
        stack.axis = .vertical
        stack.alignment = .center
        stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false

        card.addSubview(stack)
        view.addSubview(card)

        NSLayoutConstraint.activate([
            card.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            card.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            card.widthAnchor.constraint(lessThanOrEqualToConstant: 280),
            card.leadingAnchor.constraint(greaterThanOrEqualTo: view.leadingAnchor, constant: 24),
            card.trailingAnchor.constraint(lessThanOrEqualTo: view.trailingAnchor, constant: -24),
            stack.topAnchor.constraint(equalTo: card.topAnchor, constant: 20),
            stack.bottomAnchor.constraint(equalTo: card.bottomAnchor, constant: -20),
            stack.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 20),
            stack.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -20),
        ])
    }

    @objc private func dismissExtension() {
        extensionContext?.completeRequest(returningItems: nil)
    }

    @MainActor
    private func showFailure(_ message: String) {
        spinner.stopAnimating()
        spinner.isHidden = true
        statusLabel.text = message
        closeButton.isHidden = false
    }

    @MainActor
    private func processSharedItems() async {
        let items = (extensionContext?.inputItems as? [NSExtensionItem]) ?? []
        var texts: [String] = []
        var urls: [String] = []
        var files: [ShareInboxFileInput] = []

        for item in items {
            if let attr = item.attributedContentText?.string.trimmingCharacters(in: .whitespacesAndNewlines),
               !attr.isEmpty
            {
                texts.append(attr)
            }
            for provider in item.attachments ?? [] {
                if files.count >= ShareInboxStore.maxAttachments || loadBudget.exceeded { break }
                if let extracted = await extractAttachment(from: provider, index: files.count + 1) {
                    switch extracted {
                    case .text(let value):
                        if !value.isEmpty { texts.append(value) }
                    case .url(let value):
                        if !value.isEmpty { urls.append(value) }
                    case .file(let file):
                        files.append(file)
                    }
                }
            }
        }

        if loadBudget.exceeded {
            showFailure(Self.tooLargeMessage)
            return
        }

        // 去重文本（部分系统 App 会同时填 attributedContentText 与 plainText 附件）
        var seenTexts = Set<String>()
        let uniqueTexts = texts.filter { seenTexts.insert($0).inserted }
        let combinedText = uniqueTexts.isEmpty ? nil : uniqueTexts.joined(separator: "\n")

        do {
            let saved = try ShareInboxStore.shared.save(
                text: combinedText,
                urls: urls,
                files: files
            )
            let url = ShareInboxStore.deepLinkURL(itemId: saved.id)
            openHostApp(url: url) { [weak self] opened in
                Task { @MainActor in
                    if opened {
                        self?.extensionContext?.completeRequest(returningItems: nil)
                    } else {
                        self?.showFailure("内容已保存，打开 EnsoCode 后会自动填入输入框。")
                    }
                }
            }
        } catch ShareInboxError.fileTooLarge, ShareInboxError.totalSizeExceeded {
            showFailure(Self.tooLargeMessage)
        } catch ShareInboxError.tooManyAttachments {
            showFailure("一次最多分享 10 个附件。")
        } catch ShareInboxError.emptyPayload {
            showFailure("没有可发送的文本、链接或文件。")
        } catch {
            showFailure("保存分享内容失败，请重试。")
        }
    }

    private static let tooLargeMessage = "分享的内容超过大小限制（单文件 ≤ 20MB，总计 ≤ 32MB）。"

    private enum ExtractedPayload {
        case text(String)
        case url(String)
        case file(ShareInboxFileInput)
    }

    private func extractAttachment(from provider: NSItemProvider, index: Int) async -> ExtractedPayload? {
        if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
            if let file = await loadImageFile(from: provider, index: index) {
                return .file(file)
            }
        }
        if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
            if let file = await loadFileURL(from: provider, index: index) {
                return .file(file)
            }
        }
        if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier) {
            if let item = await loadItem(from: provider, typeIdentifier: UTType.url.identifier) {
                if let url = item as? URL {
                    if url.isFileURL, let file = readFile(at: url, index: index) {
                        return .file(file)
                    }
                    return .url(url.absoluteString)
                }
                if let str = item as? String, !str.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    return .url(str.trimmingCharacters(in: .whitespacesAndNewlines))
                }
            }
        }
        if provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier) {
            if let item = await loadItem(from: provider, typeIdentifier: UTType.plainText.identifier),
               let text = item as? String
            {
                let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty { return .text(trimmed) }
            }
        }
        if let firstType = provider.registeredTypeIdentifiers.first,
           let file = await loadFileRepresentation(from: provider, typeIdentifier: firstType, index: index)
        {
            return .file(file)
        }
        return nil
    }

    private func loadItem(from provider: NSItemProvider, typeIdentifier: String) async -> NSSecureCoding? {
        await withCheckedContinuation { continuation in
            provider.loadItem(forTypeIdentifier: typeIdentifier, options: nil) { item, _ in
                continuation.resume(returning: item)
            }
        }
    }

    private func loadFileRepresentation(
        from provider: NSItemProvider,
        typeIdentifier: String,
        index: Int
    ) async -> ShareInboxFileInput? {
        let budget = loadBudget
        return await withCheckedContinuation { continuation in
            provider.loadFileRepresentation(forTypeIdentifier: typeIdentifier) { url, _ in
                guard let url else {
                    continuation.resume(returning: nil)
                    return
                }
                let mime = UTType(typeIdentifier)?.preferredMIMEType
                    ?? UTType(filenameExtension: url.pathExtension)?.preferredMIMEType
                    ?? "application/octet-stream"
                guard let data = budget.load(url) else {
                    continuation.resume(returning: nil)
                    return
                }
                let name = provider.suggestedName.flatMap { suggested -> String? in
                    let trimmed = suggested.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !trimmed.isEmpty else { return nil }
                    if (trimmed as NSString).pathExtension.isEmpty, !url.pathExtension.isEmpty {
                        return "\(trimmed).\(url.pathExtension)"
                    }
                    return trimmed
                } ?? url.lastPathComponent
                continuation.resume(
                    returning: ShareInboxFileInput(
                        fileName: name.isEmpty ? "file-\(index)" : name,
                        mimeType: mime,
                        data: data
                    )
                )
            }
        }
    }

    private func loadImageFile(from provider: NSItemProvider, index: Int) async -> ShareInboxFileInput? {
        if let file = await loadFileRepresentation(
            from: provider,
            typeIdentifier: UTType.image.identifier,
            index: index
        ) {
            return file
        }
        guard let item = await loadItem(from: provider, typeIdentifier: UTType.image.identifier) else {
            return nil
        }
        if let url = item as? URL {
            return readFile(at: url, index: index, fallbackMime: "image/png")
        }
        if let image = item as? UIImage {
            let base = provider.suggestedName?.trimmingCharacters(in: .whitespacesAndNewlines)
            let stem = (base?.isEmpty == false ? base! : "image-\(index)")
            if let jpeg = image.jpegData(compressionQuality: 0.88) {
                return ShareInboxFileInput(fileName: "\(stem).jpg", mimeType: "image/jpeg", data: jpeg)
            }
            if let png = image.pngData() {
                return ShareInboxFileInput(fileName: "\(stem).png", mimeType: "image/png", data: png)
            }
        }
        if let data = item as? Data, !data.isEmpty {
            return ShareInboxFileInput(fileName: "image-\(index).png", mimeType: "image/png", data: data)
        }
        return nil
    }

    private func loadFileURL(from provider: NSItemProvider, index: Int) async -> ShareInboxFileInput? {
        if let file = await loadFileRepresentation(
            from: provider,
            typeIdentifier: UTType.fileURL.identifier,
            index: index
        ) {
            return file
        }
        guard let item = await loadItem(from: provider, typeIdentifier: UTType.fileURL.identifier) else {
            return nil
        }
        if let url = item as? URL {
            return readFile(at: url, index: index)
        }
        if let data = item as? Data, let url = URL(dataRepresentation: data, relativeTo: nil) {
            return readFile(at: url, index: index)
        }
        return nil
    }

    private func readFile(
        at url: URL,
        index: Int,
        fallbackMime: String = "application/octet-stream"
    ) -> ShareInboxFileInput? {
        let accessed = url.startAccessingSecurityScopedResource()
        defer { if accessed { url.stopAccessingSecurityScopedResource() } }
        guard let data = loadBudget.load(url) else { return nil }
        let mime = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? fallbackMime
        let name = url.lastPathComponent.isEmpty ? "file-\(index)" : url.lastPathComponent
        return ShareInboxFileInput(fileName: name, mimeType: mime, data: data)
    }

    @MainActor
    private func openHostApp(url: URL, completion: @escaping (Bool) -> Void) {
        var responder: UIResponder? = self
        while let current = responder {
            if let application = current as? UIApplication {
                application.open(url, options: [:], completionHandler: completion)
                return
            }
            responder = current.next
        }
        extensionContext?.open(url, completionHandler: completion)
    }
}
