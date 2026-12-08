import XCTest

final class WidgetAcceptanceUITests: XCTestCase {
    private var realOrigin: String {
        get throws {
            guard let value = ProcessInfo.processInfo.environment["WORKA_IOS_WIDGET_REAL_ORIGIN"],
                  let url = URL(string: value), url.scheme == "http", url.host == "127.0.0.1", url.port != nil else {
                throw XCTSkip("Run real-desktop widget acceptance runner with WORKA_IOS_WIDGET_REAL_ORIGIN")
            }
            return value
        }
    }

    private var appId: String {
        get throws {
            guard let id = ProcessInfo.processInfo.environment["WORKA_IOS_FIXTURE_APP_ID"],
                  !id.isEmpty else {
                throw XCTSkip("WORKA_IOS_FIXTURE_APP_ID is required")
            }
            return id
        }
    }

    @MainActor
    private func callServer(_ endpoint: String, body: [String: Any] = [:]) async throws -> [String: Any] {
        var req = URLRequest(url: try XCTUnwrap(URL(string: realOrigin + "/__acceptance__/" + endpoint)))
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, resp) = try await URLSession.shared.data(for: req)
        XCTAssertEqual((resp as? HTTPURLResponse)?.statusCode, 200)
        return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    @MainActor
    private func saveScreenshot(_ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    @MainActor
    private func dumpSpringBoard(_ springboard: XCUIApplication, label: String) {
        let desc = springboard.debugDescription
        let att = XCTAttachment(string: desc)
        att.name = "springboard-tree-\(label)"
        att.lifetime = .keepAlways
        add(att)
    }

    @MainActor
    private func addWorkaWidgetFromHomeScreen(_ springboard: XCUIApplication, medium: Bool) throws {
        XCUIDevice.shared.press(.home)
        Thread.sleep(forTimeInterval: 1.2)

        // Enter Home Screen edit (jiggle) mode by long-pressing wallpaper area near bottom-center above dock
        let wallpaperCoord = springboard.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.76))
        wallpaperCoord.press(forDuration: 1.7)
        Thread.sleep(forTimeInterval: 0.8)

        // Handle context menu if pressed on an icon
        let editHomeBtn = springboard.buttons["编辑主屏幕"].exists ? springboard.buttons["编辑主屏幕"] : springboard.buttons["Edit Home Screen"]
        if editHomeBtn.exists {
            editHomeBtn.tap()
            Thread.sleep(forTimeInterval: 0.8)
        }

        // Open Widget Gallery: iOS 18/26/27 uses top-left "编辑" / "Edit" menu -> "添加小组件" / "Add Widget", or direct "+" button
        let editTopLeft = ["编辑", "Edit", "添加小组件", "Add Widget"]
            .lazy
            .map { springboard.buttons[$0].firstMatch }
            .first(where: { $0.exists && $0.isHittable })
        if let editTopLeft {
            editTopLeft.tap()
            Thread.sleep(forTimeInterval: 0.7)
            let addMenuAction = ["添加小组件", "Add Widget"]
                .lazy
                .map { springboard.buttons[$0].firstMatch }
                .first(where: { $0.exists && $0.isHittable })
            if let addMenuAction {
                addMenuAction.tap()
                Thread.sleep(forTimeInterval: 1.0)
            }
        } else {
            dumpSpringBoard(springboard, label: "missing-edit-button")
            XCTFail("Could not find Home Screen Edit / Add Widget button in SpringBoard")
            return
        }

        // Search "Worka" in Widget Gallery (ensure sheet animation settled and keyboard gained focus)
        let searchField = springboard.searchFields.firstMatch
        XCTAssertTrue(searchField.waitForExistence(timeout: 8), "Widget Gallery search field must appear")
        Thread.sleep(forTimeInterval: 0.8)
        for _ in 0..<4 where !springboard.keyboards.firstMatch.exists {
            searchField.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
            Thread.sleep(forTimeInterval: 0.7)
        }
        searchField.typeText("Worka")
        Thread.sleep(forTimeInterval: 1.2)
        saveScreenshot(medium ? "03b-gallery-search-medium" : "02a-gallery-search-small")

        // Tap Worka row/cell in gallery results
        let workaResult = springboard.cells.containing(NSPredicate(format: "label CONTAINS[c] 'Worka'")).firstMatch
        let workaText = springboard.staticTexts.matching(NSPredicate(format: "label == 'Worka'")).firstMatch
        if workaResult.exists && workaResult.isHittable {
            workaResult.tap()
        } else if workaText.waitForExistence(timeout: 5) {
            workaText.tap()
        } else {
            dumpSpringBoard(springboard, label: "gallery-no-worka")
            XCTFail("Worka did not appear in Widget Gallery search results")
            return
        }
        Thread.sleep(forTimeInterval: 1.2)
        saveScreenshot(medium ? "03c-gallery-detail-before-swipe" : "02b-gallery-detail-small")

