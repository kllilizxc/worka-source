import Foundation
import XCTest
@testable import WorkaMobileCore

@MainActor
final class LedgerTests: XCTestCase {
    private func temporaryPath() throws -> URL {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        addTeardownBlock { try FileManager.default.removeItem(at: folder) }
        return folder.appendingPathComponent("ledger.sqlite")
    }

    func testRestartNeverReclaimsUncertainSideEffect() async throws {
        let path = try temporaryPath().path
        let first = try ExecutionLedger(path: path)
        let claimed = try await first.claim(requestId: "r", payloadHash: "h", attemptId: "a")
        XCTAssertTrue(claimed)
        // Simulate death after execution claim, before any durable result.
        let reopened = try ExecutionLedger(path: path)
        let replay = try await reopened.claim(requestId: "r", payloadHash: "h", attemptId: "a")
        XCTAssertFalse(replay)
        let record = try await reopened.record("r")
        XCTAssertEqual(record?.state, .executing)
        do {
            _ = try await reopened.claim(requestId: "r", payloadHash: "different", attemptId: "a")
            XCTFail("Changed payload must conflict")
        } catch LedgerError.conflict {}
        do {
            _ = try await reopened.claim(requestId: "r", payloadHash: "h", attemptId: "new-attempt")
            XCTFail("New attempt cannot replay")
        } catch LedgerError.conflict {}
    }

    func testReceiptRetryAndLateSuccess() async throws {
        let ledger = try ExecutionLedger(path: temporaryPath().path)
        _ = try await ledger.claim(requestId: "r", payloadHash: "h", attemptId: "a")
        let unknown = try await ledger.complete(requestId: "r", attemptId: "a", event: .uncertain)
        let retry = try await ledger.complete(requestId: "r", attemptId: "a", event: .uncertain)
        XCTAssertEqual(unknown.receiptId, retry.receiptId)
        let success = try await ledger.complete(requestId: "r", attemptId: "a", event: .saveSucceeded, objectId: "system-object")
        XCTAssertNotEqual(unknown.receiptId, success.receiptId)
        do {
            try await ledger.acknowledge(requestId: "r", receiptId: XCTUnwrap(unknown.receiptId))
            XCTFail("Stale acknowledgement must not hide success")
        } catch LedgerError.conflict {}
        let receipts = try await ledger.pendingReceipts()
        XCTAssertEqual(receipts, [success])
        let duplicate = try await ledger.complete(requestId: "r", attemptId: "a", event: .saveSucceeded, objectId: "system-object")
        XCTAssertEqual(duplicate.receiptId, success.receiptId)
        try await ledger.acknowledge(requestId: "r", receiptId: XCTUnwrap(success.receiptId))
        let pending = try await ledger.pendingReceipts()
        XCTAssertTrue(pending.isEmpty)
        do {
            _ = try await ledger.complete(requestId: "r", attemptId: "a", event: .saveSucceeded, objectId: "different-object")
            XCTFail("Conflicting evidence must not overwrite success")
        } catch LedgerError.conflict {}
    }

    func testTwoConnectionsOnlyOneClaimAndReceiptSurvivesRestart() async throws {
        let path = try temporaryPath().path
        let one = try ExecutionLedger(path: path)
        let two = try ExecutionLedger(path: path)
        async let claimOne = one.claim(requestId: "r", payloadHash: "h", attemptId: "a")
        async let claimTwo = two.claim(requestId: "r", payloadHash: "h", attemptId: "a")
        let outcomes = try await [claimOne, claimTwo]
        XCTAssertEqual(outcomes.filter { $0 }.count, 1)
        let saved = try await one.complete(requestId: "r", attemptId: "a", event: .saveSucceeded, objectId: "object")
        let reopened = try ExecutionLedger(path: path)
        let pending = try await reopened.pendingReceipts()
        XCTAssertEqual(pending, [saved])
        let replay = try await reopened.claim(requestId: "r", payloadHash: "h", attemptId: "a")
        XCTAssertFalse(replay)
    }

    func testInvalidEvidenceRollsBack() async throws {
        let ledger = try ExecutionLedger(path: temporaryPath().path)
        _ = try await ledger.claim(requestId: "r", payloadHash: "h", attemptId: "a")
        do {
            _ = try await ledger.complete(requestId: "r", attemptId: "a", event: .saveSucceeded)
            XCTFail("Success needs object evidence")
        } catch LedgerError.invalidEvidence {}
        let record = try await ledger.record("r")
        XCTAssertEqual(record?.state, .executing)
        XCTAssertNil(record?.receiptId)
    }

