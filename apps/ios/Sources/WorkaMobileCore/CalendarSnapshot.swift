import Foundation

public enum SnapshotError: Error { case invalidRange, tooManyEvents, tooLarge, invalidEvent }
public struct CalendarSnapshot: Codable, Sendable {
    public struct Event: Codable, Sendable {
        public let itemRef: String
        public let title: String
        public let start: String
        public let end: String
        public let timeZone: String
        public let allDay: Bool
        public let calendarName: String
        public let location: String?
        public init(itemRef: String, title: String, start: String, end: String, timeZone: String, allDay: Bool, calendarName: String, location: String? = nil) {
            self.itemRef = itemRef; self.title = title; self.start = start; self.end = end
            self.timeZone = timeZone; self.allDay = allDay; self.calendarName = calendarName; self.location = location
        }
    }
    public let snapshotId: String
    public let capturedAt: String
    public let rangeStart: String
    public let rangeEnd: String
    public let timeZone: String
    public let scopeRevision: Int
    public let events: [Event]
    public let truncated: Bool
    public init(capturedAt: Date, rangeStart: Date, rangeEnd: Date, timeZone: String, scopeRevision: Int, events: [Event]) throws {
        let formatter = ISO8601DateFormatter()
        snapshotId = UUID().uuidString.lowercased()
        self.capturedAt = formatter.string(from: capturedAt)
        self.rangeStart = formatter.string(from: rangeStart); self.rangeEnd = formatter.string(from: rangeEnd)
        self.timeZone = timeZone; self.scopeRevision = scopeRevision; self.events = events; truncated = false
        _ = try encoded()
    }
    public func encoded() throws -> Data {
        let start = try ReminderEnvelope.date(rangeStart), end = try ReminderEnvelope.date(rangeEnd)
        let captured = try ReminderEnvelope.date(capturedAt)
        guard end > start, end.timeIntervalSince(start) <= 7 * 86400,
              end <= captured.addingTimeInterval(7 * 86400),
              start >= captured.addingTimeInterval(-300), scopeRevision > 0, !truncated,
              TimeZoneRules.supports(timeZone) else { throw SnapshotError.invalidRange }
        guard events.count <= 200 else { throw SnapshotError.tooManyEvents }
        var refs = Set<String>()
        for event in events {
            let eventStart = try ReminderEnvelope.date(event.start), eventEnd = try ReminderEnvelope.date(event.end)
            guard !event.itemRef.isEmpty, event.itemRef.unicodeScalars.count <= 256, refs.insert(event.itemRef).inserted,
                  eventEnd >= eventStart, eventStart < end, eventEnd >= start,
                  event.title.unicodeScalars.count <= 1000, event.calendarName.unicodeScalars.count <= 256,
                  event.location.map({ $0.unicodeScalars.count <= 2000 }) ?? true,
                  TimeZoneRules.supports(event.timeZone) else { throw SnapshotError.invalidEvent }
        }
        let data = try JSONEncoder().encode(self)
        guard data.count <= 256 * 1024 else { throw SnapshotError.tooLarge }
        return data
    }
}
