import XCTest

/// Runs only against the dedicated simulator and the loopback protocol fixture.
/// The fixture exercises native navigation/bridge behavior, not a real account,
/// a production Worka composer, or system calendar/reminder data.
final class RecoveryUITests: XCTestCase {
    @MainActor
    private func launch() throws -> XCUIApplication {
        continueAfterFailure = false
        _ = try origin
        guard let identifier = ProcessInfo.processInfo.environment["WORKA_IOS_FIXTURE_APP_ID"],
              identifier.hasPrefix("dev.worka.mobile.uitest.") else {
            throw XCTSkip("Run UITests/run-simulator-tests.py with its dedicated simulator and test bundle")
        }
        let app = XCUIApplication(bundleIdentifier: identifier)
        let landscape = ProcessInfo.processInfo.environment["WORKA_IOS_FIXTURE_ORIENTATION"] == "landscape"
        XCUIDevice.shared.orientation = landscape ? .landscapeLeft : .portrait
        app.launchArguments = ["-worka.serverAddress", ""]
        app.launch()
        let oriented = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            let frame = app.windows.firstMatch.frame
            return landscape ? frame.width > frame.height : frame.height > frame.width
        }, object: app)
        XCTAssertEqual(XCTWaiter.wait(for: [oriented], timeout: 5), .completed, "Validate the actual app window orientation")
        let geometry = XCTAttachment(string: "Expected \(landscape ? "landscape" : "portrait"); window \(app.windows.firstMatch.frame)")
        geometry.name = "window-geometry"; geometry.lifetime = .keepAlways; add(geometry)
        return app
    }

    @MainActor
    private func openConnection(_ app: XCUIApplication) {
        let field = app.textFields["pairingLink"]
        let start = app.buttons["startConnection"]
        let recover = app.buttons["恢复连接"]
        let ready = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            field.exists || (start.exists && start.isEnabled) || (recover.exists && recover.isEnabled)
        }, object: app)
        XCTAssertEqual(XCTWaiter.wait(for: [ready], timeout: 8), .completed)
        if field.exists { return }
        if start.exists && start.isEnabled { start.tap() }
        else { recover.tap() }
    }

    private var origin: String {
        get throws {
            guard let value = ProcessInfo.processInfo.environment["WORKA_IOS_FIXTURE_ORIGIN"],
                  let url = URL(string: value), url.host == "127.0.0.1", url.scheme == "http", url.port != nil,
                  url.user == nil, url.password == nil, url.query == nil, url.fragment == nil else {
                throw XCTSkip("The native fixture must use a dedicated loopback origin")
            }
            return value
        }
    }

    @MainActor
    private func fixtureMode(_ mode: String) async throws {
        var request = URLRequest(url: try XCTUnwrap(URL(string: origin + "/fixture/" + mode)))
        request.httpMethod = "POST"
        let (_, response) = try await URLSession.shared.data(for: request)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 204)
    }

    @MainActor
    private func connect(_ app: XCUIApplication) throws {
        openConnection(app)
        app.buttons["高级设置与设备权限"].tap()
        let field = app.textFields["serverAddress"]
        XCTAssertTrue(field.waitForExistence(timeout: 4))
        field.tap()
        field.typeText(try origin)
        app.buttons["connect"].tap()
    }

    @MainActor
    private func capture(_ name: String, app: XCUIApplication) {
        // Full-screen capture avoids cropped portrait bounds from app.screenshot
        // when the simulator's iPad window is already in landscape.
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    @MainActor
    func testAWelcomePairingCloseAndReturn() throws {
        let app = try launch()
        XCTAssertEqual(app.navigationBars.count, 0)
        capture("welcome", app: app)
        openConnection(app)
        let field = app.textFields["pairingLink"]
        XCTAssertTrue(field.exists)
        UIPasteboard.general.string = try origin + "/pair#wa_pair.11111111-1111-4111-8111-111111111111." + String(repeating: "A", count: 43)
        let paste = app.buttons["pastePairingLink"]
        XCTAssertTrue(paste.waitForExistence(timeout: 2))
        paste.tap()
        let pasted = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            (field.value as? String)?.hasPrefix("http://127.0.0.1:") == true
        }, object: app)
        XCTAssertEqual(XCTWaiter.wait(for: [pasted], timeout: 3), .completed)
        app.buttons["清空配对链接"].tap()
        field.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 4))
        capture("pairing-keyboard", app: app)
        app.buttons["关闭"].firstMatch.tap()
        XCTAssertTrue(app.buttons["startConnection"].waitForExistence(timeout: 4))
        XCTAssertEqual(app.navigationBars.count, 0)
        openConnection(app)
        XCTAssertTrue(app.textFields["pairingLink"].exists)
        app.buttons["关闭"].firstMatch.tap()
    }

    @MainActor
    func testBInvalidAddressRetainsFieldAndDraft() throws {
        let app = try launch()
        openConnection(app)
        app.buttons["高级设置与设备权限"].tap()
        let field = app.textFields["serverAddress"]
        field.tap()
        field.typeText("http://192.0.2.1")
        app.buttons["connect"].tap()
        XCTAssertTrue(field.waitForExistence(timeout: 4), "An invalid address must leave settings open")
        XCTAssertEqual(field.value as? String, "http://192.0.2.1")
        XCTAssertTrue(field.isHittable)
        let error = app.staticTexts.containing(NSPredicate(format: "label BEGINSWITH %@", "地址无效")).firstMatch
        XCTAssertTrue(error.isHittable, "Validation feedback must stay visible with the retained address")
        capture("invalid-address", app: app)

        let notifStatus = app.staticTexts["notificationPermissionStatus"]
        let notifButton = app.buttons["requestNotifications"]
        for _ in 0..<3 where !notifButton.exists || !notifButton.isHittable {
            app.swipeUp()
        }
        XCTAssertTrue(notifStatus.waitForExistence(timeout: 2))
        XCTAssertTrue(notifButton.exists)
        XCTAssertGreaterThanOrEqual(notifButton.frame.height, 44)

        let miniStatus = app.staticTexts["miniWindowStatus"]
        let miniButton = app.buttons["toggleMiniWindow"]
        for _ in 0..<3 where !miniButton.exists || !miniButton.isHittable {
            app.swipeUp()
        }
        XCTAssertTrue(miniStatus.waitForExistence(timeout: 2))
        XCTAssertTrue(miniButton.exists)
        XCTAssertGreaterThanOrEqual(miniButton.frame.height, 44)
        capture("mini-window-settings", app: app)
    }

    @MainActor
    func testCLoginReturnRestoresNativeMenuAndKeyboard() async throws {
        try await fixtureMode("ready")
        let app = try launch()
        try connect(app)
        let page = app.webViews.firstMatch
        XCTAssertTrue(page.staticTexts["原生接线测试页面"].waitForExistence(timeout: 8))
        XCTAssertEqual(app.navigationBars.count, 0)
        page.links["登录测试"].tap()
        XCTAssertTrue(page.buttons["返回桌面"].waitForExistence(timeout: 4))
        page.buttons["返回桌面"].tap()
        XCTAssertTrue(page.buttons["个人菜单"].waitForExistence(timeout: 4))
        page.buttons["个人菜单"].tap()
        page.buttons["账户"].tap()
        XCTAssertTrue(app.navigationBars["账户"].waitForExistence(timeout: 5), "Returning from login must restore the trusted document bridge")
        capture("account-after-login", app: app)
        app.buttons["管理连接与权限"].tap()
        XCTAssertTrue(app.navigationBars["连接与权限"].waitForExistence(timeout: 5), "Managing a computer connection must open its native settings after dismissing the account sheet")
        app.buttons["关闭"].firstMatch.tap()
        let editor = page.textFields["测试输入"]
        editor.tap()
        editor.typeText("kept draft")
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 4))
        XCTAssertEqual(editor.value as? String, "kept draft")
        XCTAssertTrue(editor.isHittable)
        capture("web-keyboard", app: app)
    }

    @MainActor
    func testDServerFailureOffersRetryAndRecovers() async throws {
        try await fixtureMode("unavailable")
        let app = try launch()
        try connect(app)
        let retry = app.buttons["重试连接"]
        XCTAssertTrue(retry.waitForExistence(timeout: 8), "A failed HTTP document must not appear connected")
        XCTAssertTrue(app.staticTexts["电脑或连接服务暂时不可用，正在自动重试。"].exists, "A policy-cancellation callback must not overwrite the HTTP failure")
        capture("server-unavailable", app: app)
        try await fixtureMode("auth-required")
        XCTAssertTrue(app.staticTexts["页面访问暂未恢复，正在重新建立连接。"].waitForExistence(timeout: 12), "A Web session error alone must not request owner pairing")
        capture("page-session-expired", app: app)
        try await fixtureMode("ready")
        XCTAssertTrue(app.webViews.firstMatch.staticTexts["原生接线测试页面"].waitForExistence(timeout: 18), "A transient failure must recover without tapping retry")
        XCTAssertFalse(retry.exists)
        XCTAssertEqual(app.navigationBars.count, 0)
        capture("recovered", app: app)
    }

    @MainActor
    func testERelaunchRestoresSavedAddressWithoutSetup() async throws {
        try await fixtureMode("ready")
        let app = try launch()
        try connect(app)
        XCTAssertTrue(app.webViews.firstMatch.staticTexts["原生接线测试页面"].waitForExistence(timeout: 8))

        app.terminate()
        // The first launch deliberately overrides the address to start empty.
        // Remove that override so this launch reads the address saved by the UI.
        app.launchArguments = []
        app.launch()

        let restored = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            app.webViews.firstMatch.staticTexts["原生接线测试页面"].exists
        }, object: app)
        let unwantedSetup = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            app.buttons["startConnection"].exists
                || app.textFields["pairingLink"].exists
                || app.navigationBars.count > 0
                || app.tabBars.count > 0
        }, object: app)
        unwantedSetup.isInverted = true
        // Observe the launch after XCUIApplication.launch returns, including
        // the recovery wait. AX polling does not detect every rendered frame.
        let result = await XCTWaiter.fulfillment(of: [restored, unwantedSetup], timeout: 8)
        capture("restored-saved-address", app: app)
        XCTAssertEqual(result, .completed, "Reopening must restore the saved connection without showing welcome, pairing settings or native navigation")
        XCTAssertTrue(app.webViews.firstMatch.staticTexts["原生接线测试页面"].isHittable)
        XCTAssertFalse(app.buttons["startConnection"].exists)
        XCTAssertFalse(app.textFields["pairingLink"].exists)
        XCTAssertEqual(app.navigationBars.count, 0)
        XCTAssertEqual(app.tabBars.count, 0)
    }

    @MainActor
    func testFMiniWindowBridgeAndBackgroundTransition() async throws {
        try await fixtureMode("ready")
        let app = try launch()
        try connect(app)
        let page = app.webViews.firstMatch
        XCTAssertTrue(page.staticTexts["原生接线测试页面"].waitForExistence(timeout: 8))

        let editor = page.textFields["测试输入"]
        editor.tap()
        editor.typeText("pip draft")
        XCTAssertEqual(editor.value as? String, "pip draft")

        page.buttons["个人菜单"].tap()
        let openMini = page.buttons["开启小窗"]
        XCTAssertTrue(openMini.waitForExistence(timeout: 3))
        openMini.tap()

        let unsupported = page.staticTexts["mini:unsupported:idle"]
        let pinned = page.staticTexts["mini:supported:pinned"]
        let reported = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            unsupported.exists || pinned.exists
        }, object: page)
        XCTAssertEqual(XCTWaiter.wait(for: [reported], timeout: 4), .completed)
        let supported = pinned.exists
        XCTAssertFalse(app.buttons["floatingMiniWindowCard"].exists)
        XCTAssertTrue(page.buttons["个人菜单"].isHittable)
        XCUIDevice.shared.press(.home)
        app.activate()
        XCTAssertTrue(page.staticTexts["原生接线测试页面"].waitForExistence(timeout: 5))
        XCTAssertEqual(editor.value as? String, "pip draft")
        XCTAssertFalse(app.buttons["floatingMiniWindowCard"].exists)

        let accountEntry = page.buttons["账户"]
        for _ in 0..<3 where !accountEntry.exists || !accountEntry.isHittable {
            page.buttons["个人菜单"].tap()
            _ = accountEntry.waitForExistence(timeout: 1.5)
        }
        XCTAssertTrue(accountEntry.exists)
        accountEntry.tap()
        XCTAssertTrue(app.navigationBars["账户"].waitForExistence(timeout: 5))
        let accountToggle = app.buttons["accountToggleMiniWindow"]
        for _ in 0..<2 where !accountToggle.exists {
            app.swipeUp()
        }
        XCTAssertTrue(accountToggle.waitForExistence(timeout: 3))
        XCTAssertEqual(accountToggle.isEnabled, supported)
        XCTAssertGreaterThanOrEqual(accountToggle.frame.height, 44)
        capture("account-mini-window", app: app)
        app.buttons["关闭"].firstMatch.tap()
    }

    @MainActor
    func testYCancelledPairingWaitPreservesPreviousPairing() async throws {
        let app = try launch()
        openConnection(app)
        let field = app.textFields["pairingLink"]
        let prefix = try origin + "/pair#wa_pair.11111111-1111-4111-8111-111111111111."
        field.tap(); field.typeText(prefix + String(repeating: "A", count: 43))
        app.buttons["申请连接"].tap()
        XCTAssertTrue(app.buttons["重新核对连接"].waitForExistence(timeout: 8))
        let polling = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            app.staticTexts["pairingStatus"].label == "等待电脑批准连接"
        }, object: app)
        XCTAssertEqual(XCTWaiter.wait(for: [polling], timeout: 8), .completed)
        let verificationCode = app.staticTexts["pairingVerificationCode"]
        XCTAssertEqual(verificationCode.label, "22222222", "Automatic approval checks must not erase the code needed to verify this request on the computer")
        XCTAssertTrue(verificationCode.isHittable)
        capture("pairing-code-after-poll", app: app)
        field.tap(); field.typeText(prefix + String(repeating: "D", count: 43))
        app.buttons["申请连接"].tap()
        app.buttons["关闭"].firstMatch.tap()
        XCTAssertTrue(app.buttons["startConnection"].waitForExistence(timeout: 4))
        try await fixtureMode("drain")
        openConnection(app)
        XCTAssertTrue(app.buttons["重新核对连接"].waitForExistence(timeout: 5), "The earlier pending pairing remains available after cancelling a replacement claim")
        XCTAssertEqual(app.webViews.count, 0, "Cancelling a pending claim cannot open an unapproved owner")
        capture("pairing-cancel-retained", app: app)
    }

    @MainActor
    func testZFailedNewPairingPreservesPreviousPairing() throws {
        let app = try launch()
        openConnection(app)
        let field = app.textFields["pairingLink"]
        let prefix = try origin + "/pair#wa_pair.11111111-1111-4111-8111-111111111111."
        field.tap()
        field.typeText(prefix + String(repeating: "A", count: 43))
        app.buttons["申请连接"].tap()
        let previous = app.buttons["重新核对连接"]
        XCTAssertTrue(previous.waitForExistence(timeout: 8))
        field.tap()
        field.typeText(prefix + String(repeating: "C", count: 43))
        app.buttons["申请连接"].tap()
        XCTAssertTrue(app.staticTexts["配对未完成，请重新生成邀请并重试"].waitForExistence(timeout: 8))
        XCTAssertTrue(previous.exists, "A failed replacement claim must preserve the previous pairing")
        capture("pairing-failure-retained", app: app)
        app.buttons["关闭"].firstMatch.tap()
        XCTAssertTrue(app.buttons["startConnection"].waitForExistence(timeout: 4))
    }
}
