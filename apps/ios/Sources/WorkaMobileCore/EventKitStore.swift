import Foundation
import CryptoKit
@preconcurrency import EventKit

public struct ReminderList: Identifiable, Sendable {
    public let id: String
    public let title: String
}
public enum EventStoreError: Error { case permissionDenied, invalidList }

@available(macOS 14.0, *)
@MainActor
public final class EventKitReminderStore: ReminderStore {
    nonisolated public let adapterMode: AdapterMode = .eventkit
    private let store = EKEventStore()
    private let mappingURL: URL
    private var lists: [String: String]
    private var active = false

    public init(mappingURL: URL) throws {
        self.mappingURL = mappingURL
        if FileManager.default.fileExists(atPath: mappingURL.path) {
            lists = try JSONDecoder().decode([String: String].self, from: Data(contentsOf: mappingURL))
        } else { lists = [:] }
    }
    public var hasReminderAccess: Bool { EKEventStore.authorizationStatus(for: .reminder) == .fullAccess }
    public func setActive(_ value: Bool) { active = value }
    public func requestReminderAccess() async throws -> Bool { try await store.requestFullAccessToReminders() }
    public func writableLists() throws -> [ReminderList] {
        guard hasReminderAccess else { throw EventStoreError.permissionDenied }
        let available = store.calendars(for: .reminder).filter(\.allowsContentModifications)
        var changed = false
        let result = available.map { calendar in
            let existing = lists.first { $0.value == calendar.calendarIdentifier }?.key
            let ref = existing ?? UUID().uuidString.lowercased()
            if existing == nil { lists[ref] = calendar.calendarIdentifier; changed = true }
            return ReminderList(id: ref, title: calendar.title)
        }
        if changed {
            try FileManager.default.createDirectory(at: mappingURL.deletingLastPathComponent(), withIntermediateDirectories: true)
            try JSONEncoder().encode(lists).write(to: mappingURL, options: [.atomic, .completeFileProtection])
        }
        return result.sorted { $0.title.localizedStandardCompare($1.title) == .orderedAscending }
    }
    public var hasCalendarAccess: Bool { EKEventStore.authorizationStatus(for: .event) == .fullAccess }
    public func requestCalendarAccess() async throws -> Bool { try await store.requestFullAccessToEvents() }
    public func readableCalendars() throws -> [ReminderList] {
        guard hasCalendarAccess else { throw EventStoreError.permissionDenied }
        let result = store.calendars(for: .event).map { calendar in
            let ref = lists.first { $0.value == calendar.calendarIdentifier }?.key ?? UUID().uuidString.lowercased()
            lists[ref] = calendar.calendarIdentifier
            return ReminderList(id: ref, title: calendar.title)
        }
        try FileManager.default.createDirectory(at: mappingURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        try JSONEncoder().encode(lists).write(to: mappingURL, options: [.atomic, .completeFileProtection])
        return result.sorted { $0.title.localizedStandardCompare($1.title) == .orderedAscending }
    }
    public func captureCalendars(references: Set<String>, rangeStart: Date, rangeEnd: Date,
                                 timeZone: String, scopeRevision: Int, includeLocation: Bool = false) throws -> CalendarSnapshot {
        guard active, hasCalendarAccess else { throw EventStoreError.permissionDenied }
        guard !references.isEmpty, rangeEnd > rangeStart, rangeEnd.timeIntervalSince(rangeStart) <= 7 * 86400 else { throw SnapshotError.invalidRange }
        let calendars = try references.map { ref -> EKCalendar in
            guard let id = lists[ref], let calendar = store.calendar(withIdentifier: id), calendar.allowedEntityTypes.contains(.event) else { throw EventStoreError.invalidList }
            return calendar
        }
        let predicate = store.predicateForEvents(withStart: rangeStart, end: rangeEnd, calendars: calendars)
        let events = store.events(matching: predicate).filter { $0.status != .canceled }
        guard events.count <= 200 else { throw SnapshotError.tooManyEvents }
        let formatter = ISO8601DateFormatter()
        let items = events.map { event -> CalendarSnapshot.Event in
            let calendarRef = lists.first { $0.value == event.calendar.calendarIdentifier }!.key
            let occurrence = calendarRef + "|" + event.calendarItemIdentifier + "|" + formatter.string(from: event.startDate)
            let ref = SHA256.hash(data: Data(occurrence.utf8)).map { String(format: "%02x", $0) }.joined()
            return CalendarSnapshot.Event(itemRef: ref, title: event.title ?? "", start: formatter.string(from: event.startDate), end: formatter.string(from: event.endDate), timeZone: event.timeZone?.identifier ?? timeZone, allDay: event.isAllDay, calendarName: event.calendar.title, location: includeLocation ? event.location : nil)
        }
        guard hasCalendarAccess else { throw EventStoreError.permissionDenied }
        return try CalendarSnapshot(capturedAt: Date(), rangeStart: rangeStart, rangeEnd: rangeEnd, timeZone: timeZone, scopeRevision: scopeRevision, events: items)
    }
    private func list(_ reference: String) -> EKCalendar? {
        guard let id = lists[reference], let calendar = store.calendar(withIdentifier: id), calendar.allowedEntityTypes.contains(.reminder) else { return nil }
        return calendar
    }
    public func save(_ envelope: ReminderEnvelope) async throws -> ReminderSaveResult {
        guard active, hasReminderAccess, let list = list(envelope.payload.params.listRef), list.allowsContentModifications else { return .definitelyNotSaved }
        let due = try ReminderEnvelope.date(envelope.payload.params.dueAt)
        let expiry = try ReminderEnvelope.date(envelope.expiresAt)
        guard due > Date(), expiry > Date(), let zone = TimeZone(identifier: envelope.payload.params.timeZone) else { return .definitelyNotSaved }
        var calendar = Calendar(identifier: .gregorian); calendar.timeZone = zone
        var components = calendar.dateComponents([.year, .month, .day, .hour, .minute, .second], from: due)
        components.calendar = calendar; components.timeZone = zone
        let reminder = EKReminder(eventStore: store)
        reminder.calendar = list
        reminder.title = envelope.payload.params.title
        reminder.startDateComponents = components
        reminder.dueDateComponents = components
        reminder.url = URL(string: "worka://action/" + envelope.requestId)
        reminder.addAlarm(EKAlarm(absoluteDate: due))
        // No await between lifecycle/permission checks and the EventKit side effect.
        do { try store.save(reminder, commit: true) } catch { return .uncertain }
        guard let reread = store.calendarItem(withIdentifier: reminder.calendarItemIdentifier) as? EKReminder,
              Self.matches(reread, envelope: envelope, calendarId: list.calendarIdentifier) else { return .uncertain }
        return .saved(objectId: reread.calendarItemIdentifier)
    }
    public func reconcile(_ envelope: ReminderEnvelope, record: ExecutionRecord) async throws -> ReminderSaveResult {
        guard active, hasReminderAccess, let calendar = list(envelope.payload.params.listRef) else { return .uncertain }
        let calendarId = calendar.calendarIdentifier
        // Prefer the durable system identifier, but never turn an edited or
        // moved known object into a search for a replacement in another list.
        var knownId: String?
        if let objectId = record.objectId, let known = store.calendarItem(withIdentifier: objectId) as? EKReminder {
            guard Self.matches(known, envelope: envelope, calendarId: calendarId) else { return .uncertain }
            knownId = known.calendarItemIdentifier
        }
        let expectedId = knownId
        let predicate = store.predicateForReminders(in: [calendar])
        let matchedId: String? = await withCheckedContinuation { continuation in
            let pending = ReminderFetchDeadline(continuation)
            let callback = Self.reconciliationCallback(envelope: envelope, calendarId: calendarId, expectedId: expectedId) { identifier in pending.finish(identifier) }
            let token = store.fetchReminders(matching: predicate, completion: callback)
            pending.arm { self.store.cancelFetchRequest(token) }
        }
        guard active, hasReminderAccess, let matchedId else { return .uncertain }
        return .saved(objectId: matchedId)
    }
    // EventKit completes on its own queue. Construct this callback outside
    // MainActor so nested filters do not inherit actor isolation. Only a scalar
    // identifier crosses to the actor-owned deadline; duplicate markers fail.
    nonisolated private static func reconciliationCallback(envelope: ReminderEnvelope, calendarId: String, expectedId: String?,
        finish: @escaping @MainActor @Sendable (String?) -> Void) -> @Sendable ([EKReminder]?) -> Void {
        { reminders in
            let marked = reminders?.filter { $0.url?.absoluteString == "worka://action/" + envelope.requestId }
            let candidate = marked?.count == 1 ? marked?.first : nil
            let identifier: String?
            if let candidate, Self.matches(candidate, envelope: envelope, calendarId: calendarId),
               expectedId == nil || expectedId == candidate.calendarItemIdentifier { identifier = candidate.calendarItemIdentifier }
            else { identifier = nil }
            Task { @MainActor in finish(identifier) }
        }
    }
    nonisolated private static func matches(_ reminder: EKReminder, envelope: ReminderEnvelope, calendarId: String) -> Bool {
        guard reminder.title == envelope.payload.params.title, reminder.calendar.calendarIdentifier == calendarId,
              reminder.url?.absoluteString == "worka://action/" + envelope.requestId,
              let due = try? ReminderEnvelope.date(envelope.payload.params.dueAt),
              let actualDue = reminder.dueDateComponents?.date,
              let actualStart = reminder.startDateComponents?.date,
              abs(actualDue.timeIntervalSince(due)) < 1,
              abs(actualStart.timeIntervalSince(due)) < 1,
              reminder.alarms?.contains(where: { alarm in alarm.absoluteDate.map { abs($0.timeIntervalSince(due)) < 1 } ?? false }) == true else { return false }
        return true
    }
}
