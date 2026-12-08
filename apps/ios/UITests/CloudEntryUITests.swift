import XCTest

/// Native entry and recovery against synthetic cookie services. Production
/// authentication, subscription, and the actual cloud gateway are separate QA.
final class CloudEntryUITests: XCTestCase {
    @MainActor
    private func captureState(_ name: String, app: XCUIApplication, origin: String) async {
        let screenshot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        screenshot.name = name + "-screen"; screenshot.lifetime = .keepAlways; add(screenshot)
        let visible = XCTAttachment(string: app.debugDescription)
        visible.name = name + "-visible-state"; visible.lifetime = .keepAlways; add(visible)
        if let url = URL(string: origin + "/fixture/counters"),
           let (data, _) = try? await URLSession.shared.data(from: url),
           let text = String(data: data, encoding: .utf8) {
            // This dedicated fixture reports cookie-presence booleans only.
            // Never capture credential values or a live service response.
            let traffic = XCTAttachment(string: text)
            traffic.name = name + "-synthetic-traffic"; traffic.lifetime = .keepAlways; add(traffic)
        }
    }

    @MainActor
    func testCloudLoginCancellationAdmissionAndSessionRecovery() async throws {
        let environment = ProcessInfo.processInfo.environment
        guard let identifier = environment["WORKA_IOS_FIXTURE_APP_ID"], identifier.hasPrefix("dev.worka.mobile.uitest."),
              let portal = environment["WORKA_IOS_FIXTURE_PORTAL_ORIGIN"], let portalURL = URL(string: portal),
              portalURL.scheme == "http", portalURL.host == "127.0.0.1",
              let origin = environment["WORKA_IOS_FIXTURE_ORIGIN"] else { throw XCTSkip("Run the dedicated --suite cloud simulator fixture") }
        continueAfterFailure = false
        let app = XCUIApplication(bundleIdentifier: identifier)
        app.launchArguments = ["-worka.serverAddress", "", "-worka.cloudPortal", portal]
        app.launch()
        XCTAssertTrue(app.buttons["startCloud"].waitForExistence(timeout: 8))
        app.buttons["startCloud"].tap()
        XCTAssertTrue(app.webViews.staticTexts["合成云端登录"].waitForExistence(timeout: 8))
        app.buttons["关闭"].firstMatch.tap()
        XCTAssertTrue(app.buttons["startCloud"].waitForExistence(timeout: 5))
        app.buttons["startCloud"].tap()
        XCTAssertTrue(app.webViews.buttons["登录云端"].waitForExistence(timeout: 8))
        app.webViews.buttons["登录云端"].tap()
        let ready = app.webViews.staticTexts["云端原生连接已就绪"]
        XCTAssertTrue(ready.waitForExistence(timeout: 15))
        XCTAssertTrue(app.webViews.staticTexts["云端 cloud online"].waitForExistence(timeout: 8))
        XCTAssertEqual(app.navigationBars.count, 0)
        XCTAssertFalse(app.buttons["申请连接"].exists, "Cloud admission must not require an owner QR invitation")
        let editor = app.webViews.textFields["测试输入"]
        editor.tap(); editor.typeText("保留云端草稿")
        var hold = URLRequest(url: try XCTUnwrap(URL(string: origin + "/fixture/hold-entry")))
        hold.httpMethod = "POST"; hold.httpBody = Data("{\"hold\":true}".utf8)
        _ = try await URLSession.shared.data(for: hold)
        app.webViews.buttons["添加云端连接"].tap()
        XCTAssertTrue(app.navigationBars["使用云端"].waitForExistence(timeout: 5))
        app.buttons["关闭"].firstMatch.tap()
        XCTAssertTrue(ready.waitForExistence(timeout: 5))
        XCTAssertEqual(editor.value as? String, "保留云端草稿")
        hold.httpBody = Data("{\"hold\":false}".utf8)
        _ = try await URLSession.shared.data(for: hold)
        await captureState("before-cloud-relaunch", app: app, origin: origin)
        app.terminate(); app.launch()
        let restored = ready.waitForExistence(timeout: 15)
        await captureState("after-cloud-relaunch", app: app, origin: origin)
        XCTAssertTrue(restored, "Persistent cloud cookies and the pinned registry must restore without a QR")
        var expire = URLRequest(url: try XCTUnwrap(URL(string: origin + "/fixture/expire")))
        expire.httpMethod = "POST"
        _ = try await URLSession.shared.data(for: expire)
        app.terminate(); app.launch()
        XCTAssertTrue(app.buttons["恢复连接"].waitForExistence(timeout: 15))
        app.buttons["恢复连接"].tap()
        XCTAssertTrue(ready.waitForExistence(timeout: 15), "Reauthentication must return to the saved cloud source")
        let capture = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        capture.name = "cloud-admission-restored"; capture.lifetime = .keepAlways; add(capture)
    }
}
