import Foundation
import XCTest
@testable import WorkaMobileCore

@MainActor
final class ReminderFetchDeadlineTests: XCTestCase {
    func testTimeoutCancelsAndLateCompletionCannotResumeAgain() async {
        var pending: ReminderFetchDeadline?
        var cancellations = 0
        let result: String? = await withCheckedContinuation { continuation in
            let request = ReminderFetchDeadline(continuation); pending = request
            request.arm(after: .milliseconds(5)) { cancellations += 1 }
        }
        XCTAssertNil(result); XCTAssertEqual(cancellations, 1)
        pending?.finish("late-object")
        pending?.finish(nil)
        XCTAssertEqual(cancellations, 1)
    }
    func testCompletionWinsAndDisarmsCancellation() async throws {
        var cancellations = 0
        let result: String? = await withCheckedContinuation { continuation in
            let request = ReminderFetchDeadline(continuation)
            request.arm(after: .milliseconds(5)) { cancellations += 1 }
            request.finish("saved-object")
            request.finish("duplicate-callback")
        }
        try await Task.sleep(for: .milliseconds(20))
        XCTAssertEqual(result, "saved-object"); XCTAssertEqual(cancellations, 0)
    }
}
