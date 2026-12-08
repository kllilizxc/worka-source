import Foundation
import XCTest
@testable import WorkaMobileCore
final class TimeZoneTests: XCTestCase {
    func testSharedCatalogueAndPlatformSupport() throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let fixture = try JSONSerialization.jsonObject(with: Data(contentsOf: root.appendingPathComponent("Protocol/time-zones.json"))) as! [String: Any]
        let names = fixture["names"] as! [String]
        XCTAssertEqual(Set(names), TimeZoneRules.identifiers)
        for name in names { XCTAssertTrue(TimeZoneRules.supports(name), name) }
        for name in ["asia/shanghai", "+01:00", "CST", "Mars/Olympus"] { XCTAssertFalse(TimeZoneRules.supports(name), name) }
    }
}
