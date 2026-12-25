import Foundation

/// 对冲拨号参数：在弱网/蜂窝切换/代理卡死场景下错峰并行发起连接，胜者接管、败者立即取消。
public struct HedgedDialConfig: Equatable, Sendable {
    /// 错峰间隔（秒），默认 3.5s
    public let staggerInterval: TimeInterval
    /// 整轮拨号硬截止时间（秒），默认 12.0s
    public let overallDeadline: TimeInterval
    /// 最大并行尝试次数，默认 3 次
    public let maxAttempts: Int

    public static let `default` = HedgedDialConfig()

    public init(
        staggerInterval: TimeInterval = 3.5,
        overallDeadline: TimeInterval = 12.0,
        maxAttempts: Int = 3
    ) {
        self.staggerInterval = max(0.05, staggerInterval)
        self.overallDeadline = max(0.1, overallDeadline)
        self.maxAttempts = max(1, maxAttempts)
    }
}

public enum HedgedDialError: Error, Equatable, Sendable {
    case invalidURL
    case deadlineExceeded
    case cancelled
    case allAttemptsFailed(String)
}

public struct HedgedDialOutcome<Winner: Sendable>: Sendable {
    public let winner: Winner
    public let attemptIndex: Int
    public let elapsedMs: Int
}

/// 通用错峰并行对冲拨号协调器：
/// - 立即发起第 1 路尝试；
/// - 若经过 `staggerInterval` 仍未联通，保留原尝试并并行拉起下一路，直至 `maxAttempts`；
/// - 若所有在途尝试均提前失败且仍有剩余额度，立即拉起下一路，不干等错峰间隔；
/// - 任一路率先成功即胜出，立刻取消所有其他在途尝试与定时器；
/// - 超出 `overallDeadline` 则取消全部在途尝试并返回 `.deadlineExceeded`。
public final class HedgedDial<Winner: Sendable>: @unchecked Sendable {
    public typealias AttemptStarter = (
        _ attemptIndex: Int,
        _ finish: @escaping @Sendable (Result<Winner, Error>) -> Void
    ) -> () -> Void

    private let config: HedgedDialConfig
    private let queue: DispatchQueue
    private let startAttempt: AttemptStarter
    private let cancelWinner: (Winner) -> Void
    private let onDiagnostic: ((String) -> Void)?
    private let completion: (Result<HedgedDialOutcome<Winner>, HedgedDialError>) -> Void

    private var started = false
    private var finished = false
    private var launchedCount = 0
    private var failedCount = 0
    private var lastErrorDescription = "dial-failed"
    private var startedAt = Date()
    private var activeCancellers: [Int: () -> Void] = [:]
    private var staggerTimer: DispatchSourceTimer?
    private var deadlineTimer: DispatchSourceTimer?

    public init(
        config: HedgedDialConfig = .default,
        queue: DispatchQueue = DispatchQueue(label: "com.ensocode.hedged-dial"),
        startAttempt: @escaping AttemptStarter,
        cancelWinner: @escaping (Winner) -> Void,
        onDiagnostic: ((String) -> Void)? = nil,
        completion: @escaping (Result<HedgedDialOutcome<Winner>, HedgedDialError>) -> Void
    ) {
        self.config = config
        self.queue = queue
        self.startAttempt = startAttempt
        self.cancelWinner = cancelWinner
        self.onDiagnostic = onDiagnostic
        self.completion = completion
    }

    public func start() {
        queue.async { [weak self] in
            guard let self, !self.started, !self.finished else { return }
            self.started = true
            self.startedAt = Date()
            self.armDeadlineTimer()
            self.launchNextAttempt()
        }
    }

    public func cancel() {
        // 强持有到执行完：调用方通常紧接着就释放本对象，弱引用会让取消落空，在途 socket 随后照样连上并留在中继
        queue.async {
            self.finish(with: .failure(.cancelled))
        }
    }

