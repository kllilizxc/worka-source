import Foundation

/// Synthetic objects only. Uses a separate SQLite file and never imports EventKit.
@MainActor
public final class PersistentFakeReminderStore: ReminderStore {
    nonisolated public let adapterMode: AdapterMode = .fake
    public enum FailurePoint { case none, beforeSave, afterSave }
    public var failurePoint: FailurePoint = .none
    private let database: Database
    private var active = false
    public init(path: String) throws {
        database = try Database(path: path)
        try database.execute("PRAGMA journal_mode=WAL")
        try database.execute("PRAGMA synchronous=FULL")
        try database.execute("CREATE TABLE IF NOT EXISTS fake_objects (request_id TEXT PRIMARY KEY, payload_hash TEXT NOT NULL, object_id TEXT NOT NULL)")
    }
    public func setActive(_ value: Bool) { active = value }
    public func save(_ envelope: ReminderEnvelope) async throws -> ReminderSaveResult {
        guard active else { return .definitelyNotSaved }
        if failurePoint == .beforeSave { return .definitelyNotSaved }
        let objectId = "worka-fake:" + envelope.requestId
        try database.transaction {
            if let previous = try database.rows("SELECT payload_hash FROM fake_objects WHERE request_id = ?", values: [envelope.requestId]).first {
                guard previous == envelope.payloadHash else { throw LedgerError.conflict }
            } else {
                try database.execute("INSERT INTO fake_objects VALUES (?, ?, ?)", values: [envelope.requestId, envelope.payloadHash, objectId])
            }
        }
        if failurePoint == .afterSave { return .uncertain }
        return .saved(objectId: objectId)
    }
    public func reconcile(_ envelope: ReminderEnvelope, record: ExecutionRecord) async throws -> ReminderSaveResult {
        guard failurePoint != .afterSave else { return .uncertain }
        guard active, record.adapterMode == .fake, record.payloadHash == envelope.payloadHash else { return .uncertain }
        guard let objectId = try database.rows("SELECT object_id FROM fake_objects WHERE request_id = ? AND payload_hash = ?", values: [envelope.requestId, envelope.payloadHash]).first else { return .uncertain }
        return .saved(objectId: objectId)
    }
    public func objectCount() throws -> Int {
        Int(try database.rows("SELECT count(*) FROM fake_objects").first ?? "0") ?? 0
    }
}
