import Foundation
import XCTest
@testable import WorkaMobileCore

final class MiniWindowTests: XCTestCase {
    func testNewMascotPayloadRequiresSourceForContentAndPreservesAnEmptyOrReadReply() throws {
        var fields: [String: Any] = ["state": "idle", "headline": "Home", "detail": "Home", "runningCount": 0, "todoCount": 0, "online": true]
        XCTAssertNil(try NativeMiniWindowSnapshot.parse(fields).mascot)
        fields["mascot"] = ["working": false]
        XCTAssertEqual(try NativeMiniWindowSnapshot.parse(fields).mascot, MiniWindowMascot())
        let idle = MiniWindowMascot().preferredContentSize
        let waiting = MiniWindowMascot(sessionId: "home", working: true, reply: "Previous").preferredContentSize
        let replied = MiniWindowMascot(sessionId: "home", reply: "Map ready").preferredContentSize
        XCTAssertEqual(idle.width, idle.height)
        XCTAssertGreaterThan(waiting.width / waiting.height, idle.width / idle.height)
        XCTAssertLessThan(waiting.width, replied.width)
        XCTAssertLessThan(waiting.height, replied.height)
        for working in [false, true] {
            fields["mascot"] = ["working": working, "sessionId": "home", "reply": "Map ready"]
            XCTAssertEqual(try NativeMiniWindowSnapshot.parse(fields).mascot, MiniWindowMascot(sessionId: "home", working: working, reply: "Map ready"))
        }
        fields["mascot"] = ["working": true]
        XCTAssertThrowsError(try NativeMiniWindowSnapshot.parse(fields))
        fields["mascot"] = ["working": false, "reply": "Wrong desktop"]
        XCTAssertThrowsError(try NativeMiniWindowSnapshot.parse(fields))
    }

    func testSnapshotValidationAcceptsBoundedInternalHrefAndRejectsUntrustedInputs() throws {
        let valid: [String: Any] = [
            "desktopId": "desk-1",
            "desktopName": "iOS 研发",
            "state": "working",
            "headline": "Super Agent",
            "detail": "正在编译 WorkaMobile 并运行定向回归测试…",
            "runningCount": 2,
            "todoCount": 1,
            "online": true,
            "targetHref": "/~/session/home",
            "notificationId": "session-reply:home"
        ]
        let parsed = try NativeMiniWindowSnapshot.parse(valid)
        XCTAssertEqual(parsed.state, .working)
        XCTAssertEqual(parsed.runningCount, 2)
        XCTAssertEqual(parsed.todoCount, 1)
        XCTAssertEqual(parsed.targetHref, "/~/session/home")

        // Protocol-relative or external URLs must be rejected.
        var protocolRelative = valid
        protocolRelative["targetHref"] = "//evil.example/phish"
        XCTAssertThrowsError(try NativeMiniWindowSnapshot.parse(protocolRelative))

        var external = valid
        external["targetHref"] = "https://evil.example"
        XCTAssertThrowsError(try NativeMiniWindowSnapshot.parse(external))

        // Unknown fields, negative counts, empty headline, or control chars in notificationId fail closed.
        var extraField = valid
        extraField["token"] = "secret"
        XCTAssertThrowsError(try NativeMiniWindowSnapshot.parse(extraField))

        var negativeCount = valid
        negativeCount["runningCount"] = -1
        XCTAssertThrowsError(try NativeMiniWindowSnapshot.parse(negativeCount))

        var emptyHeadline = valid
        emptyHeadline["headline"] = ""
        XCTAssertThrowsError(try NativeMiniWindowSnapshot.parse(emptyHeadline))

        var controlNotif = valid
        controlNotif["notificationId"] = "bad\nid"
        XCTAssertThrowsError(try NativeMiniWindowSnapshot.parse(controlNotif))
    }