    private func armDeadlineTimer() {
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + config.overallDeadline)
        timer.setEventHandler { [weak self] in
            guard let self, !self.finished else { return }
            self.onDiagnostic?("hedged-deadline(\(Int(self.config.overallDeadline * 1000))ms)")
            self.finish(with: .failure(.deadlineExceeded))
        }
        deadlineTimer = timer
        timer.resume()
    }

    private func armStaggerTimer() {
        staggerTimer?.cancel()
        staggerTimer = nil
        guard !finished, launchedCount < config.maxAttempts else { return }
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + config.staggerInterval)
        timer.setEventHandler { [weak self] in
            guard let self, !self.finished else { return }
            self.staggerTimer?.cancel()
            self.staggerTimer = nil
            self.launchNextAttempt()
        }
        staggerTimer = timer
        timer.resume()
    }

    private func launchNextAttempt() {
        guard !finished, launchedCount < config.maxAttempts else { return }
        launchedCount += 1
        let attemptIndex = launchedCount
        onDiagnostic?("hedged-attempt-\(attemptIndex)-start")

        let cancelFn = startAttempt(attemptIndex) { [weak self] result in
            self?.queue.async {
                self?.handleAttemptResult(attemptIndex: attemptIndex, result: result)
            }
        }
        if finished {
            cancelFn()
            return
        }
        activeCancellers[attemptIndex] = cancelFn
        if launchedCount < config.maxAttempts {
            armStaggerTimer()
        }
    }

    private func handleAttemptResult(attemptIndex: Int, result: Result<Winner, Error>) {
        activeCancellers.removeValue(forKey: attemptIndex)
        if finished {
            if case .success(let lateWinner) = result {
                cancelWinner(lateWinner)
            }
            return
        }

        switch result {
        case .success(let winner):
            let elapsedMs = max(0, Int(Date().timeIntervalSince(startedAt) * 1000))
            onDiagnostic?("hedged-win(attempt=\(attemptIndex),\(elapsedMs)ms)")
            let losers = activeCancellers
            activeCancellers.removeAll()
            clearTimers()
            finished = true
            for (_, cancelLoser) in losers {
                cancelLoser()
            }
            completion(.success(HedgedDialOutcome(
                winner: winner,
                attemptIndex: attemptIndex,
                elapsedMs: elapsedMs
            )))

        case .failure(let error):
            failedCount += 1
            lastErrorDescription = error.localizedDescription
            onDiagnostic?("hedged-attempt-\(attemptIndex)-fail:\(lastErrorDescription)")
            if failedCount >= config.maxAttempts {
                finish(with: .failure(.allAttemptsFailed(lastErrorDescription)))
                return
            }
            // 当前在途尝试全部提前失败时，不等剩余错峰间隔立即拉起下一路
            if activeCancellers.isEmpty && launchedCount < config.maxAttempts {
                staggerTimer?.cancel()
                staggerTimer = nil
                launchNextAttempt()
            }
        }
    }

    private func clearTimers() {
        staggerTimer?.cancel()
        staggerTimer = nil
        deadlineTimer?.cancel()
        deadlineTimer = nil
    }

    private func finish(with result: Result<HedgedDialOutcome<Winner>, HedgedDialError>) {
        guard !finished else { return }
        finished = true
        clearTimers()
        let inflight = activeCancellers
        activeCancellers.removeAll()
        for (_, cancelFn) in inflight {
            cancelFn()
        }
        completion(result)
    }
}

