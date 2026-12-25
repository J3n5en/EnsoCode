import Foundation

/// 通用 Swift 对冲拨号（错峰竞速 + 严格外层硬截止 + 输家取消与清理 + 取消安全），
/// 防止蜂窝 + 代理软件将单路建连无限挂起。
@available(iOS 16.0, macOS 13.0, *)
public struct HedgedDialAttempt<Value: Sendable>: Sendable {
    public let id: String
    public let delayNanoseconds: UInt64
    public let timeoutNanoseconds: UInt64?
    public let dial: @Sendable () async throws -> Value

    public init(
        id: String,
        delayNanoseconds: UInt64 = 0,
        timeoutNanoseconds: UInt64? = nil,
        dial: @escaping @Sendable () async throws -> Value
    ) {
        self.id = id
        self.delayNanoseconds = delayNanoseconds
        self.timeoutNanoseconds = timeoutNanoseconds
        self.dial = dial
    }
}

@available(iOS 16.0, macOS 13.0, *)
public enum HedgedDialError: Error, Equatable, Sendable {
    case noAttempts
    case deadlineExceeded(milliseconds: Int)
    case cancelled
    case allFailed([String])
}

@available(iOS 16.0, macOS 13.0, *)
public struct HedgedDialResult<Value: Sendable>: Sendable {
    public let value: Value
    public let attemptIndex: Int
    public let attemptId: String
    public let startedCount: Int
}

@available(iOS 16.0, macOS 13.0, *)
public enum HedgedDial {
    private final class Coordinator<Value: Sendable>: @unchecked Sendable {
        private let lock = NSLock()
        private let attempts: [HedgedDialAttempt<Value>]
        private let deadlineNanoseconds: UInt64
        private let onDiscard: (@Sendable (Value, Int) -> Void)?

        private var continuation: CheckedContinuation<HedgedDialResult<Value>, Error>?
        private var settled = false
        private var started: [Bool]
        private var startedCount = 0
        private var inflightCount = 0
        private var failedCount = 0
        private var errors: [String?]
        private var attemptTasks: [Int: Task<Void, Never>] = [:]
        private var launchTasks: [Int: Task<Void, Never>] = [:]
        private var deadlineTask: Task<Void, Never>?

        init(
            attempts: [HedgedDialAttempt<Value>],
            deadlineNanoseconds: UInt64,
            onDiscard: (@Sendable (Value, Int) -> Void)?
        ) {
            self.attempts = attempts
            self.deadlineNanoseconds = deadlineNanoseconds
            self.onDiscard = onDiscard
            self.started = Array(repeating: false, count: attempts.count)
            self.errors = Array(repeating: nil, count: attempts.count)
        }

        func start(continuation: CheckedContinuation<HedgedDialResult<Value>, Error>) {
            lock.lock()
            if settled {
                lock.unlock()
                continuation.resume(throwing: HedgedDialError.cancelled)
                return
            }
            self.continuation = continuation
            lock.unlock()

            let deadlineNs = deadlineNanoseconds
            let dTask = Task { [weak self] in
                do {
                    try await Task.sleep(nanoseconds: deadlineNs)
                } catch {
                    return
                }
                let ms = Int(deadlineNs / 1_000_000)
                self?.failAll(.deadlineExceeded(milliseconds: ms))
            }
            lock.lock()
            if settled {
                lock.unlock()
                dTask.cancel()
                return
            }
            deadlineTask = dTask
            lock.unlock()

            for index in attempts.indices {
                let delay = attempts[index].delayNanoseconds
                if delay == 0 {
                    launch(index: index)
                } else {
                    let lTask = Task { [weak self] in
                        do {
                            try await Task.sleep(nanoseconds: delay)
                        } catch {
                            return
                        }
                        self?.launch(index: index)
                    }
                    lock.lock()
                    if settled {
                        lock.unlock()
                        lTask.cancel()
                        return
                    }
                    launchTasks[index] = lTask
                    lock.unlock()
                }
            }
        }

        func cancel() {
            failAll(.cancelled)
        }

        private func launch(index: Int) {
            lock.lock()
            if settled || started[index] {
                lock.unlock()
                return
            }
            started[index] = true
            startedCount += 1
            inflightCount += 1
            launchTasks.removeValue(forKey: index)?.cancel()
            let attempt = attempts[index]
            lock.unlock()

            let task = Task { [weak self] in
                guard let self else { return }
                let outcome: Result<Value, Error>
                if let timeoutNs = attempt.timeoutNanoseconds {
                    outcome = await Self.runWithTimeout(timeoutNanoseconds: timeoutNs, dial: attempt.dial, onDiscard: { value in
                        self.onDiscard?(value, index)
                    })
                } else {
                    do {
                        let value = try await attempt.dial()
                        outcome = .success(value)
                    } catch {
                        outcome = .failure(error)
                    }
                }
                self.complete(index: index, outcome: outcome)
            }

            lock.lock()
            if settled {
                lock.unlock()
                task.cancel()
                return
            }
            attemptTasks[index] = task
            lock.unlock()
        }

