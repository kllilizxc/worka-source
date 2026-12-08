import XCTest

/// Actual Swift registry and WebView navigation against the published native
/// gateway/authority in two temporary owners. The page is a protocol carrier;
/// this does not assert production composer, WS/upload, relay or device signing.
final class OwnerNavigationUITests: XCTestCase {
    private func origin(_ kind: String) throws -> String {
        let key = kind == "local" ? "WORKA_IOS_FIXTURE_ORIGIN" : "WORKA_IOS_FIXTURE_CLOUD_ORIGIN"
        guard let value = ProcessInfo.processInfo.environment[key], let url = URL(string: value),
              url.scheme == "http", url.host == "127.0.0.1", url.port != nil, url.user == nil, url.password == nil,
              url.query == nil, url.fragment == nil else { throw XCTSkip("Run the isolated simulator runner with --suite owners") }
        return value
    }
    @MainActor
    private func launch() throws -> XCUIApplication {
        continueAfterFailure = true
        XCTAssertNotEqual(try origin("local"), try origin("cloud"))
        guard let identifier = ProcessInfo.processInfo.environment["WORKA_IOS_FIXTURE_APP_ID"], identifier.hasPrefix("dev.worka.mobile.uitest.") else { throw XCTSkip("A separate synthetic test bundle is required") }
        let app = XCUIApplication(bundleIdentifier: identifier)
        let landscape = ProcessInfo.processInfo.environment["WORKA_IOS_FIXTURE_ORIENTATION"] == "landscape"
        XCUIDevice.shared.orientation = landscape ? .landscapeLeft : .portrait
        app.launchArguments = ["-worka.serverAddress", ""]
        app.launch()
        let expected = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            let frame = app.windows.firstMatch.frame
            return landscape ? frame.width > frame.height : frame.height > frame.width
        }, object: app)
        XCTAssertEqual(XCTWaiter.wait(for: [expected], timeout: 5), .completed)
        return app
    }
    @MainActor
    private func control(_ kind: String, _ action: String, input: [String: String] = [:]) async throws -> [String: Any] {
        var request = URLRequest(url: try XCTUnwrap(URL(string: origin(kind) + "/fixture/" + action)))
        request.httpMethod = "POST"; request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: input)
        let (data, response) = try await URLSession.shared.data(for: request)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }
    @MainActor
    private func replace(_ field: XCUIElement, with text: String) {
        XCTAssertTrue(field.waitForExistence(timeout: 5)); field.tap()
        let count = (field.value as? String)?.count ?? 0
        field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: count) + text)
    }
    @MainActor
    private func descendants(_ root: any XCUIElementSnapshot) -> [any XCUIElementSnapshot] {
        [root] + root.children.flatMap { descendants($0) }
    }
    @MainActor
    private func viewport(_ snapshot: any XCUIElementSnapshot) -> CGRect {
        let windows = descendants(snapshot).filter { $0.elementType == .window && !$0.frame.isEmpty }
        return windows.first?.frame ?? snapshot.frame
    }
    @MainActor
    private func intersectsViewport(_ element: any XCUIElementSnapshot, in viewport: CGRect) -> Bool {
        let overlap = element.frame.intersection(viewport)
        return !overlap.isNull && overlap.width > 1 && overlap.height > 1
    }
    @MainActor
    private func captureChrome(_ name: String, app: XCUIApplication, snapshot supplied: (any XCUIElementSnapshot)? = nil) {
        // One immutable AX snapshot avoids resolving disappearing elements one
        // property at a time. The screenshot is a separately timed observation.
        let snapshotTime = Date().timeIntervalSince1970
        if let snapshot = supplied ?? (try? app.snapshot()) {
            let window = viewport(snapshot)
            func number(_ value: CGFloat) -> Any { value.isFinite ? Double(value) as Any : "non-finite" }
            func rectangle(_ frame: CGRect) -> [String: Any] {
                ["x": number(frame.minX), "y": number(frame.minY), "width": number(frame.width), "height": number(frame.height)]
            }
            let chrome = descendants(snapshot).filter { $0.elementType == .keyboard || $0.elementType == .navigationBar }
            let rows: [[String: Any]] = chrome.map {
                ["type": $0.elementType == .keyboard ? "keyboard" : "navigationBar", "identifier": $0.identifier,
                 "label": $0.label, "frame": rectangle($0.frame), "intersectsWindow": intersectsViewport($0, in: window)]
            }
            let metadata: [String: Any] = ["snapshotTime": snapshotTime, "window": rectangle(window), "chrome": rows,
                "screenshotIsSeparateObservation": true]
            if let data = try? JSONSerialization.data(withJSONObject: metadata, options: [.prettyPrinted, .sortedKeys]),
               let text = String(data: data, encoding: .utf8) {
                let attachment = XCTAttachment(string: text)
                attachment.name = name + "-native-chrome"; attachment.lifetime = .keepAlways; add(attachment)
            }
        }
        let screenshot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        screenshot.name = name + "-screen-" + String(Date().timeIntervalSince1970)
        screenshot.lifetime = .keepAlways; add(screenshot)
    }
    @MainActor
    private func claim(_ kind: String, app: XCUIApplication, name: String? = nil, checkPendingLayout: Bool = true) async throws {
        let previous = try await control(kind, "counters")["pairs"] as? Int ?? 0
        let invitation = try await control(kind, "invitation")
        if let name { app.buttons["连接名称与设备名称"].tap(); replace(app.textFields["connectionName"], with: name) }
        let field = app.textFields["pairingLink"]
        XCTAssertTrue(field.waitForExistence(timeout: 5)); field.tap()
        field.typeText(try XCTUnwrap(invitation["link"] as? String))
        app.buttons["申请连接"].tap()
        try await waitCounter("pairs", minimum: previous + 1, kind: kind)
        XCTAssertTrue(app.buttons["重新核对连接"].waitForExistence(timeout: 8))
        guard checkPendingLayout else { return }
        // The pending sheet must expose the result and next action. Keyboard
        // absence is checked after sheet dismissal against the settled page;
        // retained AX keyboard nodes are not evidence of visible obstruction.
        let status = app.staticTexts["pairingStatus"]
        XCTAssertTrue(status.waitForExistence(timeout: 5))
        XCTAssertTrue(status.isHittable, "The pairing result must stay visible without a test-only scroll workaround")
        XCTAssertTrue(app.buttons["重新核对连接"].isHittable, "The pending connection action remains reachable")
    }
    @MainActor
    private func approve(_ kind: String, app: XCUIApplication) async throws {
        _ = try await control(kind, "approve")
        // Approval is observed automatically; no manual refresh is required.
    }
    @MainActor
    private func page(_ app: XCUIApplication, _ kind: String) async throws -> XCUIElement {
        let marker = "来源已就绪 " + (try origin(kind))
        let page = app.webViews.containing(.staticText, identifier: marker).firstMatch
        let deadline = Date().addingTimeInterval(12)
        var settled: (any XCUIElementSnapshot)?
        while Date() < deadline {
            if let snapshot = try? app.snapshot() {
                let window = viewport(snapshot), nodes = descendants(snapshot)
                let visibleChrome = nodes.filter {
                    ($0.elementType == .keyboard || $0.elementType == .navigationBar) && intersectsViewport($0, in: window)
                }
                let bridgeReady = nodes.contains { $0.elementType == .staticText && $0.label == marker }
                // An existing workbench label behind a closing sheet is not a
                // completed admission. Require its actual bridge/catalog and
                // exact origin, a dismissed sheet/keyboard, and usable controls.
                if !window.isEmpty, visibleChrome.isEmpty, bridgeReady, page.exists,
                   page.buttons["个人菜单"].isHittable, page.buttons["个人菜单"].isEnabled {
                    settled = snapshot; break
                }
            }
            try await Task.sleep(for: .milliseconds(200))
        }
        guard let snapshot = settled else {
            captureChrome("page-not-settled-" + kind, app: app)
            XCTFail("The exact owner page must finish admission and sheet dismissal, with no visible native header or keyboard obstruction")
            throw NSError(domain: "NativeOwnerUITest", code: 2)
        }
        let window = viewport(snapshot), nodes = descendants(snapshot)
        XCTAssertFalse(nodes.contains { $0.elementType == .navigationBar && intersectsViewport($0, in: window) }, "The settled workbench has no native header")
        XCTAssertFalse(nodes.contains { $0.elementType == .keyboard && intersectsViewport($0, in: window) }, "The dismissed pairing keyboard cannot cover the workbench")
        XCTAssertEqual(page.buttons.matching(identifier: "个人菜单").count, 1)
        XCTAssertTrue(page.buttons["个人菜单"].isHittable)
        XCTAssertTrue(page.buttons["个人菜单"].isEnabled)
        // The readiness predicate belongs to admission only. Keep later login
        // and return queries bound to the WebView, not the departing document.
        return app.webViews.firstMatch
    }
    @MainActor
    private func capture(_ name: String, app: XCUIApplication) {
        let screenshot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        screenshot.name = name; screenshot.lifetime = .keepAlways; add(screenshot)
        let geometry = XCTAttachment(string: "App window \(app.windows.firstMatch.frame)")
        geometry.name = "window-geometry"; geometry.lifetime = .keepAlways; add(geometry)
    }
    @MainActor
    private func waitCounter(_ name: String, minimum: Int, kind: String = "cloud") async throws {
        let deadline = Date().addingTimeInterval(6)
        while Date() < deadline {
            if (try await control(kind, "counters"))[name] as? Int ?? 0 >= minimum { return }
            try await Task.sleep(for: .milliseconds(100))
        }
        XCTFail("The real gateway did not reach \(name) = \(minimum)")
    }

    @MainActor
    func testSystemNotificationTextReplyReturnsToItsConversation() async throws {
        let app = try launch()
        continueAfterFailure = false
        app.buttons["startConnection"].tap()
        try await claim("local", app: app, checkPendingLayout: false)
        try await approve("local", app: app)
        let home = try await page(app, "local")
        home.buttons["个人菜单"].tap()
        home.buttons["账户"].tap()
        let enable = app.buttons["开启系统通知"]
        XCTAssertTrue(enable.waitForExistence(timeout: 5))
        enable.tap()
        let system = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let allow = system.alerts.buttons.matching(NSPredicate(format: "label IN %@", ["Allow", "允许"])).firstMatch
        XCTAssertTrue(allow.waitForExistence(timeout: 6))
        allow.tap()
        XCTAssertTrue(app.buttons["管理通知设置"].waitForExistence(timeout: 5))
        app.buttons["关闭"].firstMatch.tap()

        _ = try await control("local", "conversation-notice")
        XCUIDevice.shared.press(.home)
        let banner = system.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "Trail plan ready")).firstMatch
        if !banner.waitForExistence(timeout: 4) {
            system.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.005)).press(forDuration: 0.1,
                thenDragTo: system.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.88)))
        }
        XCTAssertTrue(banner.waitForExistence(timeout: 6), "A real local notification must appear on SpringBoard")
        banner.press(forDuration: 1)
        let reply = system.buttons["回复"].firstMatch
        if reply.waitForExistence(timeout: 3) { reply.tap() }
        let field = system.descendants(matching: .any).matching(NSPredicate(format:
            "elementType IN %@", [XCUIElement.ElementType.textField.rawValue, XCUIElement.ElementType.textView.rawValue])).firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        field.typeText("Send the map")
        let send = system.buttons.matching(NSPredicate(format: "label IN %@", ["发送", "Send"])).firstMatch
        XCTAssertTrue(send.waitForExistence(timeout: 3))
        send.tap()
        let deadline = Date().addingTimeInterval(10)
        var results = [[String: String]]()
        while Date() < deadline && results.isEmpty {
            results = try await control("local", "replies")["replies"] as? [[String: String]] ?? []
            if results.isEmpty { try await Task.sleep(for: .milliseconds(200)) }
        }
        XCTAssertEqual(results, [["sessionId": "home", "text": "Send the map"]])
        XCTAssertNotEqual(app.state, .runningForeground)
    }

    @MainActor
    func testInterruptedFirstPairingRestoresAdmissionImmediately() async throws {
        let app = try launch()
        XCTAssertTrue(app.buttons["startConnection"].waitForExistence(timeout: 8))
        app.buttons["startConnection"].tap()
        try await claim("local", app: app, name: "恢复名称")
        XCTAssertEqual(app.webViews.count, 0)
        app.terminate()
        _ = try await control("local", "approve")
        app.launch()
        let workbench = try await page(app, "local")
        XCTAssertTrue(workbench.staticTexts["恢复名称 online"].waitForExistence(timeout: 8), "The first restored page must already have its native owner bridge and saved name")
        XCTAssertTrue(workbench.staticTexts["当前桌面 shared-desktop"].exists, "The invitation target survives termination")
        let counters = try await control("local", "counters")
        XCTAssertGreaterThan(counters["list"] as? Int ?? 0, 0, "Restored approval must read the actual directory before opening")
        XCTAssertEqual(counters["pairs"] as? Int, 1, "Restoration must not claim a second invitation")
        capture("restored-pending-admission", app: app)
    }

    @MainActor
    func testPairingChromeGeometryAtAdmission() async throws {
        let app = try launch()
        XCTAssertTrue(app.buttons["startConnection"].waitForExistence(timeout: 8))
        app.buttons["startConnection"].tap()
        try await claim("local", app: app, name: "测试本地")
        captureChrome("first-pending", app: app)
        try await approve("local", app: app)
        let workbench = try await page(app, "local")
        captureChrome("first-admitted", app: app)
        workbench.buttons["连接另一台电脑"].tap()
        try await claim("cloud", app: app, name: "测试云端")
        captureChrome("second-pending", app: app)
        try await approve("cloud", app: app)
        _ = try await page(app, "local")
        captureChrome("second-admitted", app: app)
    }

    @MainActor
    func testTwoOwnersUseRealPairingAndRetainSelectionAcrossRecovery() async throws {
        let app = try launch()
        XCTAssertTrue(app.buttons["startConnection"].waitForExistence(timeout: 8))
        app.buttons["startConnection"].tap()
        try await claim("local", app: app, name: "测试本地")
        let pending = app.staticTexts["pairingStatus"]
        let waiting = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            pending.exists && pending.label == "等待电脑批准连接"
        }, object: app)
        let pendingResult = await XCTWaiter.fulfillment(of: [waiting], timeout: 8)
        XCTAssertEqual(pendingResult, .completed, "The pending state is observed automatically, without tapping refresh")
        XCTAssertEqual(pending.label, "等待电脑批准连接")
        XCTAssertTrue(pending.isHittable)
        XCTAssertEqual(app.webViews.count, 0, "A pending device must not receive an owner workbench or registry bridge")
        capture("pending-owner", app: app)
        try await approve("local", app: app)
        var workbench = try await page(app, "local")
        XCTAssertTrue(workbench.staticTexts["测试本地 online"].waitForExistence(timeout: 8))
        workbench.buttons["连接另一台电脑"].tap()
        try await claim("cloud", app: app, name: "测试云端")
        try await approve("cloud", app: app)
        workbench = try await page(app, "local")
        XCTAssertTrue(workbench.staticTexts["测试云端 online"].waitForExistence(timeout: 8))
        XCTAssertTrue(workbench.buttons["打开 测试本地"].exists)
        XCTAssertTrue(workbench.buttons["打开 测试云端"].exists)
        capture("flat-two-owner-directory", app: app)

        workbench.buttons["打开 测试云端"].tap()
        workbench = try await page(app, "cloud")
        XCTAssertTrue(workbench.staticTexts["当前桌面 shared-desktop"].exists)
        workbench.buttons["仅显示本地"].tap()
        XCTAssertTrue(workbench.staticTexts["显示设置 测试本地"].waitForExistence(timeout: 6))
        capture("cloud-origin-selected", app: app)
        workbench.links["登录测试"].tap()
        XCTAssertTrue(workbench.staticTexts["登录页无连接桥"].waitForExistence(timeout: 5))
        workbench.buttons["返回桌面"].tap()
        workbench = try await page(app, "cloud")
        XCTAssertTrue(workbench.staticTexts["显示设置 测试本地"].waitForExistence(timeout: 6))
        workbench.buttons["打开 测试本地"].tap()
        workbench = try await page(app, "local")
        XCTAssertTrue(workbench.staticTexts["当前桌面 shared-desktop"].exists)
        XCTAssertTrue(workbench.staticTexts["显示设置 测试本地"].waitForExistence(timeout: 6))

        let editor = workbench.textFields["测试输入"]
        editor.tap(); editor.typeText("retained current input")
        _ = try await control("cloud", "mode", input: ["mode": "hold"])
        workbench.buttons["打开 测试云端"].tap()
        try await waitCounter("held", minimum: 1)
        workbench.buttons["取消切换"].tap()
        XCTAssertTrue(workbench.staticTexts["连接操作已取消"].waitForExistence(timeout: 6))
        try await waitCounter("cancelled", minimum: 1)
        _ = try await control("cloud", "mode", input: ["mode": "ready"])
        XCTAssertTrue(workbench.staticTexts["测试本地工作台"].exists)
        XCTAssertEqual(editor.value as? String, "retained current input")
        XCTAssertTrue(editor.isEnabled)
        capture("cancel-keeps-foreground-input", app: app)

        _ = try await control("cloud", "mode", input: ["mode": "offline"])
        workbench.buttons["打开 测试云端"].tap()
        XCTAssertTrue(workbench.staticTexts["测试云端 offline"].waitForExistence(timeout: 8))
        XCTAssertEqual(editor.value as? String, "retained current input")
        capture("offline-keeps-local-page", app: app)
        _ = try await control("cloud", "mode", input: ["mode": "ready"])
        workbench.buttons["重连 测试云端"].tap()
        XCTAssertTrue(workbench.staticTexts["测试云端 online"].waitForExistence(timeout: 8))

        _ = try await control("cloud", "revoke")
        workbench.buttons["重连 测试云端"].tap()
        XCTAssertTrue(workbench.staticTexts["测试云端 auth-required"].waitForExistence(timeout: 8))
        capture("revoked-owner-needs-authorization", app: app)
        workbench.buttons["重新授权 测试云端"].tap()
        try await claim("cloud", app: app)
        try await approve("cloud", app: app)
        workbench = try await page(app, "local")
        XCTAssertTrue(workbench.staticTexts["测试云端 online"].waitForExistence(timeout: 8))
        XCTAssertTrue(workbench.staticTexts["显示设置 测试本地"].exists)
        workbench.buttons["打开 测试云端"].tap()
        workbench = try await page(app, "cloud")
        XCTAssertTrue(workbench.staticTexts["当前桌面 shared-desktop"].exists)
        workbench.buttons["隐藏全部桌面"].tap()
        XCTAssertTrue(workbench.staticTexts["显示设置 隐藏全部"].waitForExistence(timeout: 6))
        capture("renewed-cloud-owner", app: app)

        app.terminate(); app.launch()
        workbench = try await page(app, "cloud")
        XCTAssertTrue(workbench.staticTexts["当前桌面 shared-desktop"].exists)
        XCTAssertTrue(workbench.staticTexts["显示设置 隐藏全部"].waitForExistence(timeout: 8))
        capture("restored-owner-and-visibility", app: app)
        let counters = try await control("cloud", "counters")
        XCTAssertEqual(counters["create"] as? Int, 0, "Owner navigation must not copy or recreate desktops")
        XCTAssertGreaterThan(counters["list"] as? Int ?? 0, 0)
    }
}