/// 单次 WebSocket 拨号尝试：必须等到 `didOpenWithProtocol` 真实握手完成后才算胜出，
/// 避免仅 `resume()` 就误判连通；落败或取消时立即释放 `URLSession` 与底层 socket。
private final class HedgedWebSocketAttempt: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var session: URLSession?
    private var task: URLSessionWebSocketTask?
    private var dialFinished = false
    private var cancelled = false
    private var onDialResult: ((Result<HedgedWebSocketAttempt, Error>) -> Void)?
    private var onActiveClose: ((Int, String) -> Void)?

    func start(
        url: URL,
        timeoutInterval: TimeInterval,
        onDialResult: @escaping @Sendable (Result<HedgedWebSocketAttempt, Error>) -> Void
    ) {
        lock.lock()
        guard !cancelled else {
            lock.unlock()
            return
        }
        self.onDialResult = onDialResult
        let cfg = URLSessionConfiguration.ephemeral
        cfg.waitsForConnectivity = false
        // 只限制握手。timeoutIntervalForResource 从建连起算整个任务的寿命，设了会把已连上的 WebSocket 到点掐断
        cfg.timeoutIntervalForRequest = timeoutInterval
        let queue = OperationQueue()
        queue.maxConcurrentOperationCount = 1
        let urlSession = URLSession(configuration: cfg, delegate: self, delegateQueue: queue)
        let wsTask = urlSession.webSocketTask(with: url)
        self.session = urlSession
        self.task = wsTask
        lock.unlock()
        wsTask.resume()
    }

    func attachActiveCloseHandler(_ handler: @escaping (Int, String) -> Void) {
        lock.lock()
        onActiveClose = handler
        lock.unlock()
    }

    var webSocketTask: URLSessionWebSocketTask? {
        lock.lock()
        defer { lock.unlock() }
        return task
    }

    func close(code: Int = 1000, reason: String = "") {
        lock.lock()
        cancelled = true
        let currentTask = task
        let currentSession = session
        let pendingResult = dialFinished ? nil : onDialResult
        dialFinished = true
        onDialResult = nil
        onActiveClose = nil
        task = nil
        session = nil
        lock.unlock()

        let closeCode = URLSessionWebSocketTask.CloseCode(rawValue: code) ?? .goingAway
        let reasonData = reason.isEmpty ? nil : reason.data(using: .utf8)
        currentTask?.cancel(with: closeCode, reason: reasonData)
        currentSession?.invalidateAndCancel()
        pendingResult?(.failure(HedgedDialError.cancelled))
    }

    func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didOpenWithProtocol protocol: String?
    ) {
        lock.lock()
        guard !cancelled, !dialFinished else {
            lock.unlock()
            webSocketTask.cancel(with: .goingAway, reason: nil)
            session.invalidateAndCancel()
            return
        }
        dialFinished = true
        let cb = onDialResult
        onDialResult = nil
        lock.unlock()
        cb?(.success(self))
    }

    func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
        reason: Data?
    ) {
        let code = closeCode.rawValue
        let reasonText = reason.flatMap { String(data: $0, encoding: .utf8) } ?? ""
        handleTerminal(code: code, reason: reasonText, error: nil)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let error else { return }
        handleTerminal(code: 1006, reason: error.localizedDescription, error: error)
    }

    private func handleTerminal(code: Int, reason: String, error: Error?) {
        lock.lock()
        if cancelled {
            lock.unlock()
            return
        }
        let wasDialing = !dialFinished
        dialFinished = true
        let dialCb = onDialResult
        let closeCb = onActiveClose
        let currentSession = session
        onDialResult = nil
        onActiveClose = nil
        self.task = nil
        self.session = nil
        lock.unlock()

        currentSession?.invalidateAndCancel()
        if wasDialing {
            dialCb?(.failure(error ?? HedgedDialError.allAttemptsFailed(reason.isEmpty ? "close-\(code)" : reason)))
        } else {
            closeCb?(code, reason)
        }
    }
}

public protocol HedgedRelayWebSocketDelegate: AnyObject {
    func hedgedWebSocketDidOpen(_ id: String)
    func hedgedWebSocket(_ id: String, didReceiveText text: String)
    func hedgedWebSocket(_ id: String, didReceiveBinary data: Data)
    func hedgedWebSocket(_ id: String, didCloseWithCode code: Int, reason: String)
    func hedgedWebSocket(_ id: String, didUpdateDiagnostic detail: String)
}

public extension HedgedRelayWebSocketDelegate {
    func hedgedWebSocket(_ id: String, didUpdateDiagnostic detail: String) {}
}

/// iOS 原生对冲拨号中继 WebSocket 连接：
/// 面对蜂窝切换与不稳定代理环境，使用 `HedgedDial` 错峰并行发起 `URLSessionWebSocketTask`，
/// 最先完成 WebSocket 握手的连接接管收发循环，其余尝试立即干净取消。
public final class HedgedRelayWebSocket: @unchecked Sendable {
    public let id: String
    public let urlString: String
    public let config: HedgedDialConfig
    public weak var delegate: HedgedRelayWebSocketDelegate?

    private let queue: DispatchQueue
    private var dialer: HedgedDial<HedgedWebSocketAttempt>?
    private var activeAttempt: HedgedWebSocketAttempt?
    private var closed = false

    public init(
        id: String,
        urlString: String,
        config: HedgedDialConfig = .default,
        delegate: HedgedRelayWebSocketDelegate? = nil
    ) {
        self.id = id
        self.urlString = urlString
        self.config = config
        self.delegate = delegate
        self.queue = DispatchQueue(label: "com.ensocode.hedged-ws.\(id)")
    }

