import Foundation
import XCTest
@testable import WorkaMobileCore

final class OwnerShellTests: XCTestCase {
    private let requestId = "11111111-1111-4111-8111-111111111111"
    private func parse(_ method: String, input: [String: Any] = [:], main: Bool = true, page: String = "https://owner.example/workbench/") throws -> OwnerShellRequest {
        try OwnerShellRequest.parse(["version": 1, "requestId": requestId, "method": method, "input": input], mainFrame: main, scheme: "https", host: "owner.example", port: 443,
                                   policy: ConnectionPolicy(address: "https://owner.example", allowsLoopbackHTTP: false), pageURL: URL(string: page))
    }
    func testOnlyExactMainFrameRequestsCanAddressRegisteredConnections() throws {
        _ = try parse("desktops.open", input: ["connectionId": "opaque-a", "desktopId": "desktop-a"])
        _ = try parse("desktops.open", input: ["connectionId": "opaque-a", "notificationId": "session-reply:home"])
        _ = try parse("desktops.open", input: ["connectionId": "opaque-a", "desktopId": "desktop-a", "notificationId": "session-reply:home"])
        XCTAssertThrowsError(try parse("desktops.open", input: ["connectionId": "opaque-a"]))
        XCTAssertThrowsError(try parse("desktops.open", input: ["connectionId": "opaque-a", "notificationId": "bad\ncontrol"]))
        XCTAssertThrowsError(try parse("connections.list", main: false))
        XCTAssertThrowsError(try parse("connections.list", page: "https://owner.example/login"))
        XCTAssertThrowsError(try parse("connections.list", page: "https://other.example/workbench/"))
        XCTAssertThrowsError(try parse("desktops.open", input: ["connectionId": "https://another.example", "desktopId": "desktop-a"]))
        XCTAssertThrowsError(try parse("desktops.list", input: ["connectionId": "opaque-a", "origin": "https://another.example"]))
        XCTAssertThrowsError(try parse("connections.connect", input: ["kind": "invented"]))
        XCTAssertThrowsError(try parse("desktops.create", input: ["connectionId": "opaque-a", "name": " "]))
        XCTAssertThrowsError(try parse("desktops.visibility.set", input: ["targets": [["connectionId": "opaque-a", "desktopId": "x"], ["connectionId": "opaque-a", "desktopId": "x"]]]))
    }
    func testVersionAndRequestIdentityAreExact() throws {
        let policy = try ConnectionPolicy(address: "https://owner.example", allowsLoopbackHTTP: false)
        for version in [true, 2] as [Any] {
            XCTAssertThrowsError(try OwnerShellRequest.parse(["version": version, "requestId": requestId, "method": "connections.list", "input": [:]], mainFrame: true, scheme: "https", host: "owner.example", port: 443, policy: policy, pageURL: policy.workbenchURL))
        }
        _ = try parse("cancel")
    }
    func testBootstrapIsBoundToExactOriginAndContainsOnlyPublicSelection() throws {
        let policy = try ConnectionPolicy(address: "https://owner.example", allowsLoopbackHTTP: false)
        let script = try OwnerShellScript.source(policy: policy, identity: .init(connectionId: "opaque-a", desktopId: "</script>"))
        XCTAssertTrue(script.contains("location.origin !=="))
        XCTAssertTrue(script.contains("window.top !== window"))
        XCTAssertTrue(script.contains("workaOwner")); XCTAssertTrue(script.contains("\\u003c")); XCTAssertFalse(script.contains("</script>"))
        XCTAssertTrue(script.contains("onNotification"))
        XCTAssertFalse(script.contains("Authorization")); XCTAssertFalse(script.contains("wa_device"))
    }
}
