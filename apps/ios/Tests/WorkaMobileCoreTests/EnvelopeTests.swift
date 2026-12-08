import Foundation
import XCTest
@testable import WorkaMobileCore

final class EnvelopeTests: XCTestCase {
    private let scope = DeviceScope(instanceId: "11111111-1111-4111-8111-111111111111", deviceId: "22222222-2222-4222-8222-222222222222", noteId: "note-fixture", revision: 3, listRef: "list-fixture")
    private func fixture() throws -> [String: Any] {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let json = try JSONSerialization.jsonObject(with: Data(contentsOf: root.appendingPathComponent("Protocol/fixtures.json"))) as! [String: Any]
        let first = (json["payloads"] as! [[String: Any]])[0]
        var result = first["payload"] as! [String: Any]
        result.merge(["protocolVersion": 1, "requestId": "33333333-3333-4333-8333-333333333333", "createdAt": "2026-10-03T10:00:00Z", "expiresAt": "2026-10-03T10:30:00Z", "authorizationRef": "server-auth", "payloadHash": first["hash"]!]) { _, new in new }
        return result
    }
    private func parse(_ value: [String: Any]) throws -> ReminderEnvelope {
        try ReminderEnvelope.parse(JSONSerialization.data(withJSONObject: value), scope: scope, now: ReminderEnvelope.date("2026-10-03T10:01:00Z"))
    }
    func testValidEnvelopeAndStrictFields() throws {
        let base = try fixture()
        XCTAssertEqual(try parse(base).payload.params.title, "带充电器")
        var extra = base; extra["approved"] = true
        XCTAssertThrowsError(try parse(extra))
        var missing = base; missing.removeValue(forKey: "authorizationRef")
        XCTAssertThrowsError(try parse(missing))
        var nulled = base; nulled["authorizationRef"] = NSNull()
        XCTAssertThrowsError(try parse(nulled))
    }
    func testBindingHashAndExpiry() throws {
        for (key, value) in [("deviceId", "44444444-4444-4444-8444-444444444444" as Any), ("scopeRevision", 4), ("payloadHash", String(repeating: "0", count: 64)), ("expiresAt", "2026-10-03T10:01:00Z"), ("expiresAt", "2026-10-03T10:31:00Z"), ("createdAt", "2026-10-03T10:02:00Z")] {
            var changed = try fixture(); changed[key] = value
            XCTAssertThrowsError(try parse(changed), key)
        }
    }
    func testRejectNormalizedInvalidDatesAndUnknownZones() throws {
        XCTAssertThrowsError(try ReminderEnvelope.date("2026-02-30T10:00:00Z"))
        XCTAssertThrowsError(try ReminderEnvelope.date("2026-10-03T10:00:00+00:00"))
        var changed = try fixture()
        var params = changed["params"] as! [String: Any]
        params["timeZone"] = "Mars/Olympus"; changed["params"] = params
        XCTAssertThrowsError(try parse(changed))
    }
    func testHTTPDecodeDoesNotDiscardUnknownFields() throws {
        for nested in [false, true] {
            var value = try fixture()
            if nested {
                var params = value["params"] as! [String: Any]
                params["notes"] = "not permitted"; value["params"] = params
            } else { value["approved"] = true }
            let response: [String: Any] = ["envelope": value, "status": "pending"]
            XCTAssertThrowsError(try JSONDecoder().decode(RemoteAction.self, from: JSONSerialization.data(withJSONObject: response)))
        }
        let valid: [String: Any] = ["envelope": try fixture(), "status": "pending"]
        XCTAssertEqual(try JSONDecoder().decode(RemoteAction.self, from: JSONSerialization.data(withJSONObject: valid)).status, .pending)
    }

    func testSharedWireEnvelopeCases() throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let fixture = try JSONSerialization.jsonObject(with: Data(contentsOf: root.appendingPathComponent("Protocol/envelope-fixtures.json"))) as! [String: Any]
        let now = try ReminderEnvelope.date(fixture["now"] as! String)
        for row in fixture["cases"] as! [[String: Any]] {
            let raw = Data((row["json"] as! String).utf8), name = row["name"] as! String
            if row["valid"] as! Bool { XCTAssertNoThrow(try ReminderEnvelope.parse(raw, scope: scope, now: now), name) }
            else { XCTAssertThrowsError(try ReminderEnvelope.parse(raw, scope: scope, now: now), name) }
        }
    }

}
