import Foundation
import XCTest
@testable import WorkaMobileCore

final class OwnerDesktopTests: XCTestCase {
    private let owner = "fixture-owner"
    private func catalog(_ object: [String: Any]) throws -> OwnerDesktopCatalog {
        try JSONDecoder().decode(OwnerDesktopCatalog.self, from: JSONSerialization.data(withJSONObject: object))
    }
    func testDirectoryPinsInstanceAndRejectsAmbiguousTargets() throws {
        let valid: [String: Any] = ["desktopProtocolVersion": 1, "instanceId": owner, "desktops": [
            ["id": "same", "name": "本地桌面", "archived": false], ["id": "archived", "name": "旧桌面", "archived": true]
        ]]
        XCTAssertEqual(try catalog(valid).validated(expectedInstanceId: owner).desktops.count, 2)
        XCTAssertThrowsError(try catalog(valid).validated(expectedInstanceId: "another-owner"))
        var changed = valid; changed["desktopProtocolVersion"] = 2
        XCTAssertThrowsError(try catalog(changed).validated(expectedInstanceId: owner))
        changed = valid; changed["desktops"] = [["id": "same", "name": "桌面", "archived": false], ["id": "same", "name": "重复", "archived": false]]
        XCTAssertThrowsError(try catalog(changed).validated(expectedInstanceId: owner))
        changed = valid; changed["desktops"] = [["id": "", "name": "桌面", "archived": false]]
        XCTAssertThrowsError(try catalog(changed).validated(expectedInstanceId: owner))
        changed = valid; changed["desktops"] = []
        XCTAssertTrue(try catalog(changed).validated(expectedInstanceId: owner).desktops.isEmpty)
    }

    func testCreateReplyCannotChangeOwnerOrOmitTarget() throws {
        let valid: [String: Any] = ["desktopProtocolVersion": 1, "instanceId": owner, "desktopId": "created"]
        func decode(_ value: [String: Any]) throws -> OwnerDesktopCreated {
            try JSONDecoder().decode(OwnerDesktopCreated.self, from: JSONSerialization.data(withJSONObject: value))
        }
        XCTAssertEqual(try decode(valid).validated(expectedInstanceId: owner).desktopId, "created")
        XCTAssertThrowsError(try decode(valid).validated(expectedInstanceId: "another-owner"))
        var changed = valid; changed["desktopId"] = ""
        XCTAssertThrowsError(try decode(changed).validated(expectedInstanceId: owner))
    }

