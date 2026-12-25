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
    func testHedgedDialStaggerWinnerDiscardsLoserAndFastPathSkipsBackup() async throws {
        // 1. Primary succeeds fast -> backup never starts
        let backupStarted = LockedArray<Int>()
        let fastResult = try await HedgedDial.run(
            attempts: [
                HedgedDialAttempt(id: "primary", delayNanoseconds: 0) {
                    return "p-ok"
                },
                HedgedDialAttempt(id: "backup", delayNanoseconds: 200_000_000) {
                    backupStarted.append(1)
                    return "b-ok"
                },
            ],
            deadlineNanoseconds: 2_000_000_000
        )
        XCTAssertEqual(fastResult.value, "p-ok")
        XCTAssertEqual(fastResult.attemptIndex, 0)
        XCTAssertEqual(fastResult.startedCount, 1)
        try await Task.sleep(nanoseconds: 50_000_000)
        XCTAssertTrue(backupStarted.snapshot().isEmpty)

        // 2. Primary stalls -> staggered backup wins and cancels/discards primary
        let discarded = LockedArray<String>()
        let raceResult = try await HedgedDial.run(
            attempts: [
                HedgedDialAttempt(id: "slow", delayNanoseconds: 0) {
                    try? await Task.sleep(nanoseconds: 120_000_000)
                    return "late-slow"
                },
                HedgedDialAttempt(id: "fast", delayNanoseconds: 30_000_000) {
                    return "fast-win"
                },
            ],
            deadlineNanoseconds: 2_000_000_000,
            onDiscard: { value, _ in
                discarded.append(value)
            }
        )
        XCTAssertEqual(raceResult.value, "fast-win")
        XCTAssertEqual(raceResult.attemptIndex, 1)
        XCTAssertEqual(raceResult.startedCount, 2)
        try await Task.sleep(nanoseconds: 150_000_000)
        XCTAssertEqual(discarded.snapshot(), ["late-slow"])
    }

    @available(macOS 13.0, iOS 16.0, *)
    func testHedgedDialEarlyAllFailedAndOuterDeadlineAndCancellation() async throws {
        struct SampleError: Error {}

        // 1. All attempts fail -> early allFailed without waiting for 5s deadline
        let start = Date()
        do {
            _ = try await HedgedDial.run(
                attempts: [
                    HedgedDialAttempt<String>(id: "a1", delayNanoseconds: 0) { throw SampleError() },
                    HedgedDialAttempt<String>(id: "a2", delayNanoseconds: 2_000_000_000) { throw SampleError() },
                ],
                deadlineNanoseconds: 5_000_000_000
            )
            XCTFail("Expected allFailed")
        } catch let err as HedgedDialError {
            if case .allFailed(let errs) = err {
                XCTAssertEqual(errs.count, 2)
            } else {
                XCTFail("Unexpected error: \(err)")
            }
        }
        XCTAssertLessThan(Date().timeIntervalSince(start), 1.0)

        // 2. Wedged attempts -> strict outer deadline
        do {
            _ = try await HedgedDial.run(
                attempts: [
                    HedgedDialAttempt<String>(id: "stuck", delayNanoseconds: 0) {
                        try await Task.sleep(nanoseconds: 5_000_000_000)
                        return "never"
                    },
                ],
                deadlineNanoseconds: 80_000_000
            )
            XCTFail("Expected deadlineExceeded")
        } catch let err as HedgedDialError {
            XCTAssertEqual(err, .deadlineExceeded(milliseconds: 80))
        }

        // 3. Outer Task cancellation
        let task = Task<String, Error> {
            let res = try await HedgedDial.run(
                attempts: [
                    HedgedDialAttempt<String>(id: "stuck", delayNanoseconds: 0) {
                        try await Task.sleep(nanoseconds: 5_000_000_000)
                        return "never"
                    },
                ],
                deadlineNanoseconds: 5_000_000_000
            )
            return res.value
        }
        try await Task.sleep(nanoseconds: 30_000_000)
        task.cancel()
        do {
            _ = try await task.value
            XCTFail("Expected cancelled")
        } catch let err as HedgedDialError {
            XCTAssertEqual(err, .cancelled)
        } catch is CancellationError {
            // Also acceptable if cancelled before continuation started
        }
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

private final class LockedArray<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [T] = []

    func append(_ value: T) {
        lock.lock()
        items.append(value)
        lock.unlock()
    }

    func snapshot() -> [T] {
        lock.lock()
        defer { lock.unlock() }
        return items
    }
}
