import XCTest
@testable import WorkaMobileCore

final class WorkbenchRecoveryContextTests: XCTestCase {
    private let connection = OwnerConnection(id: "connection", name: "Computer", kind: .local,
        origin: "https://computer.example/", ownerDeviceId: "phone", instanceId: "instance")
    private func context(_ edit: (inout [String: Any]) -> Void = { _ in }) throws -> WorkbenchRecoveryContext {
        var value: [String: Any] = ["version": 1,
            "identity": ["sourceId": "remote-instance", "instanceId": "instance", "accountId": "account", "deviceId": "phone"],
            "source": ["version": 1, "id": "remote-instance", "name": "Computer", "kind": "remote"],
            "desktopId": "desktop", "profileKey": "profile", "connectionId": "connection", "origin": "https://computer.example"]
        edit(&value)
        return try JSONDecoder().decode(WorkbenchRecoveryContext.self, from: JSONSerialization.data(withJSONObject: value))
    }
    func testRestorationPinsSourceDeviceAndOriginalConnection() throws {
        let value = try context().validated(connection: connection)
        XCTAssertEqual(value.desktopId, "desktop")
        XCTAssertEqual(try value.identity.owner, #"["remote-instance","instance","account","phone"]"#)
        XCTAssertThrowsError(try context { $0["origin"] = "https://other.example" }.validated(connection: connection))
        XCTAssertThrowsError(try context { $0["connectionId"] = "other" }.validated(connection: connection))
        XCTAssertThrowsError(try context { $0["identity"] = ["sourceId": "remote-instance", "instanceId": "other", "accountId": "account", "deviceId": "phone"] }.validated(connection: connection))
        XCTAssertThrowsError(try context { $0["identity"] = ["sourceId": "remote-instance", "instanceId": "instance", "accountId": "account", "deviceId": "another-phone"] }.validated(connection: connection))
    }
    func testSourceAndSelectionCannotSmuggleAnotherScope() throws {
        XCTAssertThrowsError(try context { $0["source"] = ["version": 1, "id": "other", "name": "Computer", "kind": "remote"] }.validated(connection: connection))
        XCTAssertThrowsError(try context { $0["desktopId"] = "desktop\nother" }.validated(connection: connection))
        XCTAssertThrowsError(try context { $0["profileKey"] = String(repeating: "a", count: 257) }.validated(connection: connection))
        XCTAssertThrowsError(try context { $0["version"] = 2 }.validated(connection: connection))
        XCTAssertThrowsError(try context { $0["hash"] = "https://another.example" }.validated(connection: connection))
        XCTAssertThrowsError(try context { $0["hash"] = "#note\nother" }.validated(connection: connection))
        XCTAssertEqual(try context { $0["hash"] = "#note/task" }.validated(connection: connection).hash, "#note/task")
    }
    func testOnlyNonSecretContextFieldsArePersisted() throws {
        let value = try context { $0["token"] = "must-not-survive"; $0["nativeUrl"] = "https://private.example/token" }
        let stored = String(decoding: try JSONEncoder().encode(value), as: UTF8.self)
        XCTAssertFalse(stored.contains("must-not-survive")); XCTAssertFalse(stored.contains("private.example"))
        XCTAssertEqual(value.profileKey, "profile")
    }
    func testDeletedCachedDesktopCanHandOffToAuthoritativeFallback() throws {
        let catalog = OwnerDesktopCatalog(desktopProtocolVersion: 1, instanceId: "instance", desktops: [
            .init(id: "archived", name: "Old", archived: true), .init(id: "available", name: "Current", archived: false)
        ])
        let signal: [String: Any] = ["version": 1, "method": "workbench.readable", "generation": "current", "connectionId": "connection", "desktopId": "available"]
        for missing in ["deleted", "archived"] {
            let expected = catalog.recoveryIdentity(connectionId: "connection", preferredDesktopId: missing)
            XCTAssertNil(expected.desktopId)
            XCTAssertEqual(try WorkbenchReadable.parse(signal, generation: "current", expectedIdentity: expected).identity?.desktopId, "available")
        }
        let retained = catalog.recoveryIdentity(connectionId: "connection", preferredDesktopId: "available")
        XCTAssertEqual(retained.desktopId, "available")
        var wrong = signal; wrong["desktopId"] = "other"
        XCTAssertThrowsError(try WorkbenchReadable.parse(wrong, generation: "current", expectedIdentity: retained))
    }
}
