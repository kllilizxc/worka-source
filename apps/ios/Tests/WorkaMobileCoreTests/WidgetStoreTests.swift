import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers
import XCTest
@testable import WorkaMobileCore

final class WidgetStoreTests: XCTestCase {
    private func makeLargePNG(width: Int, height: Int) throws -> Data {
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: nil,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: width * 4,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ), let cgImage = ctx.makeImage() else {
            throw NSError(domain: "WidgetStoreTests", code: 1)
        }
        let data = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil) else {
            throw NSError(domain: "WidgetStoreTests", code: 2)
        }
        CGImageDestinationAddImage(dest, cgImage, nil)
        XCTAssertTrue(CGImageDestinationFinalize(dest))
        return data as Data
    }

    func testAppGroupResolutionPrefersSideStoreALTAppGroupsAndStripsWidgetSuffix() {
        XCTAssertEqual(
            AppGroupContainer.resolveIdentifier(
                infoDictionary: ["ALTAppGroups": ["group.dev.worka.mobile.TEAM99"], "WorkaAppGroup": "group.dev.worka.mobile"],
                bundleIdentifier: "dev.worka.mobile.TEAM99.widget"
            ),
            "group.dev.worka.mobile.TEAM99"
        )
        XCTAssertEqual(
            AppGroupContainer.resolveIdentifier(
                infoDictionary: ["WorkaAppGroup": "group.$(WORKA_APP_BUNDLE_IDENTIFIER)"],
                bundleIdentifier: "dev.worka.mobile.uitest.abc123.widget"
            ),
            "group.dev.worka.mobile.uitest.abc123"
        )
        XCTAssertEqual(
            AppGroupContainer.resolveIdentifier(
                infoDictionary: ["WorkaAppGroup": "group.custom.worka"],
                bundleIdentifier: "dev.worka.mobile"
            ),
            "group.custom.worka"
        )
    }

    func testAppGroupResolutionRecoversWhenSideStoreOmitsOrLeavesStalePlistGroups() {
        // SideStore main app without rewritten ALTAppGroups (stale WorkaAppGroup in Info.plist)
        XCTAssertEqual(
            AppGroupContainer.resolveIdentifier(
                infoDictionary: ["ALTAppGroups": ["group.dev.worka.mobile"], "WorkaAppGroup": "group.dev.worka.mobile"],
                bundleIdentifier: "dev.worka.mobile.XB77X85943"
            ),
            "group.dev.worka.mobile.XB77X85943"
        )
        // Extension re-signed with team suffix at the end (`*.widget.<TEAMID>`)
        XCTAssertEqual(
            AppGroupContainer.resolveIdentifier(
                infoDictionary: ["WorkaAppGroup": "group.dev.worka.mobile"],
                bundleIdentifier: "dev.worka.mobile.widget.XB77X85943"
            ),
            "group.dev.worka.mobile.XB77X85943"
        )
        // Extension missing ALTAppGroups falls back to host app's rewritten ALTAppGroups
        XCTAssertEqual(
            AppGroupContainer.resolveIdentifier(
                infoDictionary: ["WorkaAppGroup": "group.dev.worka.mobile"],
                bundleIdentifier: "dev.worka.mobile.XB77X85943.widget",
                hostInfoDictionary: ["ALTAppGroups": ["group.dev.worka.mobile.XB77X85943"]],
                hostBundleIdentifier: "dev.worka.mobile.XB77X85943"
            ),
            "group.dev.worka.mobile.XB77X85943"
        )
        // containerURL probes past unentitled candidates until an entitled container succeeds
        let expected = URL(fileURLWithPath: "/var/mobile/Containers/Shared/AppGroup/TEST-UUID")
        var probed: [String] = []
        let resolved = AppGroupContainer.containerURL(
            infoDictionary: ["WorkaAppGroup": "group.custom.unentitled"],
            bundleIdentifier: "dev.worka.mobile.XB77X85943",
            lookup: { groupId in
                probed.append(groupId)
                return groupId == "group.dev.worka.mobile.XB77X85943" ? expected : nil
            }
        )
        XCTAssertEqual(resolved, expected)
        XCTAssertEqual(probed, ["group.custom.unentitled", "group.dev.worka.mobile.XB77X85943"])
    }

    func testWidgetDeepLinkRoundTripValidationAndWorkbenchHash() throws {
        let link = try WidgetDeepLink(connectionId: "conn_1", desktopId: "desk-main", noteId: "note~alpha/1")
        let parsed = WidgetDeepLink(url: link.url)
        XCTAssertEqual(parsed, link)
        XCTAssertEqual(link.workbenchHash, "#/notes/note%7Ealpha%2F1/")

        XCTAssertNil(WidgetDeepLink(url: URL(string: "https://example.com/open-note?connection=a&desktop=b&note=c")!))
        XCTAssertNil(WidgetDeepLink(url: URL(string: "worka://user:pass@open-note?connection=a&desktop=b&note=c")!))
        XCTAssertNil(WidgetDeepLink(url: URL(string: "worka://open-note?connection=a&desktop=b&note=c&token=secret")!))
        XCTAssertNil(WidgetDeepLink(url: URL(string: "worka://open-note?connection=a&desktop=b&note=..")!))
    }

    func testNotePaletteMatchesTypeScriptDefaultHashAndThemeTokens() {
        // Verified against `defaultNotePalette` in `sdk/runtime/src/note-palette.ts`
        let resolvedLight = NotePaletteTheme.resolve(noteId: "todo-1", paletteId: "teal", dark: false)
        XCTAssertEqual(resolvedLight.id, "teal")
        XCTAssertEqual(Int((resolvedLight.primary.red * 255).rounded()), 0x0f)
        XCTAssertEqual(Int((resolvedLight.primary.green * 255).rounded()), 0x76)
        XCTAssertEqual(Int((resolvedLight.primary.blue * 255).rounded()), 0x6e)

        let customDark = NotePaletteTheme.resolve(noteId: "todo-1", paletteId: nil, customColor: "#ff5500", dark: true)
        XCTAssertEqual(Int((customDark.primary.red * 255).rounded()), 0xff)
        XCTAssertEqual(Int((customDark.primary.green * 255).rounded()), 0x55)
        XCTAssertEqual(Int((customDark.primary.blue * 255).rounded()), 0x00)
    }

    func testWidgetNoteStoreDownsamplesPicturesTracksRevisionsAndClearsOnRevoke() throws {
        let tempRoot = FileManager.default.temporaryDirectory.appendingPathComponent("worka-widget-store-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempRoot) }

        let store = WidgetNoteStore(rootDirectory: tempRoot)
        let catalogData = try JSONSerialization.data(withJSONObject: [
            "desktopProtocolVersion": 1,
            "instanceId": "inst-1",
            "notes": [
                [
                    "id": "note-1",
                    "desktopId": "desk-1",
                    "desktopName": "主桌面",
                    "title": "项目跟进",
                    "subtitle": "本周交付",
                    "icon": ["type": "emoji", "value": "🚀"],
                    "paletteId": "blue",
                    "kind": "view",
                    "activity": "running",
                ]
            ],
        ])
        let catalog = try JSONDecoder().decode(OwnerWidgetNoteCatalog.self, from: catalogData).validated(expectedInstanceId: "inst-1")
        XCTAssertTrue(store.saveCatalog(catalog, connectionId: "conn-1", connectionName: "我的 Mac", selectedDesktopId: "desk-1", isActiveConnection: true))
        XCTAssertFalse(store.saveCatalog(catalog, connectionId: "conn-1", connectionName: "我的 Mac", selectedDesktopId: "desk-1", isActiveConnection: true))

        XCTAssertEqual(store.defaultTarget()?.noteId, "note-1")
        let fallback = store.readNoteOrCatalogFallback(connectionId: "conn-1", desktopId: "desk-1", noteId: "note-1")
        XCTAssertEqual(fallback?.title, "项目跟进")

        let target = PinnedWidgetNoteTarget(connectionId: "conn-1", desktopId: "desk-1", noteId: "note-1")
        store.recordPinnedTarget(target)
        XCTAssertEqual(store.pinnedTargets(for: "conn-1").map(\.noteId), ["note-1"])

        // Save snapshot with an oversized 1600x900 PNG; verify ImageIO downsamples it <= 960px
        let oversized = try makeLargePNG(width: 1600, height: 900)
        let snapJSON = try JSONSerialization.data(withJSONObject: [
            "desktopProtocolVersion": 1,
            "instanceId": "inst-1",
            "desktopId": "desk-1",
            "desktopName": "主桌面",
            "noteId": "note-1",
            "status": "ok",
            "revision": "rev-a",
            "title": "项目跟进",
            "subtitle": "本周交付",
            "paletteId": "blue",
            "kind": "view",
            "activity": "running",
            "items": [
                ["title": "完成侧载验证", "badge": "进行中"]
            ],
            "pictures": [
                "light": [
                    "mime": "image/png",
                    "imageBase64": oversized.base64EncodedString(),
                    "width": 1600,
                    "height": 900,
                    "bare": false,
                    "capturedAt": 1700000000000.0,
                    "fresh": true,
                ],
                "smallLight": [
                    "mime": "image/png",
                    "imageBase64": oversized.base64EncodedString(),
                    "width": 408,
                    "height": 408,
                    "bare": false,
                    "capturedAt": 1700000000000.0,
                    "fresh": true,
                ],
            ],
        ])
        let snapshot = try JSONDecoder().decode(OwnerNoteWidgetSnapshot.self, from: snapJSON)
            .validated(expectedInstanceId: "inst-1", expectedNoteId: "note-1")
        XCTAssertTrue(store.saveNoteSnapshot(snapshot, connectionId: "conn-1", connectionName: "我的 Mac"))
        XCTAssertEqual(store.knownRevision(connectionId: "conn-1", noteId: "note-1"), "rev-a")
        // Saving identical revision does not trigger redundant reload
        XCTAssertFalse(store.saveNoteSnapshot(snapshot, connectionId: "conn-1", connectionName: "我的 Mac"))

        let stored = try XCTUnwrap(store.readNoteSnapshot(connectionId: "conn-1", noteId: "note-1"))
        let lightMeta = try XCTUnwrap(stored.lightPicture)
        XCTAssertLessThanOrEqual(lightMeta.width, WidgetNoteStore.maxThumbnailPixelSize)
        XCTAssertLessThanOrEqual(lightMeta.height, WidgetNoteStore.maxThumbnailPixelSize)
        XCTAssertNotNil(store.pictureFileURL(connectionId: "conn-1", fileName: lightMeta.fileName))
        let smallLightMeta = try XCTUnwrap(stored.smallLightPicture)
        XCTAssertNotNil(store.pictureFileURL(connectionId: "conn-1", fileName: smallLightMeta.fileName))

        // Revoking connection removes catalog, snapshots, pictures, and pinned targets
        XCTAssertTrue(store.revokeConnection("conn-1"))
        XCTAssertNil(store.readNoteSnapshot(connectionId: "conn-1", noteId: "note-1"))
        XCTAssertTrue(store.pinnedTargets(for: "conn-1").isEmpty)
        XCTAssertTrue(store.listCatalogNotes().isEmpty)
    }

    func testHomeWidgetMessageStoreAndDeepLink() throws {
        let link = try HomeWidgetDeepLink(connectionId: "conn-1", desktopId: "desk-main")
        XCTAssertEqual(HomeWidgetDeepLink(url: link.url), link)
        XCTAssertNil(HomeWidgetDeepLink(url: URL(string: "worka://open-home?connection=conn-1&desktop=desk-main&extra=1")!))

        let tempRoot = FileManager.default.temporaryDirectory.appendingPathComponent("worka-home-widget-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempRoot) }
        let store = WidgetNoteStore(rootDirectory: tempRoot)

        // Saving initial reply writes and triggers reload
        XCTAssertTrue(store.saveHomeMessage(
            connectionId: "conn-1",
            connectionName: "我的电脑",
            desktopId: "desk-main",
            mascot: MiniWindowMascot(sessionId: "home-1", working: false, reply: "已完成构建")
        ))
        // Identical state does not trigger redundant reload
        XCTAssertFalse(store.saveHomeMessage(
            connectionId: "conn-1",
            connectionName: "我的电脑",
            desktopId: "desk-main",
            mascot: MiniWindowMascot(sessionId: "home-1", working: false, reply: "已完成构建")
        ))
        // Switching to working without a new reply preserves the previous reply text
        XCTAssertTrue(store.saveHomeMessage(
            connectionId: "conn-1",
            connectionName: "我的电脑",
            desktopId: "desk-main",
            mascot: MiniWindowMascot(sessionId: "home-1", working: true, reply: nil)
        ))
        let workingRecord = try XCTUnwrap(store.readHomeMessage())
        XCTAssertTrue(workingRecord.working)
        XCTAssertEqual(workingRecord.reply, "已完成构建")

        // Revoking the connection clears the stored Home message
        XCTAssertTrue(store.revokeConnection("conn-1"))
        XCTAssertNil(store.readHomeMessage())
    }
}