    @MainActor
    func testTypedCallsUseExistingCookieFreeNativePostTransport() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [OwnerDirectoryFixture.self]
        let policy = try ConnectionPolicy(address: "https://owner-directory-fixture.example", allowsLoopbackHTTP: false)
        let client = OwnerClient(policy: policy, credential: { "temporary-test-owner" }, configuration: configuration)
        let rows = try await client.desktops(expectedInstanceId: owner)
        XCTAssertEqual(rows.desktops.first?.id, "same")
        let created = try await client.createDesktop(name: " 新桌面 ", expectedInstanceId: owner)
        XCTAssertEqual(created.desktopId, "created")
        let pending = try await client.pendingNotifications(expectedInstanceId: owner)
        XCTAssertEqual(pending.notifications.count, 1)
        XCTAssertEqual(pending.notifications.first?.id, "session-reply:home")
        XCTAssertEqual(pending.notifications.first?.payload.replySessionId, "home")
        let target = try XCTUnwrap(NotificationReplyTarget(userInfo: ["kind":"workbench", "connectionId":"conn", "desktopId":"same",
            "instanceId":owner, "notificationId":"session-reply:home", "replySessionId":"home", "occurrenceId":"occ-1"]))
        try await client.reply(to: target, text: " Send it ")
        let mascot = try await client.mascot(instance: owner, desktop: "same")
        XCTAssertEqual(mascot, MiniWindowMascot(sessionId: "home", reply: "Map ready"))
        do {
            _ = try await client.mascot(instance: owner, desktop: "another")
            XCTFail("A mascot response for another desktop must be rejected")
        } catch MobileClientError.invalidResponse {}
        do {
            _ = try await client.pendingNotifications(expectedInstanceId: "wrong-owner")
            XCTFail("Notifications from another instance must be rejected")
        } catch MobileClientError.invalidResponse {}
        do {
            _ = try await client.desktops(expectedInstanceId: "wrong-owner")
            XCTFail("A directory from another instance must be rejected")
        } catch MobileClientError.invalidResponse {}
        for name in ["  ", String(repeating: "x", count: 121)] {
            do { _ = try await client.createDesktop(name: name, expectedInstanceId: owner); XCTFail("Invalid names must not reach the transport") }
            catch MobileClientError.invalidResponse {}
        }
    }

    @MainActor
    func testConcurrentCatalogChecksShareInFlightLoadAndIsolateCancellation() async throws {
        let checks = OwnerCatalogChecks()
        let expected = try catalog(["desktopProtocolVersion": 1, "instanceId": owner, "desktops": [["id": "local-4280", "name": "本地桌面", "archived": false]]])
        var loads = 0
        var resumeLoad: CheckedContinuation<OwnerDesktopCatalog, Error>?

        let first = Task { @MainActor in
            try await checks.run("conn-local") { _ in
                loads += 1
                return try await withCheckedThrowingContinuation { resumeLoad = $0 }
            }
        }
        let second = Task { @MainActor in
            try await checks.run("conn-local") { _ in
                loads += 1
                return expected
            }
        }
        while resumeLoad == nil { await Task.yield() }
        XCTAssertTrue(checks.hasActive("conn-local"))
        do {
            _ = try await checks.run("conn-local", background: true) { _ in
                XCTFail("Background refresh must skip while a check is active")
                return expected
            }
            XCTFail("Background refresh must report skipped")
        } catch let failure as OwnerShellFailure {
            XCTAssertEqual(failure.code, "cancelled")
        }
        resumeLoad?.resume(returning: expected)
        let firstResult = try await first.value
        let secondResult = try await second.value
        XCTAssertEqual(loads, 1)
        XCTAssertEqual(firstResult.desktops.map(\.id), ["local-4280"])
        XCTAssertEqual(secondResult.desktops.map(\.id), ["local-4280"])
        XCTAssertFalse(checks.hasActive("conn-local"))

        @MainActor final class CancellationFlag { var cancelled = false }
        let sharedLoad = CancellationFlag()
        var resumeShared: CheckedContinuation<OwnerDesktopCatalog, Error>?
        let cancelledWaiter = Task { @MainActor in
            try await checks.run("conn-shared") { _ in
                try await withTaskCancellationHandler {
                    try await withCheckedThrowingContinuation { resumeShared = $0 }
                } onCancel: {
                    Task { @MainActor in sharedLoad.cancelled = true }
                }
            }
        }
        let survivingWaiter = Task { @MainActor in
            try await checks.run("conn-shared") { _ in expected }
        }
        while resumeShared == nil { await Task.yield() }
        cancelledWaiter.cancel()
        do {
            _ = try await cancelledWaiter.value
            XCTFail("Cancelled waiter must throw")
        } catch let failure as OwnerShellFailure {
            XCTAssertEqual(failure.code, "cancelled")
        }
        await Task.yield()
        XCTAssertFalse(sharedLoad.cancelled)
        resumeShared?.resume(returning: expected)
        let survived = try await survivingWaiter.value
        XCTAssertEqual(survived.desktops.map(\.id), ["local-4280"])

        var observedInvalidated: (@MainActor () -> Bool)?
        var resumeInvalidated: CheckedContinuation<OwnerDesktopCatalog, Error>?
        let staleWaiter = Task { @MainActor in
            try await checks.run("conn-renew") { context in
                observedInvalidated = context.isInvalidated
                return try await withCheckedThrowingContinuation { resumeInvalidated = $0 }
            }
        }
        while resumeInvalidated == nil { await Task.yield() }
        checks.invalidate("conn-renew")
        XCTAssertEqual(observedInvalidated?(), true)
        XCTAssertFalse(checks.hasActive("conn-renew"))
        do {
            _ = try await staleWaiter.value
            XCTFail("Invalidated waiter must throw")
        } catch let failure as OwnerShellFailure {
            XCTAssertEqual(failure.code, "cancelled")
        }
        resumeInvalidated?.resume(returning: expected)
    }
}