    public func start() {
        queue.async { [weak self] in
            guard let self, !self.closed else { return }
            guard let url = URL(string: self.urlString) else {
                self.finishClose(code: 1006, reason: "invalid-url")
                return
            }
            let dial = HedgedDial<HedgedWebSocketAttempt>(
                config: self.config,
                queue: self.queue,
                startAttempt: { [weak self] _, finish in
                    let attempt = HedgedWebSocketAttempt()
                    let timeout = self?.config.overallDeadline ?? HedgedDialConfig.default.overallDeadline
                    attempt.start(url: url, timeoutInterval: timeout, onDialResult: finish)
                    return {
                        attempt.close(code: 1001, reason: "hedged-loser")
                    }
                },
                cancelWinner: { lateAttempt in
                    lateAttempt.close(code: 1001, reason: "hedged-late")
                },
                onDiagnostic: { [weak self] detail in
                    guard let self else { return }
                    self.delegate?.hedgedWebSocket(self.id, didUpdateDiagnostic: detail)
                },
                completion: { [weak self] result in
                    guard let self else { return }
                    self.dialer = nil
                    if self.closed {
                        if case .success(let outcome) = result {
                            outcome.winner.close(code: 1000, reason: "closed")
                        }
                        return
                    }
                    switch result {
                    case .success(let outcome):
                        self.activate(winner: outcome.winner)
                    case .failure(let error):
                        let reason: String
                        switch error {
                        case .invalidURL:
                            reason = "invalid-url"
                        case .deadlineExceeded:
                            reason = "hedged-deadline-exceeded"
                        case .cancelled:
                            reason = "cancelled"
                        case .allAttemptsFailed(let detail):
                            reason = "hedged-failed:\(detail)"
                        }
                        self.finishClose(code: 1006, reason: reason)
                    }
                }
            )
            self.dialer = dial
            dial.start()
        }
    }

    public func sendText(_ text: String) {
        queue.async { [weak self] in
            guard let self, !self.closed, let task = self.activeAttempt?.webSocketTask else { return }
            task.send(.string(text)) { [weak self] error in
                guard let self, let error else { return }
                self.queue.async {
                    self.finishClose(code: 1006, reason: "ws-send-text:\(error.localizedDescription)")
                }
            }
        }
    }

    public func sendBinary(_ data: Data) {
        queue.async { [weak self] in
            guard let self, !self.closed, let task = self.activeAttempt?.webSocketTask else { return }
            task.send(.data(data)) { [weak self] error in
                guard let self, let error else { return }
                self.queue.async {
                    self.finishClose(code: 1006, reason: "ws-send-bin:\(error.localizedDescription)")
                }
            }
        }
    }

    public func close(code: Int = 1000, reason: String = "closed") {
        // 调用方关闭后即丢弃本对象：强持有，否则连接可能没关掉
        queue.async {
            self.finishClose(code: code, reason: reason)
        }
    }

    private func activate(winner: HedgedWebSocketAttempt) {
        activeAttempt = winner
        winner.attachActiveCloseHandler { [weak self] code, reason in
            self?.queue.async {
                self?.finishClose(code: code, reason: reason)
            }
        }
        delegate?.hedgedWebSocketDidOpen(id)
        receiveNext(from: winner)
    }

    private func receiveNext(from attempt: HedgedWebSocketAttempt) {
        guard !closed, activeAttempt === attempt, let task = attempt.webSocketTask else { return }
        task.receive { [weak self] result in
            guard let self else { return }
            self.queue.async {
                guard !self.closed, self.activeAttempt === attempt else { return }
                switch result {
                case .success(let message):
                    switch message {
                    case .string(let text):
                        self.delegate?.hedgedWebSocket(self.id, didReceiveText: text)
                    case .data(let data):
                        self.delegate?.hedgedWebSocket(self.id, didReceiveBinary: data)
                    @unknown default:
                        break
                    }
                    self.receiveNext(from: attempt)
                case .failure(let error):
                    // 对端关闭时接收失败常先于 didCloseWith 到达；真实关闭码（1008 解绑、4001 顶替）由后者带来，
                    // 稍等它一下，等不到才按断线处理
                    let detail = error.localizedDescription
                    self.queue.asyncAfter(deadline: .now() + 0.3) { [weak self] in
                        self?.finishClose(code: 1006, reason: detail)
                    }
                }
            }
        }
    }

    private func finishClose(code: Int, reason: String) {
        guard !closed else { return }
        closed = true
        let activeDial = dialer
        dialer = nil
        activeDial?.cancel()
        let current = activeAttempt
        activeAttempt = nil
        current?.close(code: code, reason: reason)
        delegate?.hedgedWebSocket(id, didCloseWithCode: code, reason: reason)
    }
}
