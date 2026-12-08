import Foundation
import XCTest
@testable import WorkaMobileCore

final class CloudSourceTests: XCTestCase {
    private let workspace = "11111111-1111-4111-8111-111111111111"
    private var portal: ConnectionPolicy { get throws { try ConnectionPolicy(address: "https://cloud.example", allowsLoopbackHTTP: false) } }
    private func source(origin: String = "https://exact.workspace.example", entry: String? = nil) throws -> CloudDesktopSource {
        try JSONDecoder().decode(CloudDesktopSource.self, from: JSONSerialization.data(withJSONObject: [
            "id": "cloud-" + workspace, "name": "云端", "kind": "cloud", "origin": origin,
            "entryUrl": entry ?? "https://cloud.example/enter?workspace=" + workspace
        ]))
    }
    private func catalog(instance: String = "pinned-instance") throws -> OwnerDesktopCatalog {
        try JSONDecoder().decode(OwnerDesktopCatalog.self, from: JSONSerialization.data(withJSONObject: [
            "desktopProtocolVersion": 1, "instanceId": instance, "desktops": [["id": "desktop-a", "name": "我的桌面", "archived": false]]
        ]))
    }
    func testPortalMetadataAcceptsOnlyExactEntryAndSecretFreeOrigin() throws {
        _ = try source().validated(portal: portal)
        for origin in ["https://secret@exact.workspace.example", "https://exact.workspace.example/?token=secret", "http://exact.workspace.example", "https://exact.workspace.example/"] {
            XCTAssertThrowsError(try source(origin: origin).validated(portal: portal))
        }
        for entry in ["https://other.example/enter?workspace=" + workspace, "https://cloud.example/enter?workspace=" + workspace + "&token=secret", "https://cloud.example/login?workspace=" + workspace, "https://cloud.example/enter?workspace=unknown"] {
            XCTAssertThrowsError(try source(entry: entry).validated(portal: portal))
        }
        let request = try source().entryRequest(desktopId: "note/with ? characters")
        XCTAssertEqual(URLComponents(url: try XCTUnwrap(request.url), resolvingAgainstBaseURL: false)?.queryItems?.last?.value, "note/with ? characters")
    }
    func testCloudAdmissionPinsCatalogWithoutInventingOwnerCredentials() throws {
        var registry = OwnerConnectionRegistry()
        let source = try source(), catalog = try catalog()
        let first = try registry.admitCloud(source: source, portal: portal, catalog: catalog)
        XCTAssertNil(first.ownerDeviceId)
        XCTAssertEqual(first.kind, .cloud)
        XCTAssertEqual(first.id, "cloud-" + workspace)
        try registry.select(.init(connectionId: first.id, desktopId: "desktop-a"))
        let restored = try JSONDecoder().decode(OwnerConnectionRegistry.self, from: JSONEncoder().encode(registry)).validated(allowsLoopbackHTTP: false)
        XCTAssertEqual(restored.selection?.desktopId, "desktop-a")
        XCTAssertEqual(restored.connections.first?.cloudSource, source)
        XCTAssertThrowsError(try registry.admitCloud(source: source, portal: portal, catalog: self.catalog(instance: "changed-instance")))
        XCTAssertThrowsError(try registry.admitCloud(source: self.source(origin: "https://changed.workspace.example"), portal: portal, catalog: catalog))
        XCTAssertEqual(registry.connections.count, 1)
    }
    func testDirectoryRejectsDuplicateSourcesAndVersionMismatch() throws {
        let value = try source()
        let row = try JSONSerialization.jsonObject(with: JSONEncoder().encode(value))
        let documents: [[String: Any]] = [["version": 1, "sources": [row, row]], ["version": 2, "sources": [row]]]
        for document in documents {
            let sources = try JSONDecoder().decode(CloudDesktopSources.self, from: JSONSerialization.data(withJSONObject: document))
            XCTAssertThrowsError(try sources.validated(portal: portal))
        }
    }
    func testCheckoutOriginsGrantNavigationOnlyAndRejectUnboundedAddresses() throws {
        for origin in ["https://pay.example", "https://pay.example:8443"] {
            let data = try JSONSerialization.data(withJSONObject: ["version": 1, "sources": [], "checkoutOrigins": [origin]])
            let value = try JSONDecoder().decode(CloudDesktopSources.self, from: data)
            XCTAssertEqual(try value.validatedCheckoutOrigins(), [origin])
            XCTAssertTrue(try value.validated(portal: portal).isEmpty)
        }
        for origin in ["http://pay.example", "https://pay.example/path", "https://secret@pay.example", "https://pay.example?token=secret", "https://pay.example/"] {
            let data = try JSONSerialization.data(withJSONObject: ["version": 1, "sources": [], "checkoutOrigins": [origin]])
            let value = try JSONDecoder().decode(CloudDesktopSources.self, from: data)
            XCTAssertThrowsError(try value.validatedCheckoutOrigins())
        }
    }

}
