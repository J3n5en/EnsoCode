import Foundation
import Network

/// 结构化 QUIC 断链原因（与 packages/phone/src/desk/linkDropJournal.ts 口径一致）
public enum QuicLinkDropCause: String, Sendable, Equatable {
    case backgroundAbort = "background-abort"
    case networkChange = "network-change"
    case handshake = "handshake"
    case stalled = "stalled"
    case dialFailed = "dial-failed"
    case socketError = "socket-error"
    case serverClosed = "server-closed"
    case client = "client"
}

public struct QuicLinkDropClassification: Sendable, Equatable {
    public let cause: QuicLinkDropCause
    public let posixError: Int32?
    public let isTransient: Bool
    public let detail: String

    public init(
        cause: QuicLinkDropCause,
        posixError: Int32? = nil,
        isTransient: Bool = false,
        detail: String
    ) {
        self.cause = cause
        self.posixError = posixError
        self.isTransient = isTransient
        self.detail = detail
    }
}

/// 将 Apple `Network.framework` 的 `NWError` / `POSIXErrorCode` 分类为结构化诊断原因，
/// 区分 iOS 后台冻结（POSIX 53 ECONNABORTED）、唤醒瞬态内存压力（POSIX 12 ENOMEM）、
/// 网络切换（POSIX 50/51/54/65）与握手/读超时（POSIX 60 / TLS）。
public enum QuicLinkDrop {
    public static func classify(
        posixCode: POSIXErrorCode,
        stage: String,
        opened: Bool
    ) -> QuicLinkDropClassification {
        let raw = posixCode.rawValue
        switch posixCode {
        case .ECONNABORTED:
            return QuicLinkDropClassification(
                cause: .backgroundAbort,
                posixError: raw,
                isTransient: true,
                detail: "ECONNABORTED(\(raw))"
            )
        case .ENOMEM:
            return QuicLinkDropClassification(
                cause: opened ? .socketError : .dialFailed,
                posixError: raw,
                isTransient: true,
                detail: "ENOMEM(\(raw))"
            )
        case .ENETDOWN, .ENETUNREACH, .ECONNRESET, .EHOSTUNREACH, .EADDRNOTAVAIL:
            return QuicLinkDropClassification(
                cause: .networkChange,
                posixError: raw,
                isTransient: true,
                detail: "\(posixCode)(\(raw))"
            )
        case .ETIMEDOUT:
            return QuicLinkDropClassification(
                cause: opened ? .stalled : .handshake,
                posixError: raw,
                isTransient: false,
                detail: "ETIMEDOUT(\(raw))"
            )
        default:
            return QuicLinkDropClassification(
                cause: opened ? .socketError : .dialFailed,
                posixError: raw,
                isTransient: false,
                detail: "\(stage):POSIXErrorCode(rawValue: \(raw))"
            )
        }
    }

    public static func classify(
        error: NWError,
        stage: String,
        opened: Bool
    ) -> QuicLinkDropClassification {
        switch error {
        case .posix(let code):
            return classify(posixCode: code, stage: stage, opened: opened)
        case .tls(let status):
            return QuicLinkDropClassification(
                cause: .handshake,
                posixError: nil,
                isTransient: false,
                detail: "tls(\(status))"
            )
        case .dns(let dnsError):
            return QuicLinkDropClassification(
                cause: .networkChange,
                posixError: nil,
                isTransient: true,
                detail: "dns(\(dnsError))"
            )
        default:
            return QuicLinkDropClassification(
                cause: opened ? .socketError : .dialFailed,
                posixError: nil,
                isTransient: false,
                detail: "\(error)"
            )
        }
    }

    public static func formatReason(
        stage: String,
        classification: QuicLinkDropClassification
    ) -> String {
        var parts = ["cause=\(classification.cause.rawValue)"]
        if let posix = classification.posixError {
            parts.append("posix=\(posix)")
        }
        parts.append("detail=\(classification.detail)")
        return "\(stage):\(parts.joined(separator: ","))"
    }

    public static func formatReason(
        stage: String,
        error: NWError,
        opened: Bool
    ) -> String {
        let classification = classify(error: error, stage: stage, opened: opened)
        return formatReason(stage: stage, classification: classification)
    }
}
