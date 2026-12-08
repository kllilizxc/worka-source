import Foundation
import XCTest
@testable import WorkaMobileCore

private actor TestTransport: ReminderTransport {
    var receipts = 0
    var starts = 0
    var loseStartReply = false
    func loseNextStartReply() { loseStartReply = true }
    var failReceipt = true
    var startHook: (@Sendable () async -> Void)?
    func setHook(_ hook: @escaping @Sendable () async -> Void) { startHook = hook }
    func allowReceipts() { failReceipt = false }
    func start(_ envelope: ReminderEnvelope) async throws -> ExecutionPermit {
        starts += 1
        await startHook?()
        if loseStartReply { loseStartReply = false; throw URLError(.networkConnectionLost) }
        return ExecutionPermit(requestId: envelope.requestId, payloadHash: envelope.payloadHash, attemptId: "attempt")
    }
    func sendReceipt(_ record: ExecutionRecord) async throws {
        if failReceipt { throw URLError(.networkConnectionLost) }
        receipts += 1
    }
}
private actor TestStore: ReminderStore {
    nonisolated public let adapterMode: AdapterMode = .eventkit
    var saves = 0
    var uncertain = false
    func makeUncertain() { uncertain = true }
    func save(_ envelope: ReminderEnvelope) async throws -> ReminderSaveResult {
        saves += 1
        if uncertain { throw URLError(.unknown) }
        return .saved(objectId: "fixture-object")
    }
    func reconcile(_ envelope: ReminderEnvelope, record: ExecutionRecord) async throws -> ReminderSaveResult { .saved(objectId: "fixture-object") }
}

@MainActor
final class ExecutorTests: XCTestCase {
    private func fixture() throws -> Data {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let json = try JSONSerialization.jsonObject(with: Data(contentsOf: root.appendingPathComponent("Protocol/fixtures.json"))) as! [String: Any]
        let first = (json["payloads"] as! [[String: Any]])[0]
        var value = first["payload"] as! [String: Any]
        value.merge(["protocolVersion": 1, "requestId": "33333333-3333-4333-8333-333333333333", "createdAt": "2026-10-03T10:00:00Z", "expiresAt": "2026-10-03T10:30:00Z", "authorizationRef": "server-auth", "payloadHash": first["hash"]!]) { _, new in new }
        return try JSONSerialization.data(withJSONObject: value)
    }
    private func setup() throws -> (ReminderExecutor, ExecutionLedger, TestTransport, TestStore) {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        addTeardownBlock { try FileManager.default.removeItem(at: directory) }
        let ledger = try ExecutionLedger(path: directory.appendingPathComponent("ledger.sqlite").path)
        let transport = TestTransport(), store = TestStore()
        let now = try ReminderEnvelope.date("2026-10-03T10:01:00Z")
        let scope = DeviceScope(instanceId: "11111111-1111-4111-8111-111111111111", deviceId: "22222222-2222-4222-8222-222222222222", noteId: "note-fixture", revision: 3, listRef: "list-fixture")
        return (ReminderExecutor(ledger: ledger, transport: transport, store: store, scope: scope, clock: { now }), ledger, transport, store)
    }
    func testReceiptFailureCannotReplaySave() async throws {
        let (executor, ledger, transport, store) = try setup()
        await executor.setActive(true)
        let data = try fixture()
        let first = try await executor.execute(data)
        XCTAssertEqual(first.state, .succeeded)
        do { try await executor.flushReceipts(); XCTFail("Expected disconnect") } catch {}
        let retry = try await executor.execute(data)
        XCTAssertEqual(first.receiptId, retry.receiptId)
        await transport.allowReceipts()
        try await executor.flushReceipts()
        let saves = await store.saves
        let receipts = try await ledger.pendingReceipts()
        XCTAssertEqual(saves, 1); XCTAssertTrue(receipts.isEmpty)
    }
    func testBackgroundDuringStartDoesNotSaveAndKeepsPreparedRequest() async throws {
        let (executor, ledger, transport, store) = try setup()
        await executor.setActive(true)
        await transport.setHook { await executor.setActive(false) }
        do { _ = try await executor.execute(fixture()); XCTFail("Expected inactive") } catch ExecutorError.inactive {}
        let saves = await store.saves
        let prepared = try await ledger.preparedEnvelopes()
        XCTAssertEqual(saves, 0); XCTAssertEqual(prepared.count, 1)
    }
    func testRevocationStopsNewSaveWhileHistoricalReconciliationAndReceiptsRemainAllowed() async throws {
        let (executor, ledger, transport, store) = try setup()
        await executor.setActive(true)
        await store.makeUncertain()
        let original = try await executor.execute(fixture())
        await executor.setExecutionAuthorized(false)
        do { _ = try await executor.execute(fixture()); XCTFail("New execution after revoke") } catch ExecutorError.inactive {}
        let reconciled = try await executor.reconcile(original.requestId)
        XCTAssertEqual(reconciled.state,.succeeded)
        await transport.allowReceipts();try await executor.flushReceipts()
        let saves=await store.saves,pending=try await ledger.pendingReceipts()
        XCTAssertEqual(saves,1);XCTAssertTrue(pending.isEmpty)
    }
    func testUncertainSaveReconcilesWithoutCreatingAgain() async throws {
        let (executor, _, _, store) = try setup()
        await executor.setActive(true); await store.makeUncertain()
        let record = try await executor.execute(fixture())
        XCTAssertEqual(record.state, .unknown)
        let recovered = try await executor.reconcile(record.requestId)
        XCTAssertEqual(recovered.state, .succeeded)
        let saves = await store.saves
        XCTAssertEqual(saves, 1)
    }

