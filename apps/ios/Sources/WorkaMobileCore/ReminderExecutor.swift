import Foundation

public struct ExecutionPermit: Sendable {
    public let requestId: String
    public let payloadHash: String
    public let attemptId: String
    public init(requestId: String, payloadHash: String, attemptId: String) {
        self.requestId = requestId; self.payloadHash = payloadHash; self.attemptId = attemptId
    }
}
public protocol ReminderTransport: Sendable {
    /// Authenticated server endpoint must validate consent, binding, expiry and
    /// perform an atomic start; repeated calls return the same durable attempt.
    func start(_ envelope: ReminderEnvelope) async throws -> ExecutionPermit
    func sendReceipt(_ record: ExecutionRecord) async throws
}
public enum ReminderSaveResult: Sendable {
    case saved(objectId: String)
    case definitelyNotSaved
    case uncertain
}
public enum AdapterMode: String, Codable, Sendable { case eventkit, fake }
public protocol ReminderStore: Sendable {
    var adapterMode: AdapterMode { get }
    /// The real adapter must recheck lifecycle, permission and list availability
    /// immediately before EventKit.save. A thrown error is conservatively unknown.
    func save(_ envelope: ReminderEnvelope) async throws -> ReminderSaveResult
    /// Missing, multiple or mismatched objects are uncertain, never a retry grant.
    func reconcile(_ envelope: ReminderEnvelope, record: ExecutionRecord) async throws -> ReminderSaveResult
}
public enum ExecutorError: Error { case busy, inactive, invalidPermit, wrongAdapter }

