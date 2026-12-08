import XCTest
@testable import WorkaMobileCore

private actor PollGate {
    var calls = 0
    var active = 0
    var maximum = 0
    var continuation: CheckedContinuation<Void, Never>?
    func work() async {
        calls += 1; active += 1; maximum = max(maximum, active)
        await withCheckedContinuation { continuation = $0 }
        active -= 1
    }
    func release() { continuation?.resume(); continuation = nil }
    func started(_ count: Int) -> Bool { calls >= count && continuation != nil }
}
@MainActor
final class PollerTests: XCTestCase {
    func testRapidLifecycleAndRefreshNeverOverlap() async throws {
        let gate = PollGate()
        let poller = ForegroundPoller(jitter: { 0 }) { await gate.work() }
        await poller.setActive(true)
        for _ in 0..<1000 { if await gate.started(1) { break }; await Task.yield() }
        let firstStarted = await gate.started(1); XCTAssertTrue(firstStarted)
        await poller.refresh(); await poller.setActive(false); await poller.setActive(true)
        await poller.refresh()
        let firstCount = await gate.calls; XCTAssertEqual(firstCount, 1)
        await gate.release()
        for _ in 0..<1000 { if await gate.started(2) { break }; await Task.yield() }
        let secondStarted = await gate.started(2); XCTAssertTrue(secondStarted)
        await poller.setActive(false)
        await gate.release()
        await poller.shutdown()
        let maximum = await gate.maximum, total = await gate.calls
        XCTAssertEqual(maximum, 1); XCTAssertEqual(total, 2)
        await poller.setActive(true) // Disposed connections cannot be revived.
        await poller.refresh()
        let after = await gate.calls; XCTAssertEqual(after, 2)
    }
}
