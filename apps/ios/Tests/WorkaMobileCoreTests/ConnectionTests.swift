import XCTest
@testable import WorkaMobileCore

final class ConnectionTests: XCTestCase {
    func testLocalOriginsAndMainFrameIsolation() throws {
        let policy = try ConnectionPolicy(address: "http://127.0.0.1:43123", allowsLoopbackHTTP: true)
        XCTAssertTrue(policy.permitsNavigation(to: URL(string: "http://127.0.0.1:43123/workbench/")!, mainFrame: true))
        XCTAssertTrue(policy.permitsNavigation(to: URL(string: "http://localhost:43123/note")!, mainFrame: false))
        XCTAssertFalse(policy.permitsNavigation(to: URL(string: "http://localhost:43123/note")!, mainFrame: true))
        XCTAssertFalse(policy.permitsNavigation(to: URL(string: "http://127.0.0.1:43124/")!, mainFrame: false))
        XCTAssertFalse(policy.permitsNavigation(to: URL(string: "https://external.example/")!, mainFrame: true))
    }
    func testNoCredentialsOrReleaseHTTP() throws {
        for address in ["http://127.0.0.1:43123", "https://user:secret@example.com", "https://example.com/?token=secret", "https://example.com/#secret", "file:///tmp/worka", "https://example.com/unexpected"] {
            XCTAssertThrowsError(try ConnectionPolicy(address: address, allowsLoopbackHTTP: false))
        }
        XCTAssertThrowsError(try ConnectionPolicy(address: "http://192.0.2.1", allowsLoopbackHTTP: true))
        let policy = try ConnectionPolicy(address: "https://example.com/workbench/", allowsLoopbackHTTP: false)
        XCTAssertEqual(policy.workbenchURL.absoluteString, "https://example.com/workbench/")
        XCTAssertEqual(policy.workbenchURL(desktopId: "legacy-desktop").absoluteString, "https://example.com/workbench/?desktop=legacy-desktop")
        XCTAssertTrue(policy.permitsNativeBridge(on: policy.workbenchURL(desktopId: "legacy-desktop")))
        XCTAssertEqual(policy.workbenchURL(desktopId: "bad\ntarget").absoluteString, "https://example.com/workbench/")
    }
}
