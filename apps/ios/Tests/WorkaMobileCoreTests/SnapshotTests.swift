import Foundation
import XCTest
@testable import WorkaMobileCore

final class SnapshotTests: XCTestCase {
    func testEmptyAndMinimalFields() throws {
        let now = try ReminderEnvelope.date("2026-10-03T10:00:00Z")
        let event = CalendarSnapshot.Event(itemRef: "opaque", title: "合成日程", start: "2026-10-03T10:00:00Z", end: "2026-10-03T11:00:00Z", timeZone: "Asia/Shanghai", allDay: false, calendarName: "选中日历")
        let snapshot = try CalendarSnapshot(capturedAt: now, rangeStart: now, rangeEnd: now.addingTimeInterval(86400), timeZone: "Asia/Shanghai", scopeRevision: 1, events: [event])
        let json = try JSONSerialization.jsonObject(with: snapshot.encoded()) as! [String: Any]
        let item = (json["events"] as! [[String: Any]])[0]
        XCTAssertEqual(Set(item.keys), Set(["itemRef", "title", "start", "end", "timeZone", "allDay", "calendarName"]))
        let empty = try CalendarSnapshot(capturedAt: now, rangeStart: now, rangeEnd: now.addingTimeInterval(86400), timeZone: "UTC", scopeRevision: 1, events: [])
        XCTAssertTrue(empty.events.isEmpty); XCTAssertFalse(empty.truncated)
    }
    func testLimitsAndDuplicateOccurrences() throws {
        let now = try ReminderEnvelope.date("2026-10-03T10:00:00Z")
        func make(_ events: [CalendarSnapshot.Event], days: Double = 7) throws -> CalendarSnapshot {
            try CalendarSnapshot(capturedAt: now, rangeStart: now, rangeEnd: now.addingTimeInterval(days * 86400), timeZone: "UTC", scopeRevision: 1, events: events)
        }
        let event = CalendarSnapshot.Event(itemRef: "opaque", title: "合成", start: "2026-10-03T10:00:00Z", end: "2026-10-03T11:00:00Z", timeZone: "UTC", allDay: false, calendarName: "test")
        XCTAssertThrowsError(try make([], days: 8))
        XCTAssertThrowsError(try make([event, event]))
        XCTAssertThrowsError(try make(Array(repeating: event, count: 201)))
        let large = (0..<200).map { CalendarSnapshot.Event(itemRef: "event-\($0)", title: String(repeating: "中", count: 1000), start: event.start, end: event.end, timeZone: "UTC", allDay: false, calendarName: "test") }
        XCTAssertThrowsError(try make(large))
    }
}