        private static func runWithTimeout(
            timeoutNanoseconds: UInt64,
            dial: @escaping @Sendable () async throws -> Value,
            onDiscard: @escaping @Sendable (Value) -> Void
        ) async -> Result<Value, Error> {
            let box = LockedFlag()
            return await withTaskGroup(of: Result<Value, Error>.self) { group in
                group.addTask {
                    do {
                        let value = try await dial()
                        if box.tryClaim() {
                            return .success(value)
                        } else {
                            onDiscard(value)
                            return .failure(CancellationError())
                        }
                    } catch {
                        return .failure(error)
                    }
                }
                group.addTask {
                    do {
                        try await Task.sleep(nanoseconds: timeoutNanoseconds)
                    } catch {
                        return .failure(CancellationError())
                    }
                    if box.tryClaim() {
                        return .failure(
                            HedgedDialError.deadlineExceeded(milliseconds: Int(timeoutNanoseconds / 1_000_000))
                        )
                    }
                    return .failure(CancellationError())
                }
                let first = await group.next() ?? .failure(CancellationError())
                group.cancelAll()
                return first
            }
        }

        private func complete(index: Int, outcome: Result<Value, Error>) {
            switch outcome {
            case .success(let value):
                lock.lock()
                if settled {
                    lock.unlock()
                    onDiscard?(value, index)
                    return
                }
                settled = true
                let count = startedCount
                let id = attempts[index].id
                let cont = continuation
                continuation = nil
                let tasksToCancel = collectTasksLocked(excluding: index)
                lock.unlock()

                for t in tasksToCancel { t.cancel() }
                cont?.resume(
                    returning: HedgedDialResult(
                        value: value,
                        attemptIndex: index,
                        attemptId: id,
                        startedCount: count
                    )
                )

            case .failure(let error):
                var nextToLaunch: Int?
                var allDone = false
                var collectedErrors: [String] = []
                var cont: CheckedContinuation<HedgedDialResult<Value>, Error>?
                var tasksToCancel: [Task<Void, Never>] = []

                lock.lock()
                attemptTasks.removeValue(forKey: index)
                if settled {
                    lock.unlock()
                    return
                }
                inflightCount -= 1
                failedCount += 1
                errors[index] = String(describing: error)
                if failedCount >= attempts.count {
                    settled = true
                    allDone = true
                    collectedErrors = errors.compactMap { $0 }
                    cont = continuation
                    continuation = nil
                    tasksToCancel = collectTasksLocked(excluding: nil)
                } else if inflightCount == 0 {
                    nextToLaunch = started.firstIndex(of: false)
                }
                lock.unlock()

                if allDone {
                    for t in tasksToCancel { t.cancel() }
                    cont?.resume(throwing: HedgedDialError.allFailed(collectedErrors))
                } else if let next = nextToLaunch {
                    launch(index: next)
                }
            }
        }

        private func failAll(_ error: HedgedDialError) {
            lock.lock()
            if settled {
                lock.unlock()
                return
            }
            settled = true
            let cont = continuation
            continuation = nil
            let tasksToCancel = collectTasksLocked(excluding: nil)
            lock.unlock()

            for t in tasksToCancel { t.cancel() }
            cont?.resume(throwing: error)
        }

        private func collectTasksLocked(excluding winnerIndex: Int?) -> [Task<Void, Never>] {
            var list: [Task<Void, Never>] = []
            if let d = deadlineTask {
                list.append(d)
                deadlineTask = nil
            }
            for t in launchTasks.values { list.append(t) }
            launchTasks.removeAll()
            for (idx, t) in attemptTasks {
                if idx != winnerIndex { list.append(t) }
            }
            attemptTasks.removeAll()
            return list
        }
    }

    private final class LockedFlag: @unchecked Sendable {
        private let lock = NSLock()
        private var claimed = false

        func tryClaim() -> Bool {
            lock.lock()
            defer { lock.unlock() }
            if claimed { return false }
            claimed = true
            return true
        }
    }

    public static func run<Value: Sendable>(
        attempts: [HedgedDialAttempt<Value>],
        deadlineNanoseconds: UInt64,
        onDiscard: (@Sendable (Value, Int) -> Void)? = nil
    ) async throws -> HedgedDialResult<Value> {
        guard !attempts.isEmpty else {
            throw HedgedDialError.noAttempts
        }
        if Task.isCancelled {
            throw HedgedDialError.cancelled
        }
        let coordinator = Coordinator(
            attempts: attempts,
            deadlineNanoseconds: deadlineNanoseconds,
            onDiscard: onDiscard
        )
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                coordinator.start(continuation: continuation)
            }
        } onCancel: {
            coordinator.cancel()
        }
    }
}
