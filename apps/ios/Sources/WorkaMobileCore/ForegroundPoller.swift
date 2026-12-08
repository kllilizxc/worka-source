import Foundation

/// One worker survives rapid background/foreground changes. Only its sleep is
/// interrupted; cancelling a sleep must never spawn a second in-flight job.
public actor ForegroundPoller {
    private let operation: @Sendable () async throws -> Void
    private let jitter: @Sendable () -> Double
    private let intervalScale: Double
    private var active = false
    private var closed = false
    private var refreshPending = false
    private var runner: Task<Void, Never>?
    private var sleeper: Task<Void, Error>?
    public init(intervalScale: Double = 1, jitter: @escaping @Sendable () -> Double = { Double.random(in: 0...1) }, operation: @escaping @Sendable () async throws -> Void) {
        self.operation = operation; self.jitter = jitter; self.intervalScale = max(0.0001, intervalScale)
    }
    public func setActive(_ value: Bool) {
        guard !closed else { return }
        active = value
        if value { refresh() } else { sleeper?.cancel() }
    }
    public func refresh() {
        guard active, !closed else { return }
        refreshPending = true
        sleeper?.cancel()
        if runner == nil { runner = Task { await run() } }
    }
    public func shutdown() async {
        closed = true; active = false; sleeper?.cancel()
        let existing = runner
        await existing?.value
    }
    private func run() async {
        var failures = 0
        while active {
            refreshPending = false
            do { try await operation(); failures = 0 } catch { failures = min(failures + 1, 4) }
            guard active else { break }
            if refreshPending { continue }
            let seconds = failures == 0 ? 5.0 : [5.0, 10, 20, 30][failures - 1]
            let delay = (seconds + min(1, max(0, jitter()))) * intervalScale
            let sleep = Task { try await Task.sleep(for: .seconds(delay)) }
            sleeper = sleep
            _ = try? await sleep.value
            sleeper = nil
        }
        runner = nil
    }
}
