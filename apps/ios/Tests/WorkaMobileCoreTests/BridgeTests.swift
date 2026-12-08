import XCTest
@testable import WorkaMobileCore
final class BridgeTests: XCTestCase {
    private let id = "33333333-3333-4333-8333-333333333333"
    func testOnlyExactMainFrameAndWhitelistedMethodsAreAccepted() throws {
        let policy = try ConnectionPolicy(address: "https://worka.example", allowsLoopbackHTTP: false)
        func parse(_ body: Any, frame: Bool = true, scheme: String = "https", host: String = "worka.example", port: Int = 0) throws -> NativeBridgeRequest {
            try NativeBridgeRequest.parse(body, mainFrame: frame, scheme: scheme, host: host, port: port, policy: policy, pageURL: policy.workbenchURL)
        }
        XCTAssertEqual(try parse(["method":"getClientInfo"]), .getClientInfo)
        XCTAssertEqual(try parse(["method":"openSettings"], port: 443), .openSettings)
        XCTAssertEqual(try parse(["method":"openAccount"]), .openAccount)
        XCTAssertEqual(try parse(["method":"openTasks"]), .openTasks)
        XCTAssertEqual(try parse(["method":"openPendingAction", "requestId":id]), .openPendingAction(id))
        XCTAssertThrowsError(try parse(["method":"getClientInfo"], frame: false))
        XCTAssertThrowsError(try parse(["method":"getClientInfo"], host: "worka.example.attacker"))
        XCTAssertThrowsError(try parse(["method":"getClientInfo"], scheme: "http"))
        XCTAssertThrowsError(try parse(["method":"getClientInfo"], port: 444))
        for body: [String: Any] in [["method":"execute","requestId":id], ["method":"openPendingAction","requestId":id,"title":"untrusted"], ["method":"openPendingAction","requestId":"../other"], ["method":"openSettings","token":"injected"]] {
            XCTAssertThrowsError(try parse(body))
        }
        for method in ["openAccount", "openTasks"] {
            XCTAssertThrowsError(try parse(["method":method], frame: false))
            XCTAssertThrowsError(try parse(["method":method], host: "worka.example.attacker"))
            XCTAssertThrowsError(try parse(["method":method, "token":"injected"]))
            XCTAssertThrowsError(try NativeBridgeRequest.parse(["method":method], mainFrame: true, scheme: "https", host: "worka.example", port: 443, policy: policy, pageURL: policy.baseURL.appendingPathComponent("share/anything")))
        }
    }
    func testSameOriginGuestSharePreviewAndNoteDocumentsCannotUseBridge() throws {
        let policy = try ConnectionPolicy(address: "https://worka.example", allowsLoopbackHTTP: false)
        for path in ["/share/anything", "/remote/v1/view/anything/index.html", "/workbench/notes/note/view/", "/workbench/components/plugin/view/index.html", "/workbench/native", "/workbench/../share/anything"] {
            XCTAssertThrowsError(try NativeBridgeRequest.parse(["method":"getClientInfo"], mainFrame: true, scheme: "https", host: "worka.example", port: 443, policy: policy, pageURL: policy.baseURL.appendingPathComponent(path)))
        }
        XCTAssertThrowsError(try NativeBridgeRequest.parse(["method":"getClientInfo"], mainFrame: true, scheme: "https", host: "worka.example", port: 443, policy: policy))
    }
    func testLoopbackNoteFrameNeverGetsNativeBridge() throws {
        let policy = try ConnectionPolicy(address: "http://127.0.0.1:43123", allowsLoopbackHTTP: true)
        XCTAssertThrowsError(try NativeBridgeRequest.parse(["method":"openSettings"], mainFrame: false, scheme: "http", host: "localhost", port: 43123, policy: policy))
        XCTAssertThrowsError(try NativeBridgeRequest.parse(["method":"openSettings"], mainFrame: true, scheme: "http", host: "localhost", port: 43123, policy: policy))
    }
    func testAppearanceIsLimitedToTrustedMainFrameAndExactValues() throws {
        let policy = try ConnectionPolicy(address: "https://worka.example", allowsLoopbackHTTP: false)
        func parse(_ body: Any, frame: Bool = true, host: String = "worka.example", path: String = "workbench/") throws -> NativeBridgeRequest {
            try NativeBridgeRequest.parse(body, mainFrame: frame, scheme: "https", host: host, port: 443, policy: policy, pageURL: policy.baseURL.appendingPathComponent(path))
        }
        for appearance in [NativeAppearance.system, .light, .dark] {
            XCTAssertEqual(try parse(["method":"setAppearance", "appearance":appearance.rawValue]), .setAppearance(appearance))
        }
        let request = ["method":"setAppearance", "appearance":"dark"]
        XCTAssertThrowsError(try parse(request, frame: false))
        XCTAssertThrowsError(try parse(request, host: "worka.example.attacker"))
        XCTAssertThrowsError(try parse(request, path: "share/anything"))
        for body: [String: Any] in [["method":"setAppearance"], ["method":"setAppearance", "appearance":"auto"], ["method":"setAppearance", "appearance":true], ["method":"setAppearance", "appearance":"light", "token":"injected"]] {
            XCTAssertThrowsError(try parse(body))
        }
        let validPayload: [String: Any] = ["id": "session-reply:home", "occurrenceId": "occ-1", "desktopId": "desk-1", "title": "Worka", "body": "已完成", "href": "/~/session/home"]
        XCTAssertEqual(
            try parse(["method": "deliverNotification", "notification": validPayload]),
            .deliverNotification(.init(id: "session-reply:home", occurrenceId: "occ-1", desktopId: "desk-1", title: "Worka", body: "已完成", href: "/~/session/home"))
        )
        XCTAssertEqual(
            try parse(["method": "seedNotifications", "notifications": [["id": "n1", "occurrenceId": "o1"]]]),
            .seedNotifications([.init(id: "n1", occurrenceId: "o1")])
        )
        XCTAssertEqual(
            try parse(["method": "clearNotifications", "ids": ["n1", "n2"]]),
            .clearNotifications(["n1", "n2"])
        )
        XCTAssertThrowsError(try parse(["method": "deliverNotification", "notification": validPayload], frame: false))
        XCTAssertThrowsError(try parse(["method": "deliverNotification", "notification": ["id": "bad\nid", "occurrenceId": "o1", "title": "t", "body": "b"]]))
        XCTAssertThrowsError(try parse(["method": "deliverNotification", "notification": ["id": "n1", "occurrenceId": "o1", "title": "t", "body": "b", "extra": 1]]))

        XCTAssertEqual(try parse(["method": "toggleMiniWindow"]), .toggleMiniWindow)
        XCTAssertEqual(try parse(["method": "setMiniWindowMode", "mode": "smart"]), .setMiniWindowMode(.smart))
        XCTAssertEqual(try parse(["method": "setMiniWindowMode", "mode": "always"]), .setMiniWindowMode(.always))
        XCTAssertEqual(try parse(["method": "setMiniWindowMode", "mode": "off"]), .setMiniWindowMode(.off))
        let miniSnapshot: [String: Any] = [
            "state": "needs-attention",
            "headline": "需要你的确认",
            "detail": "请选择一个方案继续",
            "runningCount": 0,
            "todoCount": 1,
            "online": true,
            "targetHref": "/~/session/s1"
        ]
        XCTAssertEqual(
            try parse(["method": "syncMiniWindow", "snapshot": miniSnapshot]),
            .syncMiniWindow(.init(state: .needsAttention, headline: "需要你的确认", detail: "请选择一个方案继续", runningCount: 0, todoCount: 1, online: true, targetHref: "/~/session/s1"))
        )
        XCTAssertThrowsError(try parse(["method": "toggleMiniWindow"], frame: false))
        XCTAssertThrowsError(try parse(["method": "setMiniWindowMode", "mode": "invalid"]))
        XCTAssertThrowsError(try parse(["method": "syncMiniWindow", "snapshot": miniSnapshot], frame: false))
    }
}
