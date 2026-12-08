import Foundation
import XCTest
@testable import WorkaMobileCore
private actor FakeTransport: ReminderTransport {
    var starts = 0
    func start(_ envelope: ReminderEnvelope) async throws -> ExecutionPermit {
        starts += 1
        return ExecutionPermit(requestId: envelope.requestId, payloadHash: envelope.payloadHash, attemptId: "fake-attempt")
    }
    func sendReceipt(_ record: ExecutionRecord) async throws {}
}
@MainActor
final class FakeStoreTests: XCTestCase {
    private func fixture() throws -> Data {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let file = try JSONSerialization.jsonObject(with: Data(contentsOf: root.appendingPathComponent("Protocol/envelope-fixtures.json"))) as! [String: Any]
        return Data(((file["cases"] as! [[String: Any]])[0]["json"] as! String).utf8)
    }
    private func scope(_ mode: AdapterMode) -> DeviceScope {
        DeviceScope(instanceId: "11111111-1111-4111-8111-111111111111", deviceId: "22222222-2222-4222-8222-222222222222", noteId: "note-fixture", revision: 3, listRef: "list-fixture", adapterMode: mode)
    }
    func testSaveThenUncertainSurvivesReopeningAndNeverCreatesTwice() async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let objects = folder.appendingPathComponent("fake.sqlite").path, records = folder.appendingPathComponent("ledger.sqlite").path
        let now = try ReminderEnvelope.date("2026-10-03T10:01:00Z")
        let ledger = try ExecutionLedger(path: records), store = try PersistentFakeReminderStore(path: objects)
        store.setActive(true); store.failurePoint = .afterSave
        let transport = FakeTransport()
        let executor = ReminderExecutor(ledger: ledger, transport: transport, store: store, scope: scope(.fake), clock: { now })
        await executor.setActive(true)
        let first = try await executor.execute(fixture())
        XCTAssertEqual(first.state, .unknown); XCTAssertEqual(first.adapterMode, .fake)
        XCTAssertEqual(try store.objectCount(), 1)
        let held = try await executor.reconcile(first.requestId)
        XCTAssertEqual(held.state, .unknown)
        let reopened = try PersistentFakeReminderStore(path: objects); reopened.setActive(true)
        let restored = ReminderExecutor(ledger: try ExecutionLedger(path: records), transport: transport, store: reopened, scope: scope(.fake), clock: { now })
        await restored.setActive(true)
        let result = try await restored.reconcile(first.requestId)
        XCTAssertEqual(result.state, .succeeded); XCTAssertTrue(result.objectId!.hasPrefix("worka-fake:"))
        _ = try await restored.execute(fixture())
        XCTAssertEqual(try reopened.objectCount(), 1)
        let starts = await transport.starts; XCTAssertEqual(starts, 1)
    }
    func testFakeCannotUseRealDeviceScopeAndBeforeSaveFailureHasNoObject() async throws {
        let store = try PersistentFakeReminderStore(path: ":memory:"), transport = FakeTransport()
        store.setActive(true); store.failurePoint = .beforeSave
        let now = try ReminderEnvelope.date("2026-10-03T10:01:00Z")
        let ledger = try ExecutionLedger(path: ":memory:")
        let executor = ReminderExecutor(ledger: ledger, transport: transport, store: store, scope: scope(.eventkit), clock: { now })
        await executor.setActive(true)
        do { _ = try await executor.execute(fixture()); XCTFail("Mode mismatch must fail") } catch ExecutorError.wrongAdapter {}
        let starts = await transport.starts; XCTAssertEqual(starts, 0)
        await executor.setScope(scope(.fake))
        let result = try await executor.execute(fixture())
        XCTAssertEqual(result.state, .failed); XCTAssertEqual(result.adapterMode, .fake)
        XCTAssertEqual(try store.objectCount(), 0)
    }
}
