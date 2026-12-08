import Foundation
import XCTest
@testable import WorkaMobileCore

final class PagingTests: XCTestCase {
    func testCursorValidation() throws {
        for cursor in ["0", "-1", "01", "1.0", " 1", "١", "9007199254740992"] {
            XCTAssertThrowsError(try MobileClient.cursor(cursor))
        }
        XCTAssertEqual(try MobileClient.cursor("9007199254740991"), 9_007_199_254_740_991)
    }
    func testPaginationAgainstDisposableConnector() async throws {
        let environment = ProcessInfo.processInfo.environment
        guard let address = environment["WORKA_MOBILE_PAGING_URL"], let token = environment["WORKA_MOBILE_PAGING_TOKEN"],
              let oldest = environment["WORKA_MOBILE_PAGING_OLDEST"] else { throw XCTSkip("Requires disposable pagination fixture") }
        let client = MobileClient(policy: try ConnectionPolicy(address: address, allowsLoopbackHTTP: true), credential: { token })
        let first = try await client.actionPage()
        XCTAssertEqual(first.actions.count, 50)
        let second = try await client.actionPage(before: XCTUnwrap(first.nextCursor))
        let third = try await client.actionPage(before: XCTUnwrap(second.nextCursor))
        XCTAssertEqual(third.actions.count, 21)
        XCTAssertNil(third.nextCursor)
        XCTAssertEqual(Set((first.actions + second.actions + third.actions).map(\.envelope.requestId)).count, 121)
        let poll = try await client.pollActions()
        XCTAssertEqual(poll.actions.count, 86)
        XCTAssertEqual(poll.actions.filter { $0.status == .pending }.count, 61)
        XCTAssertNotNil(poll.actions.first { $0.envelope.requestId == oldest })
        XCTAssertEqual(poll.nextCursor, first.nextCursor)
        try await client.cancel(requestId: oldest)
        let updated = try await client.pollActions(previous: poll.actions)
        XCTAssertEqual(updated.actions.first { $0.envelope.requestId == oldest }?.status, .cancelled)
        XCTAssertEqual(updated.actions.filter { $0.status == .pending }.count, 60)
        if environment["WORKA_MOBILE_PAGING_RETENTION"] == "1" {
            var request = URLRequest(url: URL(string: address)!.appendingPathComponent("__fixture-retire"))
            request.httpMethod = "POST"; request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
            let (_, response) = try await URLSession.shared.data(for: request)
            XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
            // Use the old pending view: GET now returns 410, but retirement must
            // not prevent syncing the remaining live actions.
            let retired = try await client.pollActions(previous: poll.actions)
            XCTAssertNil(retired.actions.first { $0.envelope.requestId == oldest })
            XCTAssertEqual(retired.actions.count, 60)
        }
    }
}
