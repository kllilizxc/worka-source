import Foundation
import CSQLite
import CryptoKit

public enum LedgerError: Error { case database(String), conflict, missing, invalidEvidence }

public struct ExecutionRecord: Codable, Sendable, Equatable {
    public let requestId: String
    public let payloadHash: String
    public let attemptId: String
    public var adapterMode: AdapterMode?
    public var state: ActionStatus
    public var objectId: String?
    public var receiptId: String?
    public var acknowledged: Bool
    public var finishedAt: Double?
    public var detailsRetired: Bool?
    public init(requestId: String, payloadHash: String, attemptId: String, adapterMode: AdapterMode? = .eventkit, state: ActionStatus, objectId: String? = nil, receiptId: String? = nil, acknowledged: Bool) {
        self.requestId = requestId; self.payloadHash = payloadHash; self.attemptId = attemptId; self.adapterMode = adapterMode
        self.state = state; self.objectId = objectId; self.receiptId = receiptId; self.acknowledged = acknowledged
    }
}

// Synchronous SQLite calls stay within one actor turn; no await between the
// durable execution claim and its result. Reopening never grants a new claim.
public actor ExecutionLedger {
    private let database: Database

    public init(path: String) throws {
        database = try Database(path: path)
        try database.execute("PRAGMA journal_mode=WAL")
        try database.execute("PRAGMA synchronous=FULL")
        try database.execute("PRAGMA secure_delete=ON")
        try database.execute("CREATE TABLE IF NOT EXISTS executions (request_id TEXT PRIMARY KEY, record TEXT NOT NULL)")
        try database.execute("CREATE TABLE IF NOT EXISTS prepared_requests (request_id TEXT PRIMARY KEY, envelope TEXT NOT NULL)")
        try database.execute("CREATE TABLE IF NOT EXISTS prepared_tombstones (request_id TEXT PRIMARY KEY, envelope_hash TEXT NOT NULL)")
    }

    /// Persist the immutable proposal before asking the server to start it.
    /// Keep original bytes: changed authorization or expiry must not reuse an ID.
    public func prepare(requestId: String, envelope: Data) throws {
        let encoded = envelope.base64EncodedString()
        try database.transaction {
            if let digest = try database.rows("SELECT envelope_hash FROM prepared_tombstones WHERE request_id = ?", values: [requestId]).first {
                guard digest == Self.digest(envelope) else { throw LedgerError.conflict }
                return
            }
            if try read(requestId)?.detailsRetired == true { throw LedgerError.conflict }
            if let previous = try database.rows("SELECT envelope FROM prepared_requests WHERE request_id = ?", values: [requestId]).first {
                guard previous == encoded else { throw LedgerError.conflict }
                return
            }
            try database.execute("INSERT INTO prepared_requests(request_id, envelope) VALUES (?, ?)", values: [requestId, encoded])
        }
    }

    public func preparedEnvelope(_ requestId: String) throws -> Data? {
        guard let encoded = try database.rows("SELECT envelope FROM prepared_requests WHERE request_id = ?", values: [requestId]).first else { return nil }
        guard let data = Data(base64Encoded: encoded) else { throw LedgerError.invalidEvidence }
        return data
    }

    public func preparedEnvelopes() throws -> [Data] {
        try database.rows("SELECT envelope FROM prepared_requests ORDER BY request_id").map {
            guard let data = Data(base64Encoded: $0) else { throw LedgerError.invalidEvidence }
            return data
        }
    }

    /// Call only after a verified server permit. True is the sole permission for
    /// this caller to enter the side effect; false requires reconciliation.
    public func claim(requestId: String, payloadHash: String, attemptId: String, adapterMode: AdapterMode = .eventkit) throws -> Bool {
        guard !requestId.isEmpty, !payloadHash.isEmpty, !attemptId.isEmpty else { throw LedgerError.invalidEvidence }
        return try database.transaction {
            if let previous = try read(requestId) {
                guard previous.payloadHash == payloadHash, previous.attemptId == attemptId, (previous.adapterMode ?? .eventkit) == adapterMode else { throw LedgerError.conflict }
                return false
            }
            guard try database.rows("SELECT envelope_hash FROM prepared_tombstones WHERE request_id = ?", values: [requestId]).isEmpty else { throw LedgerError.conflict }
            let record = ExecutionRecord(requestId: requestId, payloadHash: payloadHash, attemptId: attemptId,
                                         adapterMode: adapterMode, state: .executing, acknowledged: false)
            try write(record)
            return true
        }
    }

    public func record(_ requestId: String) throws -> ExecutionRecord? { try read(requestId) }

    /// This method records verified evidence, not model-supplied action status.
    /// Ambiguous save failures use uncertain; a missing object is not proof of failure.
    public func complete(requestId: String, attemptId: String, event: ActionEvent, objectId: String? = nil) throws -> ExecutionRecord {
        guard [.saveSucceeded, .definitelyNotSaved, .uncertain].contains(event) else { throw LedgerError.invalidEvidence }
        return try database.transaction {
            guard var record = try read(requestId) else { throw LedgerError.missing }
            guard record.detailsRetired != true else { throw LedgerError.invalidEvidence }
            guard record.attemptId == attemptId else { throw LedgerError.conflict }
            let next = try transition(record.state, event)
            if next == .succeeded {
                guard let objectId, !objectId.isEmpty else { throw LedgerError.invalidEvidence }
                if let old = record.objectId, old != objectId { throw LedgerError.conflict }
            } else if objectId != nil { throw LedgerError.invalidEvidence }
            if next != record.state || record.receiptId == nil {
                record.state = next
                record.objectId = objectId
                record.receiptId = UUID().uuidString.lowercased()
                record.acknowledged = false
                if next == .succeeded || next == .failed { record.finishedAt = Date().timeIntervalSince1970 }
                try write(record)
            }
            return record
        }
    }

    /// A stale acknowledgement cannot hide a later reconciliation receipt.
    public func acknowledge(requestId: String, receiptId: String) throws {
        try database.transaction {
            guard var record = try read(requestId) else { throw LedgerError.missing }
            guard record.receiptId == receiptId else { throw LedgerError.conflict }
            record.acknowledged = true
            try write(record)
        }
    }

    public func pendingReceipts() throws -> [ExecutionRecord] {
        try database.rows("SELECT record FROM executions ORDER BY request_id").map(decode)
            .filter { $0.receiptId != nil && !$0.acknowledged }
    }
    public func recoveryRecords() throws -> [ExecutionRecord] {
        try records().filter { $0.state == .executing || $0.state == .unknown }
    }
    public func records() throws -> [ExecutionRecord] {
        try database.rows("SELECT record FROM executions ORDER BY request_id").map(decode)
    }

    /// Retire only acknowledged terminal evidence. Unknown and unsent receipts
    /// retain the original envelope for reconciliation, never another save.
    /// The compact execution record and prepared hash survive instance restart.
    @discardableResult
    public func purgeTerminalDetails(now: Date = Date()) throws -> [String] {
        let instant = now.timeIntervalSince1970, retention: Double = 30 * 86400
        let retired = try database.transaction {
            var ids: [String] = []
            for var record in try records() where (record.state == .succeeded || record.state == .failed) && record.acknowledged && record.detailsRetired != true {
                guard let finished = record.finishedAt else {
                    // Legacy records receive a full window from first maintenance.
                    record.finishedAt = instant; try write(record); continue
                }
                guard finished + retention <= instant else { continue }
                if let envelope = try preparedEnvelope(record.requestId) {
                    try retirePrepared(record.requestId, envelope)
                }
                record.objectId = nil; record.detailsRetired = true
                try write(record); ids.append(record.requestId)
            }
            // A prepared request without a claim never entered the side effect.
            // After its permission has expired for thirty days, keep only its hash.
            struct Preparation: Decodable { let requestId: String; let envelope: String }
            for row in try database.rows("SELECT json_object('requestId',request_id,'envelope',envelope) FROM prepared_requests") {
                guard let prepared = try? JSONDecoder().decode(Preparation.self, from: Data(row.utf8)),
                      let bytes = Data(base64Encoded: prepared.envelope),
                      let envelope = try? JSONDecoder().decode(ReminderEnvelope.self, from: bytes),
                      envelope.requestId == prepared.requestId,
                      let expires = TransportDate.parse(envelope.expiresAt),
                      expires.timeIntervalSince1970 + retention <= instant,
                      try read(envelope.requestId) == nil else { continue }
                try retirePrepared(envelope.requestId, bytes); ids.append(envelope.requestId)
            }
            return ids
        }
        if !retired.isEmpty { try database.execute("PRAGMA wal_checkpoint(TRUNCATE)") }
        return retired
    }
    private static func digest(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }
    private func retirePrepared(_ id: String, _ envelope: Data) throws {
        try database.execute("INSERT INTO prepared_tombstones(request_id,envelope_hash) VALUES (?,?)", values: [id, Self.digest(envelope)])
        try database.execute("DELETE FROM prepared_requests WHERE request_id = ?", values: [id])
    }

    private func read(_ id: String) throws -> ExecutionRecord? {
        try database.rows("SELECT record FROM executions WHERE request_id = ?", values: [id]).first.map(decode)
    }
    private func decode(_ value: String) throws -> ExecutionRecord {
        try JSONDecoder().decode(ExecutionRecord.self, from: Data(value.utf8))
    }
    private func write(_ record: ExecutionRecord) throws {
        let data = try JSONEncoder().encode(record)
        try database.execute("INSERT INTO executions(request_id, record) VALUES (?, ?) ON CONFLICT(request_id) DO UPDATE SET record=excluded.record",
                             values: [record.requestId, String(decoding: data, as: UTF8.self)])
    }
}

