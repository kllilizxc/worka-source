import Foundation
import XCTest
@testable import WorkaMobileCore

final class NotificationTests: XCTestCase {
    func testOnlyDeliveredConversationIdentityCanBeUsedForTextReply() throws {
        var info = NotificationOpenTarget.workbench(connectionId: "conn-a", desktopId: "desk", notificationId: "session-reply:home", href: "/~/session/other").userInfo()
        XCTAssertNil(NotificationReplyTarget(userInfo: info))
        info.merge(["replySessionId": "home", "instanceId": "host", "occurrenceId": "first"]) { _, new in new }
        let target = try XCTUnwrap(NotificationReplyTarget(userInfo: info))
        XCTAssertEqual(try target.requestBody("  Send the map\n"), ["sessionId": "home", "instanceId": "host", "desktopId": "desk",
            "notificationId": "session-reply:home", "occurrenceId": "first", "text": "Send the map"])
        XCTAssertThrowsError(try target.requestBody("   "))
        XCTAssertThrowsError(try target.requestBody(String(repeating: "🧭", count: 1001)))
        info["replySessionId"] = "other"
        XCTAssertNil(NotificationReplyTarget(userInfo: info))
        info["notificationId"] = "session-input:pick"
        XCTAssertNil(NotificationReplyTarget(userInfo: info))
    }

    func testDeduplicationSuppressesRepeatedOccurrenceAndAlertsOnPromotionOrNewOccurrence() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("worka-notif-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let file = dir.appendingPathComponent("delivered.json")

        let store = NotificationDeduplicationStore(fileURL: file, maxEntries: 32)
        // Initial foreground seed marks seen without alerting.
        try await store.seed(connectionId: "conn-a", items: [.init(id: "session-reply:home", occurrenceId: "occ-1")])
        let replayed = try await store.record(connectionId: "conn-a", notificationId: "session-reply:home", occurrenceId: "occ-1")
        XCTAssertFalse(replayed)

        // New occurrence on the same key alerts once and persists across reload.
        let fresh = try await store.record(connectionId: "conn-a", notificationId: "session-reply:home", occurrenceId: "occ-2")
        XCTAssertTrue(fresh)

        let reloaded = NotificationDeduplicationStore(fileURL: file, maxEntries: 32)
        let afterReload = try await reloaded.record(connectionId: "conn-a", notificationId: "session-reply:home", occurrenceId: "occ-2")
        XCTAssertFalse(afterReload)

        // Same notification key on a different paired computer remains independent.
        let otherComputer = try await reloaded.record(connectionId: "conn-b", notificationId: "session-reply:home", occurrenceId: "occ-2")
        XCTAssertTrue(otherComputer)

        // Revoking conn-a purges its tracked identifiers without affecting conn-b.
        let revokedIds = try await reloaded.revokeConnection("conn-a")
        XCTAssertEqual(revokedIds, [NotificationDeduplicationStore.requestIdentifier(connectionId: "conn-a", notificationId: "session-reply:home")])
        let connBStillSeen = try await reloaded.record(connectionId: "conn-b", notificationId: "session-reply:home", occurrenceId: "occ-2")
        XCTAssertFalse(connBStillSeen)
    }

    func testUserInfoRoundTripsAndRejectsUntrustedFields() {
        let workbench = NotificationOpenTarget.workbench(
            connectionId: "conn-1",
            desktopId: "desk-1",
            notificationId: "session-reply:home",
            href: "/~/session/home"
        )
        XCTAssertEqual(NotificationOpenTarget(userInfo: workbench.userInfo()), workbench)

        let tasks = NotificationOpenTarget.deviceTasks(
            origin: "https://worka.example/",
            requestId: "33333333-3333-4333-8333-333333333333"
        )
        XCTAssertEqual(NotificationOpenTarget(userInfo: tasks.userInfo()), tasks)
        XCTAssertEqual(NotificationOpenTarget(userInfo: NotificationOpenTarget.deviceSettings.userInfo()), .deviceSettings)

        XCTAssertNil(NotificationOpenTarget(userInfo: ["kind": "workbench", "connectionId": "https://bad", "notificationId": "n"]))
        XCTAssertNil(NotificationOpenTarget(userInfo: ["kind": "workbench", "connectionId": "conn-1", "notificationId": "bad\ncontrol"]))
        XCTAssertNil(NotificationOpenTarget(userInfo: ["kind": "deviceTasks", "origin": "https://worka.example/", "requestId": "not-a-uuid"]))
    }

    func testLaunchLocationPreservesSearchOrInjectsEscapedNotificationParam() throws {
        let policy = try ConnectionPolicy(address: "https://owner.example", allowsLoopbackHTTP: false)
        let notifScript = try XCTUnwrap(WorkbenchLaunchLocation.userScriptSource(
            policy: policy,
            notificationId: "notice:</script>",
            recoveryHash: "#/notes/ignored",
            restoreRoute: true
        ))
        XCTAssertTrue(notifScript.contains("params.set('notification'"), "GOT: \(notifScript)")
        XCTAssertTrue(notifScript.contains("\\u003c"), "GOT: \(notifScript)")
        XCTAssertFalse(notifScript.contains("</script>"))
        XCTAssertFalse(notifScript.contains("notes/ignored"))

        let recoveryScript = try XCTUnwrap(WorkbenchLaunchLocation.userScriptSource(
            policy: policy,
            notificationId: nil,
            recoveryHash: "#/notes/n1",
            restoreRoute: true
        ))
        XCTAssertTrue(recoveryScript.contains("location.pathname+location.search+"))
        XCTAssertNil(try WorkbenchLaunchLocation.userScriptSource(
            policy: policy,
            notificationId: nil,
            recoveryHash: "#/notes/n1",
            restoreRoute: false
        ))
    }

    func testBackgroundRefreshIdentifierMatchesSideStoreResignedBundle() {
        // SideStore appends Team ID to CFBundleIdentifier while Info.plist keeps original BGTaskSchedulerPermittedIdentifiers.
        XCTAssertEqual(
            NotificationRefreshIdentifier.resolve(
                infoDictionary: ["BGTaskSchedulerPermittedIdentifiers": ["dev.worka.mobile.notifications-refresh"]],
                bundleIdentifier: "dev.worka.mobile.XB77X85943"
            ),
            "dev.worka.mobile.notifications-refresh"
        )
        // Exact bundle match wins when multiple permitted identifiers exist.
        XCTAssertEqual(
            NotificationRefreshIdentifier.resolve(
                infoDictionary: ["BGTaskSchedulerPermittedIdentifiers": ["dev.worka.mobile.notifications-refresh", "dev.worka.mobile.beta.notifications-refresh"]],
                bundleIdentifier: "dev.worka.mobile.beta"
            ),
            "dev.worka.mobile.beta.notifications-refresh"
        )
        // Missing or unexpanded plist entries return nil cleanly.
        XCTAssertNil(
            NotificationRefreshIdentifier.resolve(
                infoDictionary: ["BGTaskSchedulerPermittedIdentifiers": ["$(PRODUCT_BUNDLE_IDENTIFIER).notifications-refresh"]],
                bundleIdentifier: "dev.worka.mobile"
            )
        )
    }
}
