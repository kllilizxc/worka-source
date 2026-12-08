import Foundation
import XCTest
@testable import WorkaMobileCore

@MainActor
final class NativeHTTPTests: XCTestCase {
    func testIsolatedDSHRoundTrip() async throws {
        guard let path = ProcessInfo.processInfo.environment["WORKA_MOBILE_TEST_CONFIG"] else {
            throw XCTSkip("Requires an explicitly supplied disposable-host fixture; never uses a personal host")
        }
        struct Config: Decodable { let url: String; let token: String; let requestId: String; let localDataPath: String? }
        let config = try JSONDecoder().decode(Config.self, from: Data(contentsOf: URL(fileURLWithPath: path)))
        let client = MobileClient(policy: try ConnectionPolicy(address: config.url, allowsLoopbackHTTP: true), credential: { config.token })
        let info = try await client.info()
        let actions = try await client.actions()
        let action = try XCTUnwrap(actions.first { $0.envelope.requestId == config.requestId })
        let replay = ProcessInfo.processInfo.environment["WORKA_MOBILE_TEST_REPLAY"] == "1"
        XCTAssertEqual(action.status, replay ? .succeeded : .pending)
        let directory = config.localDataPath.map { URL(fileURLWithPath: $0) } ?? FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { if config.localDataPath == nil { try? FileManager.default.removeItem(at: directory) } }
        let ledger = try ExecutionLedger(path: directory.appendingPathComponent("ledger.sqlite").path)
        XCTAssertEqual(info.adapterMode, .fake)
        XCTAssertEqual(action.adapterMode, .fake)
        let store = try PersistentFakeReminderStore(path: directory.appendingPathComponent("fake.sqlite").path)
        if replay { XCTAssertEqual(try store.objectCount(), 1) }
        store.setActive(true)
        let executor = ReminderExecutor(ledger: ledger, transport: client, store: store, scope: info.scope)
        await executor.setActive(true)
        let bytes = try JSONEncoder().encode(action.envelope)
        let saved = try await executor.execute(bytes)
        XCTAssertEqual(saved.state, .succeeded)
        if replay { XCTAssertEqual(saved.attemptId, action.attemptId) }
        try await executor.flushReceipts()
        _ = try await executor.execute(bytes)
        let remote = try await client.actions().first { $0.envelope.requestId == config.requestId }
        XCTAssertEqual(remote?.status, .succeeded)
        XCTAssertEqual(remote?.adapterMode, .fake)
        XCTAssertEqual(saved.adapterMode, .fake)
        let count = try store.objectCount()
        XCTAssertEqual(count, 1)
        let pending = try await ledger.pendingReceipts()
        XCTAssertTrue(pending.isEmpty)
    }
}