// Each handle belongs to one actor or MainActor store. FULLMUTEX also serializes
// separate SQLite connections; BEGIN IMMEDIATE protects cross-connection claims.
final class Database {
    private var handle: OpaquePointer?
    init(path: String) throws {
        let result = sqlite3_open_v2(path, &handle, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX, nil)
        guard result == SQLITE_OK else {
            let error = LedgerError.database(handle.map { String(cString: sqlite3_errmsg($0)) } ?? "open failed")
            sqlite3_close(handle)
            throw error
        }
        sqlite3_busy_timeout(handle, 5_000)
    }
    deinit { sqlite3_close(handle) }
    func transaction<T>(_ body: () throws -> T) throws -> T {
        try execute("BEGIN IMMEDIATE")
        do {
            let result = try body()
            try execute("COMMIT")
            return result
        } catch {
            try? execute("ROLLBACK")
            throw error
        }
    }
    func execute(_ sql: String, values: [String] = []) throws { _ = try rows(sql, values: values) }
    func rows(_ sql: String, values: [String] = []) throws -> [String] {
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(handle, sql, -1, &statement, nil) == SQLITE_OK else { throw error() }
        defer { sqlite3_finalize(statement) }
        for (index, value) in values.enumerated() {
            let result = value.withCString {
                sqlite3_bind_text(statement, Int32(index + 1), $0, -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self))
            }
            guard result == SQLITE_OK else { throw error() }
        }
        var result: [String] = []
        while true {
            switch sqlite3_step(statement) {
            case SQLITE_ROW:
                if let text = sqlite3_column_text(statement, 0) { result.append(String(cString: text)) }
            case SQLITE_DONE: return result
            default: throw error()
            }
        }
    }
    private func error() -> LedgerError { .database(String(cString: sqlite3_errmsg(handle))) }
}
