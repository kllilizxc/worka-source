import Foundation
import XCTest
@testable import WorkaMobileCore

final class ProtocolTests: XCTestCase {
    struct Fixtures: Decodable {
        struct Payload: Decodable { let name: String; let payload: ReminderPayload; let canonical: String; let hash: String }
        struct Transition: Decodable { let from: ActionStatus; let event: ActionEvent; let to: ActionStatus? }
        let payloads: [Payload]
        let transitions: [Transition]
    }
    func testSharedFixtures() throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        let fixtures = try JSONDecoder().decode(Fixtures.self, from: Data(contentsOf: root.appendingPathComponent("Protocol/fixtures.json")))
        for fixture in fixtures.payloads {
            XCTAssertEqual(fixture.payload.canonicalJSON, fixture.canonical, fixture.name)
            XCTAssertEqual(fixture.payload.payloadHash, fixture.hash, fixture.name)
        }
        for fixture in fixtures.transitions {
            if let expected = fixture.to {
                XCTAssertEqual(try transition(fixture.from, fixture.event), expected)
            } else {
                XCTAssertThrowsError(try transition(fixture.from, fixture.event))
            }
        }
    }
}
