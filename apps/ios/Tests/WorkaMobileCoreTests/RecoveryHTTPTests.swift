import Foundation
import XCTest
@testable import WorkaMobileCore

@MainActor
final class RecoveryHTTPTests: XCTestCase {
    func testLostStartResponseAcrossLedgerReopen() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let url = env["WORKA_MOBILE_RECOVERY_URL"], let token = env["WORKA_MOBILE_RECOVERY_TOKEN"], let id = env["WORKA_MOBILE_RECOVERY_ID"] else { throw XCTSkip("Requires disposable lost-response server") }
        let client = MobileClient(policy: try ConnectionPolicy(address: url, allowsLoopbackHTTP: true), credential: { token })
        let info = try await client.info(), action = try await client.action(requestId: id)
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let ledgerPath = directory.appendingPathComponent("ledger.sqlite").path
        let storePath = directory.appendingPathComponent("objects.sqlite").path
        let ledger = try ExecutionLedger(path: ledgerPath)
        let store = try PersistentFakeReminderStore(path: storePath); store.setActive(true)
        let executor = ReminderExecutor(ledger: ledger, transport: client, store: store, scope: info.scope)
        await executor.setActive(true)
        do { _ = try await executor.execute(JSONEncoder().encode(action.envelope)); XCTFail("Start response should be lost") } catch is URLError {}
        let before = try await ledger.record(id)
        XCTAssertNil(before); XCTAssertEqual(try store.objectCount(), 0)
        let remote = try await client.action(requestId: id)
        XCTAssertEqual(remote.status, .executing)
        await executor.setActive(false); store.setActive(false)
        let reopened = try ExecutionLedger(path: ledgerPath)
        let newStore = try PersistentFakeReminderStore(path: storePath); newStore.setActive(true)
        let resumed = ReminderExecutor(ledger: reopened, transport: client, store: newStore, scope: info.scope)
        await resumed.setActive(true)
        let result = try await resumed.recover(remote)
        XCTAssertEqual(result?.attemptId, remote.attemptId)
        XCTAssertEqual(result?.state, .succeeded)
        _ = try await resumed.recover(remote)
        if env["WORKA_MOBILE_RECOVERY_RETENTION"] == "1" {
            do { try await resumed.flushReceipts(); XCTFail("Receipt acknowledgement should be lost") } catch is URLError {}
            let unsent = try await reopened.pendingReceipts()
            XCTAssertEqual(unsent.count, 1)
            var request = URLRequest(url: URL(string: url)!.appendingPathComponent("__fixture-retire"))
            request.httpMethod = "POST"; request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
            let (_, response) = try await URLSession.shared.data(for: request)
            XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        }
        try await resumed.flushReceipts()
        XCTAssertEqual(try newStore.objectCount(), 1)
        if env["WORKA_MOBILE_RECOVERY_RETENTION"] == "1" {
            do { _ = try await client.action(requestId: id); XCTFail("Details should be retired") } catch MobileClientError.http(410) {}
            let success = try XCTUnwrap(result)
            let conflicting = ExecutionRecord(requestId: id, payloadHash: success.payloadHash, attemptId: success.attemptId, adapterMode: .fake, state: .failed, receiptId: "different", acknowledged: false)
            do { try await client.sendReceipt(conflicting); XCTFail("Minimal state must match the same terminal evidence") } catch MobileClientError.http(410) {}
        } else {
            let final = try await client.action(requestId: id)
            XCTAssertEqual(final.status, .succeeded)
        }
        let receipts = try await reopened.pendingReceipts()
        XCTAssertTrue(receipts.isEmpty)
    }
}
