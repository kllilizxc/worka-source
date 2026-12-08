import XCTest
@testable import WorkaMobileCore

final class WorkbenchLifecycleTests: XCTestCase {
    let expected = OwnerPageIdentity(connectionId: "source", desktopId: "desktop")
    func signal(_ generation: String = "document-1", desktop: String = "desktop") -> [String: Any] {
        ["version": 1, "method": "workbench.readable", "generation": generation, "connectionId": "source", "desktopId": desktop]
    }
    func testReadableMatchesDocumentAndDestinationNotJustOrigin() throws {
        XCTAssertEqual(try WorkbenchReadable.parse(signal(), generation: "document-1", expectedIdentity: expected).identity, expected)
        XCTAssertThrowsError(try WorkbenchReadable.parse(signal("previous-document"), generation: "document-1", expectedIdentity: expected))
        XCTAssertThrowsError(try WorkbenchReadable.parse(signal(), generation: nil, expectedIdentity: expected))
        XCTAssertThrowsError(try WorkbenchReadable.parse(signal(desktop: "other"), generation: "document-1", expectedIdentity: expected))
        XCTAssertThrowsError(try WorkbenchReadable.parse(signal(), generation: "document-1", expectedIdentity: .init(connectionId: "other", desktopId: "desktop")))
        var invalid = signal(); invalid["version"] = true
        XCTAssertThrowsError(try WorkbenchReadable.parse(invalid, generation: "document-1", expectedIdentity: expected))
        invalid = signal(); invalid["method"] = "commands.invoke"
        XCTAssertThrowsError(try WorkbenchReadable.parse(invalid, generation: "document-1", expectedIdentity: expected))
    }
    func testFirstActualDesktopCanBeSelectedButMissingContentCannot() throws {
        let first = OwnerPageIdentity(connectionId: "source")
        XCTAssertEqual(try WorkbenchReadable.parse(signal(), generation: "document-1", expectedIdentity: first).identity, expected)
        var missing = signal(); missing["desktopId"] = nil
        XCTAssertThrowsError(try WorkbenchReadable.parse(missing, generation: "document-1", expectedIdentity: first))
        XCTAssertThrowsError(try WorkbenchReadable.parse(signal(desktop: ""), generation: "document-1", expectedIdentity: first))
    }
    func testUnpairedEntryCannotClaimAnOwner() throws {
        let signal: [String: Any] = ["version": 1, "method": "workbench.readable", "generation": "document-1"]
        XCTAssertNil(try WorkbenchReadable.parse(signal, generation: "document-1", expectedIdentity: nil).identity)
        XCTAssertThrowsError(try WorkbenchReadable.parse(self.signal(), generation: "document-1", expectedIdentity: nil))
    }
    func testBackoffAndCrashLoopBoundSurviveQuickReadiness() {
        var policy = WorkbenchRecoveryPolicy()
        XCTAssertEqual((0..<8).map { _ in policy.nextDelay() }, [0.5, 1, 2, 4, 8, 15, 15, 15])
        for time in [0.0, 1, 2] { XCTAssertTrue(policy.allowsProcessRecovery(at: time)); policy.readable() }
        XCTAssertFalse(policy.allowsProcessRecovery(at: 3))
        XCTAssertTrue(policy.allowsProcessRecovery(at: 63))
        XCTAssertEqual(policy.nextDelay(), 0.5)
    }
    func testNetworkAndVersionFailureNeverRequestPairing() {
        for error in [URLError(.timedOut), URLError(.notConnectedToInternet), URLError(.cannotConnectToHost)] {
            let safe = OwnerShellFailure.recovering(error)
            XCTAssertNotEqual(safe.code, "auth-required"); XCTAssertTrue(WorkbenchRecoveryPolicy.retries(safe))
        }
        XCTAssertEqual(OwnerShellFailure.recovering(MobileClientError.http(401)).code, "auth-required")
        XCTAssertEqual(OwnerShellFailure.recovering(MobileClientError.protocolMismatch).code, "version-incompatible")
        XCTAssertFalse(WorkbenchRecoveryPolicy.retries(.recovering(MobileClientError.protocolMismatch)))
        XCTAssertEqual(OwnerShellFailure.recovering(URLError(.timedOut), mutation: true).code, "unconfirmed")
        XCTAssertFalse(WorkbenchRecoveryPolicy.retries(.recovering(URLError(.timedOut), mutation: true)))
    }
}
