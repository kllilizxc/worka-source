import XCTest
@testable import WorkaMobileCore

final class NativeDocumentTrustTests: XCTestCase {
    func testLoginReturnReestablishesOnlyTheTrustedDocument() throws {
        let policy = try ConnectionPolicy(address: "https://owner.example", allowsLoopbackHTTP: false)
        var trust = NativeDocumentTrust()
        XCTAssertFalse(trust.permits(frameURL: policy.workbenchURL, policy: policy))
        trust.beginNavigation()
        trust.commit(policy.workbenchURL)
        XCTAssertTrue(trust.permits(frameURL: policy.workbenchURL, policy: policy))
        trust.beginNavigation()
        XCTAssertFalse(trust.permits(frameURL: policy.workbenchURL, policy: policy))
        trust.commit(policy.baseURL.appendingPathComponent("login"))
        XCTAssertFalse(trust.permits(frameURL: policy.workbenchURL, policy: policy))
        trust.beginNavigation()
        trust.commit(policy.workbenchURL)
        XCTAssertTrue(trust.permits(frameURL: policy.workbenchURL, policy: policy))
    }

    func testFailedLoadResumesRetainedPageButInvalidatesOldCallbacks() throws {
        let policy = try ConnectionPolicy(address: "https://owner.example", allowsLoopbackHTTP: false)
        var trust = NativeDocumentTrust()
        trust.beginNavigation(); trust.commit(policy.workbenchURL)
        let oldReply = trust.revision
        trust.beginNavigation(); trust.navigationFailed()
        XCTAssertNotEqual(oldReply, trust.revision)
        XCTAssertTrue(trust.permits(frameURL: policy.workbenchURL, policy: policy))
        trust.close()
        XCTAssertFalse(trust.permits(frameURL: policy.workbenchURL, policy: policy))
    }

    func testGuestFramesAndAnotherOwnerCannotBorrowDocumentTrust() throws {
        let policy = try ConnectionPolicy(address: "https://owner.example", allowsLoopbackHTTP: false)
        var trust = NativeDocumentTrust()
        trust.beginNavigation(); trust.commit(policy.workbenchURL)
        for address in ["https://other.example/workbench/", "https://owner.example/share/abc", "https://owner.example/workbench/native", "https://owner.example/remote/v1/view/abc/index.html"] {
            XCTAssertFalse(trust.permits(frameURL: URL(string: address), policy: policy))
        }
        let other = try ConnectionPolicy(address: "https://other.example", allowsLoopbackHTTP: false)
        XCTAssertFalse(trust.permits(frameURL: other.workbenchURL, policy: other))
        trust.beginNavigation(); trust.commit(policy.baseURL.appendingPathComponent("share/abc"))
        XCTAssertFalse(trust.permits(frameURL: policy.workbenchURL, policy: policy))
    }
}