    func testSmartArmingAvoidsIdleAudioFocusWhileKeepingActiveSessionAlive() {
        let idle = NativeMiniWindowSnapshot(state: .idle, headline: "工作台", detail: "3 张便笺")
        let working = NativeMiniWindowSnapshot(state: .working, headline: "Super Agent", detail: "正在处理…", runningCount: 1)
        let attention = NativeMiniWindowSnapshot(state: .needsAttention, headline: "需要确认", detail: "请回答问题", todoCount: 1)

        // Smart mode stays disarmed when idle so background music is undisturbed.
        XCTAssertFalse(MiniWindowPresentation.shouldArm(
            supported: true, hasConnectedWorkbench: true, mode: .smart,
            manuallyPinned: false, isPictureInPictureActive: false, snapshot: idle
        ))

        // Smart mode arms automatically when working or awaiting user input.
        XCTAssertTrue(MiniWindowPresentation.shouldArm(
            supported: true, hasConnectedWorkbench: true, mode: .smart,
            manuallyPinned: false, isPictureInPictureActive: false, snapshot: working
        ))
        XCTAssertTrue(MiniWindowPresentation.shouldArm(
            supported: true, hasConnectedWorkbench: true, mode: .smart,
            manuallyPinned: false, isPictureInPictureActive: false, snapshot: attention
        ))

        // Once PiP is already floating on screen, finishing a reply (idle/unread) must NOT abruptly tear it down.
        let unread = NativeMiniWindowSnapshot(state: .unread, headline: "Super Agent", detail: "已完成修改。")
        XCTAssertTrue(MiniWindowPresentation.shouldArm(
            supported: true, hasConnectedWorkbench: true, mode: .smart,
            manuallyPinned: false, isPictureInPictureActive: true, snapshot: unread
        ))

        // Manual pin overrides off/idle until explicitly dismissed, but requires a connected workbench and PiP support.
        XCTAssertTrue(MiniWindowPresentation.shouldArm(
            supported: true, hasConnectedWorkbench: true, mode: .off,
            manuallyPinned: true, isPictureInPictureActive: false, snapshot: idle
        ))
        XCTAssertFalse(MiniWindowPresentation.shouldArm(
            supported: false, hasConnectedWorkbench: true, mode: .always,
            manuallyPinned: true, isPictureInPictureActive: false, snapshot: working
        ))
        XCTAssertFalse(MiniWindowPresentation.shouldArm(
            supported: true, hasConnectedWorkbench: false, mode: .always,
            manuallyPinned: true, isPictureInPictureActive: false, snapshot: working
        ))
    }

    func testPresentationRetainsLastGoodSnapshotDuringOfflineReconnect() {
        let snapshot = NativeMiniWindowSnapshot(
            desktopId: "d1",
            desktopName: "产品桌面",
            state: .working,
            headline: "重构接口",
            detail: "正在运行类型检查…",
            runningCount: 1,
            todoCount: 2,
            online: false
        )
        let presentation = MiniWindowPresentation.resolve(
            connectionName: "我的电脑",
            connectionStatus: .connecting,
            pageReady: true,
            pageError: nil,
            snapshot: snapshot
        )
        XCTAssertEqual(presentation.sourceTitle, "我的电脑 · 产品桌面")
        XCTAssertEqual(presentation.badgeText, "运行中")
        XCTAssertEqual(presentation.tone, .working)
        XCTAssertEqual(presentation.headline, "重构接口")
        XCTAssertEqual(presentation.detail, "正在运行类型检查…")
        XCTAssertEqual(presentation.metricsText, "重连中 · 2 待处理")
        XCTAssertFalse(presentation.isOnline)

        // Default desktop names avoid redundant "我的电脑 · 我的工作台" suffixes.
        let defaultDesk = MiniWindowPresentation.resolve(
            connectionName: "我的电脑",
            connectionStatus: .online,
            pageReady: true,
            pageError: nil,
            snapshot: NativeMiniWindowSnapshot(desktopName: "我的工作台", state: .idle, headline: "Super Agent", detail: "随时开始对话")
        )
        XCTAssertEqual(defaultDesk.sourceTitle, "我的电脑")
        XCTAssertEqual(defaultDesk.badgeText, "已就绪")
        XCTAssertTrue(defaultDesk.isOnline)
    }
}
