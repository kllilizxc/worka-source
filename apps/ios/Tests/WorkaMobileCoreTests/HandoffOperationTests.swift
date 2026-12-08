import XCTest
@testable import WorkaMobileCore

final class HandoffOperationTests: XCTestCase {
    @MainActor
    func testCancellationReleasesWaitWhenJavaScriptNeverRepliesAndRejectsLateCompletion() async {
        var completion: (@MainActor (Result<[String], Error>) -> Void)?
        let task = Task { @MainActor in try await awaitHandoffOperation { completion = $0 } }
        while completion == nil { await Task.yield() }
        task.cancel()
        do { _ = try await task.value; XCTFail("Cancelled handoff became ready") }
        catch { XCTAssertTrue(error is CancellationError) }
        // Must not resume the continuation twice or approve a retired handoff.
        completion?(.success(["stale-composer"]))
        completion?(.failure(OwnerShellFailure.cancelled))
    }
    @MainActor
    func testCancelledBeforeStartDoesNotInvokeJavaScript() async {
        var started = false
        let task = Task { @MainActor in try await awaitHandoffOperation { _ in started = true } }
        task.cancel()
        do { _ = try await task.value; XCTFail("Cancelled handoff started") }
        catch { XCTAssertTrue(error is CancellationError) }
        XCTAssertFalse(started)
    }
    @MainActor
    func testOnlyFirstResultCompletesTheHandoff() async throws {
        let result = try await awaitHandoffOperation { finish in
            finish(.success(["conversation:desktop:session"]))
            finish(.success(["wrong-session"]))
        }
        XCTAssertEqual(result, ["conversation:desktop:session"])
    }
}