    func testLostStartReplyResumesFromReopenedPreparedLedgerExactlyOnce() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let path = directory.appendingPathComponent("ledger.sqlite").path
        let scope = DeviceScope(instanceId: "11111111-1111-4111-8111-111111111111", deviceId: "22222222-2222-4222-8222-222222222222", noteId: "note-fixture", revision: 3, listRef: "list-fixture")
        let now = try ReminderEnvelope.date("2026-10-03T10:01:00Z")
        let transport = TestTransport(), store = TestStore()
        let data = try fixture(), envelope = try JSONDecoder().decode(ReminderEnvelope.self, from: data)
        let firstLedger = try ExecutionLedger(path: path)
        let first = ReminderExecutor(ledger: firstLedger, transport: transport, store: store, scope: scope, clock: { now })
        await first.setActive(true); await transport.loseNextStartReply()
        do { _ = try await first.execute(data); XCTFail("Expected lost start response") } catch is URLError {}
        let before = try await firstLedger.record(envelope.requestId)
        XCTAssertNil(before)
        await first.setActive(false)
        let reopened = try ExecutionLedger(path: path)
        let resumed = ReminderExecutor(ledger: reopened, transport: transport, store: store, scope: scope, clock: { now })
        await resumed.setActive(true)
        let action = RemoteAction(envelope: envelope, adapterMode: .eventkit, status: .executing, attemptId: "attempt")
        let recovered = try await resumed.recover(action)
        XCTAssertEqual(recovered?.state, .succeeded)
        XCTAssertEqual(recovered?.attemptId, "attempt")
        _ = try await resumed.recover(action)
        let saves = await store.saves, starts = await transport.starts
        XCTAssertEqual(saves, 1); XCTAssertEqual(starts, 2)
    }
    func testRecoveryCannotCreateWithoutPreparedEvidenceOrFromUnknown() async throws {
        let (executor, ledger, transport, store) = try setup()
        await executor.setActive(true)
        let data = try fixture(), envelope = try JSONDecoder().decode(ReminderEnvelope.self, from: data)
        let executing = RemoteAction(envelope: envelope, adapterMode: .eventkit, status: .executing, attemptId: "attempt")
        let absent = try await executor.recover(executing)
        XCTAssertNil(absent)
        try await ledger.prepare(requestId: envelope.requestId, envelope: data)
        let unknown = RemoteAction(envelope: envelope, adapterMode: .eventkit, status: .unknown, attemptId: "attempt")
        let unresolved = try await executor.recover(unknown)
        XCTAssertNil(unresolved)
        let saves = await store.saves, starts = await transport.starts
        XCTAssertEqual(saves, 0); XCTAssertEqual(starts, 0)
    }
    func testActorReentrancyDoesNotAdmitSecondExecution() async throws {
        let (executor, _, transport, store) = try setup()
        let data = try fixture()
        await executor.setActive(true)
        await transport.setHook {
            do { _ = try await executor.execute(data); XCTFail("Expected non-reentrant gate") }
            catch ExecutorError.busy {} catch { XCTFail("Unexpected error: \(error)") }
        }
        _ = try await executor.execute(data)
        let saves = await store.saves
        XCTAssertEqual(saves, 1)
    }
}