        if medium {
            // Swipe left on the preview card area to switch from systemSmall to systemMedium
            let centerCoord = springboard.coordinate(withNormalizedOffset: CGVector(dx: 0.78, dy: 0.48))
            let leftCoord = springboard.coordinate(withNormalizedOffset: CGVector(dx: 0.22, dy: 0.48))
            centerCoord.press(forDuration: 0.08, thenDragTo: leftCoord)
            Thread.sleep(forTimeInterval: 1.0)
            saveScreenshot("03d-gallery-detail-medium")
        }

        let confirmAdd = ["添加小组件", "Add Widget", " Add Widget"]
            .lazy
            .map { springboard.buttons[$0].firstMatch }
            .first(where: { $0.exists })
            ?? springboard.buttons.matching(NSPredicate(format: "label CONTAINS '添加小组件' OR label CONTAINS[c] 'Add Widget'")).firstMatch
        XCTAssertTrue(confirmAdd.waitForExistence(timeout: 5), "Add Widget confirmation button must exist")
        confirmAdd.tap()
        Thread.sleep(forTimeInterval: 1.2)

        // Exit jiggle mode ("完成" / "Done" or Home button)
        let doneBtn = ["完成", "Done"]
            .lazy
            .map { springboard.buttons[$0].firstMatch }
            .first(where: { $0.exists && $0.isHittable })
        if let doneBtn {
            doneBtn.tap()
        } else {
            XCUIDevice.shared.press(.home)
        }
        Thread.sleep(forTimeInterval: 1.5)
    }

    @MainActor
    func testRealDesktopWidgetEndToEndAcceptance() async throws {
        continueAfterFailure = false
        let bundleId = try appId
        _ = try realOrigin

        let info = try await callServer("info")
        let sampleNotes = try XCTUnwrap(info["sampleNotes"] as? [[String: Any]])
        XCTAssertFalse(sampleNotes.isEmpty, "Real desktop must have visible notes")
        let primaryNote = sampleNotes[0]
        let primaryNoteId = try XCTUnwrap(primaryNote["id"] as? String)
        let primaryTitle = try XCTUnwrap(primaryNote["title"] as? String)

        // 1. Launch WorkaMobile and pair with the real desktop server
        let app = XCUIApplication(bundleIdentifier: bundleId)
        XCUIDevice.shared.orientation = .portrait
        app.launchArguments = ["-worka.serverAddress", "", "-worka.miniWindowMode", "always"]
        app.launch()

        let startConn = app.buttons["startConnection"]
        XCTAssertTrue(startConn.waitForExistence(timeout: 25), "Welcome screen '连接电脑' button must appear")
        startConn.tap()

        let inv = try await callServer("invitation")
        let link = try XCTUnwrap(inv["link"] as? String)
        let pairingField = app.textFields["pairingLink"]
        XCTAssertTrue(pairingField.waitForExistence(timeout: 6))
        pairingField.tap()
        pairingField.typeText(link)
        app.buttons["申请连接"].tap()

        XCTAssertTrue(app.buttons["重新核对连接"].waitForExistence(timeout: 8))
        _ = try await callServer("approve-all")

        // Wait for the REAL Worka Web shell to load the user's real desktop and sync widgets
        let webView = app.webViews.firstMatch
        XCTAssertTrue(webView.waitForExistence(timeout: 20), "Real Worka WKWebView must mount")
        let shortTitle = String(primaryTitle.prefix(6))
        let firstCardOnDesktop = webView.descendants(matching: .any).matching(
            NSPredicate(format: "label CONTAINS %@ OR label CONTAINS %@", primaryTitle, shortTitle)
        ).firstMatch
        XCTAssertTrue(
            firstCardOnDesktop.waitForExistence(timeout: 30),
            "Real Worka desktop must render the user's real note '\(primaryTitle)' without errors"
        )
        XCTAssertFalse(webView.staticTexts["Unable to load desktop"].exists, "Desktop must load without internal error")
        // Give NativeWidgetSyncManager 3.5s to finish downloading & downsampling snapshots into App Group
        try await Task.sleep(for: .milliseconds(3500))
        saveScreenshot("01-real-desktop-loaded")

        // 2. Pin BOTH Small and Medium Worka widgets onto the real iOS Home Screen
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        try addWorkaWidgetFromHomeScreen(springboard, medium: false)
        saveScreenshot("02c-home-with-small-widget-light")

        try addWorkaWidgetFromHomeScreen(springboard, medium: true)
        try await Task.sleep(for: .milliseconds(1500))
        saveScreenshot("03e-home-both-widgets-light")

        // Verify the real note's title appears on the actual SpringBoard Home Screen widget!
        let widgetElement = springboard.descendants(matching: .any).matching(
            NSPredicate(format: "label CONTAINS %@", primaryTitle)
        ).firstMatch
        XCTAssertTrue(
            widgetElement.waitForExistence(timeout: 10),
            "Pinned Home Screen widget must display the real note title '\(primaryTitle)'"
        )

        // 2b. Verify "编辑小组件" (Edit Widget) exposes the real desktop notes in AppIntent picker without spinning!
        widgetElement.press(forDuration: 1.3)
        try await Task.sleep(for: .milliseconds(800))
        let editWidgetBtn = springboard.buttons["编辑小组件"].exists
            ? springboard.buttons["编辑小组件"]
            : springboard.buttons["Edit Widget"]
        XCTAssertTrue(editWidgetBtn.waitForExistence(timeout: 5), "'编辑小组件' action must appear on widget long-press")
        editWidgetBtn.tap()

        let noteParamBtn = springboard.buttons.matching(
            NSPredicate(format: "label CONTAINS '便笺' OR label CONTAINS %@ OR label CONTAINS %@", primaryTitle, shortTitle)
        ).firstMatch
        XCTAssertTrue(
            noteParamBtn.waitForExistence(timeout: 25),
            "Edit Widget sheet must resolve SelectWorkaNoteIntent parameter without hanging on a spinner"
        )
        saveScreenshot("03f-edit-widget-sheet")
        noteParamBtn.tap()
        try await Task.sleep(for: .milliseconds(1500))
        saveScreenshot("03g-edit-widget-note-picker")
        // Verify another real note from the user's real desktop appears in the picker!
        if sampleNotes.count > 1, let secondTitle = sampleNotes[1]["title"] as? String {
            let secondOption = springboard.descendants(matching: .any).matching(
                NSPredicate(format: "label CONTAINS %@", secondTitle)
            ).firstMatch
            XCTAssertTrue(secondOption.waitForExistence(timeout: 6), "Real note '\(secondTitle)' must be selectable in Edit Widget picker")
        }
        // Dismiss picker & edit sheet cleanly back to Home Screen
        XCUIDevice.shared.press(.home)
        try await Task.sleep(for: .milliseconds(900))
        XCUIDevice.shared.press(.home)
        try await Task.sleep(for: .milliseconds(1000))

        // 3. Mutate the real note on the server while WorkaMobile is in background, and verify live widget refresh!
        app.activate()
        try await Task.sleep(for: .milliseconds(1200))
        XCUIDevice.shared.press(.home)
        try await Task.sleep(for: .milliseconds(800))

        let liveMarker = "实时同步验收通过"
        _ = try await callServer("mutate-note", body: [
            "noteId": primaryNoteId,
            "markerTitle": liveMarker,
        ])

        // Wait up to 16s on the SpringBoard Home Screen (WorkaMobile stays in background!) for widget to update
        let updatedWidgetElement = springboard.descendants(matching: .any).matching(
            NSPredicate(format: "label CONTAINS %@", liveMarker)
        ).firstMatch
        XCTAssertTrue(
            updatedWidgetElement.waitForExistence(timeout: 16),
            "Home Screen widget must automatically refresh in the background when note data updates on the desktop"
        )
        try await Task.sleep(for: .milliseconds(800))
        saveScreenshot("04-home-after-live-data-update")

        // 4. Warm Tap: Tap the widget right on the Home Screen -> verify WorkaMobile opens the exact live note detail!
        updatedWidgetElement.tap()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 10), "Tapping widget must foreground WorkaMobile")
        let detailLiveItemWarm = app.webViews.descendants(matching: .any).matching(
            NSPredicate(format: "label CONTAINS %@", liveMarker)
        ).firstMatch
        XCTAssertTrue(
            detailLiveItemWarm.waitForExistence(timeout: 20),
            "Warm widget tap must open the live interactive React view of '\(primaryTitle)' displaying '\(liveMarker)'"
        )
        XCTAssertFalse(app.webViews.staticTexts["Unable to load desktop"].exists)
        try await Task.sleep(for: .milliseconds(1500))
        saveScreenshot("05-warm-tap-opened-note-detail")

        // 5. Cold Launch Tap: Terminate WorkaMobile completely, tap widget on Home Screen, verify cold launch straight to live note detail!
        app.terminate()
        XCUIDevice.shared.press(.home)
        try await Task.sleep(for: .milliseconds(1500))

        let coldWidget = springboard.descendants(matching: .any).matching(
            NSPredicate(format: "label CONTAINS %@", primaryTitle)
        ).firstMatch
        XCTAssertTrue(coldWidget.waitForExistence(timeout: 8), "Widget must remain readable on Home Screen when WorkaMobile is terminated")
        coldWidget.tap()

        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 12), "Tapping widget while terminated must cold-launch WorkaMobile")
        let detailLiveItemCold = app.webViews.descendants(matching: .any).matching(
            NSPredicate(format: "label CONTAINS %@", liveMarker)
        ).firstMatch
        XCTAssertTrue(
            detailLiveItemCold.waitForExistence(timeout: 30),
            "Cold-launch widget tap must boot straight into the live interactive React view of '\(primaryTitle)' displaying '\(liveMarker)'"
        )
        XCTAssertFalse(app.webViews.staticTexts["Unable to load desktop"].exists)
        try await Task.sleep(for: .milliseconds(1500))
        saveScreenshot("06-cold-launch-opened-note-detail")
    }
}