private final class OwnerDirectoryFixture: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { request.url?.host == "owner-directory-fixture.example" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        do {
            let url = try XCTUnwrap(request.url)
            XCTAssertEqual(request.httpMethod, "POST")
            XCTAssertNil(url.query); XCTAssertNil(url.fragment)
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer temporary-test-owner")
            XCTAssertEqual(request.value(forHTTPHeaderField: "X-Worka-Mobile-Transport"), "1")
            XCTAssertNil(request.value(forHTTPHeaderField: "Cookie"))
            var data = request.httpBody ?? Data()
            if let stream = request.httpBodyStream {
                stream.open(); defer { stream.close() }
                var bytes = [UInt8](repeating: 0, count: 1024)
                while stream.hasBytesAvailable {
                    let count = stream.read(&bytes, maxLength: bytes.count)
                    guard count >= 0 else { throw MobileClientError.invalidResponse }
                    if count == 0 { break }; data.append(contentsOf: bytes.prefix(count))
                }
            }
            let body = try JSONSerialization.jsonObject(with: data) as? [String: String]
            let responseBody: [String: Any]
            if url.path == "/remote/v1/native/desktop-list" {
                XCTAssertEqual(body, [:])
                responseBody = ["desktopProtocolVersion": 1, "instanceId": "fixture-owner", "desktops": [["id": "same", "name": "桌面", "archived": false]]]
            } else if url.path == "/remote/v1/native/notifications-pending" {
                XCTAssertEqual(body, [:])
                responseBody = ["desktopProtocolVersion": 1, "instanceId": "fixture-owner", "notifications": [
                    ["id": "session-reply:home", "occurrenceId": "occ-1", "desktopId": "same", "title": "Worka", "body": "准备就绪", "href": "/~/session/home", "updatedAt": 1000, "replySessionId":"home"]
                ]]
            } else if url.path == "/remote/v1/native/notification-reply" {
                XCTAssertEqual(body, ["instanceId":"fixture-owner", "desktopId":"same", "sessionId":"home", "notificationId":"session-reply:home", "occurrenceId":"occ-1", "text":"Send it"])
                responseBody = ["desktopProtocolVersion":1, "instanceId":"fixture-owner", "desktopId":"same", "accepted":true]
            } else if url.path == "/remote/v1/native/mascot" {
                XCTAssertEqual(body?["instanceId"], "fixture-owner")
                responseBody = ["desktopProtocolVersion":1, "instanceId":"fixture-owner", "desktopId":"same",
                    "mascot":["sessionId":"home", "reply":"Map ready", "working":false]]
            } else {
                XCTAssertEqual(url.path, "/remote/v1/native/desktop-create")
                XCTAssertEqual(body, ["name": "新桌面"])
                responseBody = ["desktopProtocolVersion": 1, "instanceId": "fixture-owner", "desktopId": "created"]
            }
            let response = try XCTUnwrap(HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json", "Set-Cookie": "fixture=unused; Path=/"]))
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: try JSONSerialization.data(withJSONObject: responseBody))
            client?.urlProtocolDidFinishLoading(self)
        } catch { client?.urlProtocol(self, didFailWithError: error) }
    }
    override func stopLoading() {}
}