    func testRetiredDetailsKeepClaimsAndRejectChangedPreparedRequestsAfterRestart() async throws {
        let path = try temporaryPath().path
        let ledger = try ExecutionLedger(path: path), bytes = Data("private synthetic envelope".utf8)
        try await ledger.prepare(requestId: "r", envelope: bytes)
        _ = try await ledger.claim(requestId: "r", payloadHash: "h", attemptId: "a")
        let success = try await ledger.complete(requestId: "r", attemptId: "a", event: .saveSucceeded, objectId: "system-object")
        let finished = try XCTUnwrap(success.finishedAt)
        let future = Date(timeIntervalSince1970: finished + 30 * 86400)
        let unsent = try await ledger.purgeTerminalDetails(now: future)
        XCTAssertTrue(unsent.isEmpty)
        try await ledger.acknowledge(requestId: "r", receiptId: XCTUnwrap(success.receiptId))
        let early = try await ledger.purgeTerminalDetails(now: future.addingTimeInterval(-0.001))
        XCTAssertTrue(early.isEmpty)
        let retired = try await ledger.purgeTerminalDetails(now: future)
        XCTAssertEqual(retired, ["r"])
        let reopened = try ExecutionLedger(path: path)
        let envelope = try await reopened.preparedEnvelope("r"), record = try await reopened.record("r")
        XCTAssertNil(envelope); XCTAssertNil(record?.objectId)
        XCTAssertEqual(record?.state, .succeeded); XCTAssertEqual(record?.detailsRetired, true)
        try await reopened.prepare(requestId: "r", envelope: bytes)
        let stillRetired = try await reopened.preparedEnvelope("r")
        XCTAssertNil(stillRetired)
        let claimed = try await reopened.claim(requestId: "r", payloadHash: "h", attemptId: "a")
        XCTAssertFalse(claimed)
        do {
            try await reopened.prepare(requestId: "r", envelope: Data("changed".utf8))
            XCTFail("Retired envelope must remain immutable")
        } catch LedgerError.conflict {}
    }

    func testUnknownAndExecutingEvidenceNeverRetires() async throws {
        let ledger = try ExecutionLedger(path: temporaryPath().path)
        let bytes = Data("synthetic recovery evidence".utf8)
        for id in ["executing", "unknown"] {
            try await ledger.prepare(requestId: id, envelope: bytes)
            _ = try await ledger.claim(requestId: id, payloadHash: "h", attemptId: "a")
        }
        let unknown = try await ledger.complete(requestId: "unknown", attemptId: "a", event: .uncertain)
        try await ledger.acknowledge(requestId: "unknown", receiptId: XCTUnwrap(unknown.receiptId))
        let retired = try await ledger.purgeTerminalDetails(now: Date().addingTimeInterval(365 * 86400))
        XCTAssertTrue(retired.isEmpty)
        let envelope = try await ledger.preparedEnvelope("unknown")
        XCTAssertEqual(envelope, bytes)
    }

    func testExpiredUnclaimedPreparationKeepsItsHashWithoutGrantingAClaim() async throws {
        let path = try temporaryPath().path, ledger = try ExecutionLedger(path: path)
        let value: [String: Any] = ["protocolVersion": 1, "requestId": "old", "createdAt": "2026-10-03T10:00:00Z", "expiresAt": "2026-10-03T10:30:00.123Z", "authorizationRef": "auth", "payloadHash": "hash", "instanceId": "instance", "deviceId": "device", "noteId": "note", "capability": "reminder.create.v1", "scopeRevision": 1, "params": ["title": "private synthetic title", "dueAt": "2026-10-03T12:00:00Z", "timeZone": "UTC", "listRef": "list"]]
        let bytes = try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
        try await ledger.prepare(requestId: "old", envelope: bytes)
        let deadline = try ReminderEnvelope.date("2026-10-03T10:30:00Z").addingTimeInterval(30 * 86400 + 0.123)
        let reopened = try ExecutionLedger(path: path)
        let early = try await reopened.purgeTerminalDetails(now: deadline.addingTimeInterval(-0.001))
        XCTAssertTrue(early.isEmpty)
        let retired = try await reopened.purgeTerminalDetails(now: deadline)
        XCTAssertEqual(retired, ["old"])
        try await reopened.prepare(requestId: "old", envelope: bytes)
        let envelope = try await reopened.preparedEnvelope("old")
        XCTAssertNil(envelope)
        do {
            _ = try await reopened.claim(requestId: "old", payloadHash: "hash", attemptId: "new")
            XCTFail("Expired preparation cannot gain a new claim")
        } catch LedgerError.conflict {}
    }
}
