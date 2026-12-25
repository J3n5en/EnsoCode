import Foundation
import Network
import XCTest
@testable import EnsoCore

final class LinkResilienceTests: XCTestCase {
    func testQuicLinkDropClassifiesPosixTlsAndDnsErrors() {
        let bg = QuicLinkDrop.classify(error: .posix(.ECONNABORTED), stage: "read-hdr", opened: true)
        XCTAssertEqual(bg.cause, .backgroundAbort)
        XCTAssertEqual(bg.posixError, 53)
        XCTAssertTrue(bg.isTransient)
        XCTAssertEqual(
            QuicLinkDrop.formatReason(stage: "read-hdr", classification: bg),
            "read-hdr:cause=background-abort,posix=53,detail=ECONNABORTED(53)"
        )

        let oom = QuicLinkDrop.classify(error: .posix(.ENOMEM), stage: "quic-failed", opened: false)
        XCTAssertEqual(oom.cause, .dialFailed)
        XCTAssertEqual(oom.posixError, 12)
        XCTAssertTrue(oom.isTransient)

        let netDown = QuicLinkDrop.classify(error: .posix(.ENETDOWN), stage: "group-waiting", opened: false)
        XCTAssertEqual(netDown.cause, .networkChange)
        XCTAssertEqual(netDown.posixError, 50)
        XCTAssertTrue(netDown.isTransient)

        let timeoutDial = QuicLinkDrop.classify(error: .posix(.ETIMEDOUT), stage: "quic-failed", opened: false)
        XCTAssertEqual(timeoutDial.cause, .handshake)
        XCTAssertEqual(timeoutDial.posixError, 60)

        let timeoutLive = QuicLinkDrop.classify(error: .posix(.ETIMEDOUT), stage: "read-hdr", opened: true)
        XCTAssertEqual(timeoutLive.cause, .stalled)
        XCTAssertEqual(timeoutLive.posixError, 60)

        let tls = QuicLinkDrop.classify(error: .tls(-9836), stage: "quic-failed", opened: false)
        XCTAssertEqual(tls.cause, .handshake)
        XCTAssertNil(tls.posixError)
        XCTAssertFalse(tls.isTransient)
    }

    @available(macOS 13.0, iOS 16.0, *)
    func testQuicRelayConnectionStartupDeadlinePreventsWedge() {
        final class CloseSpy: QuicRelayConnectionDelegate {
            let closedExp: XCTestExpectation
            var closeCode: Int?
            var closeReason: String?
            var diagnostics: [String] = []

            init(exp: XCTestExpectation) {
                self.closedExp = exp
            }

            func quicConnectionDidOpen(_ id: String) {}
            func quicConnection(_ id: String, didReceiveControlText text: String) {}
            func quicConnection(_ id: String, didReceiveBinaryFrame data: Data, lane: EnsoQuicLane) {}
            func quicConnection(_ id: String, didCloseWithCode code: Int, reason: String) {
                closeCode = code
                closeReason = reason
                closedExp.fulfill()
            }
            func quicConnection(_ id: String, didUpdateDiagnostic detail: String) {
                diagnostics.append(detail)
            }
        }

        let exp = expectation(description: "quic-startup-deadline")
        let spy = CloseSpy(exp: exp)
        let config = EnsoQuicConfig(
            id: "deadline-1",
            // TEST-NET-1 黑洞地址：UDP 握手无响应，验证 startupDeadline 强制收口不卡死状态机
            host: "192.0.2.1",
            port: 443,
            hello: EnsoQuicHello(pairId: "p1", role: "guest", token: "t1"),
            startupDeadline: 0.15
        )
        let conn = QuicRelayConnection(config: config, delegate: spy)
        conn.start()
        wait(for: [exp], timeout: 2.0)

        XCTAssertEqual(spy.closeCode, 1006)
        XCTAssertTrue(
            (spy.closeReason ?? "").contains("cause=handshake") ||
                (spy.closeReason ?? "").contains("cause=network-change") ||
                (spy.closeReason ?? "").contains("cause=dial-failed"),
            "Unexpected close reason: \(spy.closeReason ?? "nil")"
        )
    }
}