public actor ReminderExecutor {
    private let ledger: ExecutionLedger
    private let transport: any ReminderTransport
    private let store: any ReminderStore
    private let clock: @Sendable () -> Date
    private var scope: DeviceScope
    private var active = false
    private var executionAuthorized = true
    private var busy = false
    private var scopeGeneration = 0

    public init(ledger: ExecutionLedger, transport: any ReminderTransport, store: any ReminderStore,
                scope: DeviceScope, clock: @escaping @Sendable () -> Date = { Date() }) {
        self.ledger = ledger; self.transport = transport; self.store = store
        self.scope = scope; self.clock = clock
    }
    public func setActive(_ active: Bool) { self.active = active; scopeGeneration += 1 }
    public func setScope(_ scope: DeviceScope) { self.scope = scope; scopeGeneration += 1 }
    public func setExecutionAuthorized(_ value: Bool) { executionAuthorized = value; scopeGeneration += 1 }

    public func execute(_ data: Data) async throws -> ExecutionRecord {
        guard store.adapterMode == scope.adapterMode else { throw ExecutorError.wrongAdapter }
        guard active, executionAuthorized else { throw ExecutorError.inactive }
        guard !busy else { throw ExecutorError.busy }
        busy = true
        defer { busy = false }
        let generation = scopeGeneration
        let envelope = try ReminderEnvelope.parse(data, scope: scope, now: clock())
        // Canonicalize wire formatting before persisting, preserving all fields.
        let normalized = try JSONSerialization.data(withJSONObject: JSONSerialization.jsonObject(with: data), options: [.sortedKeys])
        try await ledger.prepare(requestId: envelope.requestId, envelope: normalized)
        if let previous = try await ledger.record(envelope.requestId) {
            guard previous.payloadHash == envelope.payloadHash, (previous.adapterMode ?? .eventkit) == store.adapterMode else { throw LedgerError.conflict }
            return previous // Receipt retry/reconciliation are separate from execution.
        }
        guard active, executionAuthorized, generation == scopeGeneration else { throw ExecutorError.inactive }
        let permit = try await transport.start(envelope)
        guard permit.requestId == envelope.requestId, permit.payloadHash == envelope.payloadHash,
              !permit.attemptId.isEmpty else { throw ExecutorError.invalidPermit }
        guard active, executionAuthorized, generation == scopeGeneration else { throw ExecutorError.inactive }
        try envelope.validate(scope: scope, now: clock())
        let claimed = try await ledger.claim(requestId: envelope.requestId, payloadHash: envelope.payloadHash, attemptId: permit.attemptId, adapterMode: store.adapterMode)
        guard claimed else {
            guard let record = try await ledger.record(envelope.requestId) else { throw LedgerError.missing }
            return record
        }
        // Actor reentrancy at the durable claim can change lifecycle. No side
        // effect was entered in that case, so failure evidence is definitive.
        guard active, executionAuthorized, generation == scopeGeneration else {
            return try await ledger.complete(requestId: envelope.requestId, attemptId: permit.attemptId, event: .definitelyNotSaved)
        }
        do { try envelope.validate(scope: scope, now: clock()) }
        catch {
            return try await ledger.complete(requestId: envelope.requestId, attemptId: permit.attemptId, event: .definitelyNotSaved)
        }
        let result: ReminderSaveResult
        do { result = try await store.save(envelope) } catch { result = .uncertain }
        return try await persist(result, requestId: envelope.requestId, attemptId: permit.attemptId)
    }

    /// Resume only the pre-claim window evidenced by this installation's durable
    /// prepared request. A claim means save may have happened: reconcile instead.
    /// Server unknown is never a fresh side-effect grant, even without a claim.
    public func recover(_ action: RemoteAction) async throws -> ExecutionRecord? {
        guard action.status == .executing || action.status == .unknown else { throw ExecutorError.invalidPermit }
        let id = action.envelope.requestId
        if try await ledger.record(id) != nil { return try await reconcile(id) }
        guard action.status == .executing, let prepared = try await ledger.preparedEnvelope(id) else { return nil }
        let original = try JSONDecoder().decode(ReminderEnvelope.self, from: prepared)
        let incoming = try JSONEncoder().encode(action.envelope)
        let originalValue = try JSONSerialization.jsonObject(with: prepared) as? NSDictionary
        let incomingValue = try JSONSerialization.jsonObject(with: incoming) as? NSDictionary
        guard original.requestId == id, originalValue == incomingValue else { throw LedgerError.conflict }
        return try await execute(prepared)
    }

    public func reconcile(_ requestId: String) async throws -> ExecutionRecord {
        guard store.adapterMode == scope.adapterMode else { throw ExecutorError.wrongAdapter }
        guard active else { throw ExecutorError.inactive }
        guard !busy else { throw ExecutorError.busy }
        busy = true; defer { busy = false }
        guard let record = try await ledger.record(requestId) else { throw LedgerError.missing }
        guard (record.adapterMode ?? .eventkit) == store.adapterMode else { throw ExecutorError.wrongAdapter }
        guard record.state == .executing || record.state == .unknown else { return record }
        guard let prepared = try await ledger.preparedEnvelope(requestId) else { throw LedgerError.missing }
        let envelope = try JSONDecoder().decode(ReminderEnvelope.self, from: prepared)
        guard envelope.requestId == requestId,
              envelope.payloadHash == record.payloadHash, envelope.payload.payloadHash == record.payloadHash else { throw LedgerError.conflict }
        // Historical reconciliation must work after execution permission expires.
        // Adapter receives the original list reference, never the current default.
        let result: ReminderSaveResult
        do { result = try await store.reconcile(envelope, record: record) } catch { result = .uncertain }
        return try await persist(result, requestId: requestId, attemptId: record.attemptId)
    }

    public func flushReceipts() async throws {
        guard !busy else { throw ExecutorError.busy }
        busy = true; defer { busy = false }
        for record in try await ledger.pendingReceipts() {
            guard let receiptId = record.receiptId else { throw LedgerError.invalidEvidence }
            try await transport.sendReceipt(record)
            try await ledger.acknowledge(requestId: record.requestId, receiptId: receiptId)
        }
    }
    private func persist(_ result: ReminderSaveResult, requestId: String, attemptId: String) async throws -> ExecutionRecord {
        switch result {
        case .saved(let objectId): return try await ledger.complete(requestId: requestId, attemptId: attemptId, event: .saveSucceeded, objectId: objectId)
        case .definitelyNotSaved: return try await ledger.complete(requestId: requestId, attemptId: attemptId, event: .definitelyNotSaved)
        case .uncertain: return try await ledger.complete(requestId: requestId, attemptId: attemptId, event: .uncertain)
        }
    }
}
