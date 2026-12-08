import Foundation
import XCTest
import WorkaMobileCore

// The opt-in host fixture compiles the actual App/DeviceSession.swift into this
// test target and runs each phase in a separate process, with an isolated folder.
@MainActor
final class NativeSessionTests: XCTestCase {
    struct Config: Decodable { let url: String; let invitation: String; let admin: String; let directory: String }
    struct Progress: Codable { let instanceId: String; let deviceId: String; let bindingId: String; let requestId: String; let ownerId: String }
    func testArchivedLedgerRetirementIsScopedToOwnedUUIDFolders() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let bytes = Data("synthetic archived details".utf8)
        var ledgers: [ExecutionLedger] = []
        for prefix in [UUID().uuidString.lowercased(), "not-an-instance"] {
            let folder = root.appendingPathComponent(prefix + "/" + UUID().uuidString.lowercased())
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let ledger = try ExecutionLedger(path: folder.appendingPathComponent("execution.sqlite").path)
            try await ledger.prepare(requestId: "r", envelope: bytes)
            _ = try await ledger.claim(requestId: "r", payloadHash: "hash", attemptId: "attempt")
            let result = try await ledger.complete(requestId: "r", attemptId: "attempt", event: .saveSucceeded, objectId: "synthetic-object")
            try await ledger.acknowledge(requestId: "r", receiptId: XCTUnwrap(result.receiptId))
            ledgers.append(ledger)
        }
        let devices = DeviceSession(dataDirectory: root)
        try await devices.purgeArchivedLedgers(now: Date().addingTimeInterval(31 * 86400))
        let owned = try await ledgers[0].preparedEnvelope("r"), unrelated = try await ledgers[1].preparedEnvelope("r")
        XCTAssertNil(owned); XCTAssertEqual(unrelated, bytes)
        let replay = try await ledgers[0].claim(requestId: "r", payloadHash: "hash", attemptId: "attempt")
        XCTAssertFalse(replay)
    }
    func testNativeAppSession() async throws {
        guard let path = ProcessInfo.processInfo.environment["WORKA_NATIVE_SESSION_CONFIG"] else { throw XCTSkip("Requires the disposable native host") }
        let config = try JSONDecoder().decode(Config.self, from: Data(contentsOf: URL(fileURLWithPath: path)))
        let folder = URL(fileURLWithPath: config.directory), progressFile = folder.appendingPathComponent("progress.json")
        let policy = try ConnectionPolicy(address: config.url, allowsLoopbackHTTP: true)
        func admin(_ command: String, _ values: [String: String] = [:]) async throws -> [String: Any] {
            var request = URLRequest(url: policy.baseURL.appendingPathComponent("__fixture"))
            request.httpMethod = "POST"; request.setValue("Bearer " + config.admin, forHTTPHeaderField: "Authorization")
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: values.merging(["command": command]) { _, new in new })
            let (data, response) = try await URLSession.shared.data(for: request)
            guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw MobileClientError.invalidResponse }
            return try JSONSerialization.jsonObject(with: data) as! [String: Any]
        }
        let phase = ProcessInfo.processInfo.environment["WORKA_NATIVE_SESSION_PHASE"] ?? "begin"
        if phase == "cleanup" {
            guard FileManager.default.fileExists(atPath: progressFile.path) else { return }
            let saved = try JSONDecoder().decode(Progress.self, from: Data(contentsOf: progressFile))
            try? DeviceCredential(origin: policy.baseURL, instanceId: saved.instanceId).remove()
            try? DeviceCredential(origin: policy.baseURL, instanceId: saved.instanceId + ":" + saved.requestId, namespace: .cleanup).remove()
            try? DeviceCredential(origin: policy.baseURL, instanceId: saved.ownerId, namespace: .owner).remove()
            return
        }
        let eventStore = try EventKitReminderStore(mappingURL: folder.appendingPathComponent("reminder-lists.json"))
        let devices = DeviceSession(dataDirectory: folder)
        if phase == "begin" {
            let invite = try PairingInvitation(link: config.invitation, allowsLoopbackHTTP: true)
            let unpaired = OwnerClient(policy: policy, credential: { throw MobileClientError.invalidResponse })
            let claimed = try await unpaired.claim(invitation: invite, label: "Native session fixture")
            let ownerKey = DeviceCredential(origin: policy.baseURL, instanceId: claimed.device.id, namespace: .owner)
            try ownerKey.save(claimed.token)
            let owner = OwnerClient(policy: policy, credential: { try ownerKey.load() })
            let pendingApproval = try await owner.approval()
            XCTAssertFalse(pendingApproval.approved)
            _ = try await admin("approve-owner", ["id": claimed.device.id])
            let approval = try await owner.approval(), targets = try await owner.targets()
            XCTAssertTrue(approval.approved)
            XCTAssertEqual(targets.first?.noteId, "fixture-note")
            let bootstrap = try await owner.bootstrapRequest()
            XCTAssertEqual(bootstrap.httpMethod, "POST"); XCTAssertNil(bootstrap.value(forHTTPHeaderField: "Authorization"))
            let token = try OwnerClient.makeMobileCredential()
            let requested = try await owner.requestBinding(requestId: UUID().uuidString.lowercased(), noteId: "fixture-note", label: "Native session fixture", mobileCredential: token, mode: .fake)
            XCTAssertEqual(requested.status, "pending")
            _ = try await admin("approve-binding", ["id": requested.bindingId])
            let binding = try await owner.bindingStatus(requested.bindingId)
            let deviceId = try XCTUnwrap(binding.mobileDeviceId)
            await devices.connect(address: config.url, token: token, store: eventStore, expected: (binding.mobileInstanceId, deviceId), transport: .owner, bindingRevision: binding.bindingRevision, bindingId: binding.bindingId)
            XCTAssertEqual(devices.adapterMode, .fake)
            await devices.chooseList("fake-list")
            devices.fakeFailure = "after"
            let action = try await admin("enqueue", ["deviceId": deviceId, "key": "first"])
            let id = try XCTUnwrap(action["requestId"] as? String)
            let progress = Progress(instanceId: binding.mobileInstanceId, deviceId: deviceId, bindingId: binding.bindingId, requestId: id, ownerId: claimed.device.id)
            try JSONEncoder().encode(progress).write(to: progressFile, options: [.atomic, .completeFileProtection])
            devices.setForeground(true)
            try await eventually { devices.local[id]?.state == .unknown && devices.local[id]?.acknowledged == true }
            devices.setForeground(false)
            _ = try await admin("revoke-owner", ["id": claimed.device.id])
            _ = try await admin("enqueue", ["deviceId": deviceId, "key": "must-not-execute"])
            XCTAssertEqual(try objectCount(folder, progress), 1)
        } else {
            let saved = try JSONDecoder().decode(Progress.self, from: Data(contentsOf: progressFile))
            // No owner/mobile request can now authenticate. The App must restore
            // locally, reconcile the original Fake object and use its Keychain
            // cleanup grant, without a fresh execution or a new owner approval.
            await devices.restore(store: eventStore)
            XCTAssertEqual(devices.adapterMode, .fake)
            devices.setForeground(true)
            try await eventually { devices.local[saved.requestId]?.state == .succeeded && devices.local[saved.requestId]?.acknowledged == true }
            devices.refresh()
            try await Task.sleep(for: .milliseconds(250))
            XCTAssertEqual(try objectCount(folder, saved), 1)
            let status = try await admin("status", ["requestId": saved.requestId, "deviceId": saved.deviceId])
            XCTAssertEqual(status["status"] as? String, "succeeded")
            XCTAssertEqual(devices.local.count, 1)
            devices.setForeground(false)
        }
    }
    private func objectCount(_ folder: URL, _ saved: Progress) throws -> Int {
        try PersistentFakeReminderStore(path: folder.appendingPathComponent(saved.instanceId + "/" + saved.deviceId + "/fake-objects.sqlite").path).objectCount()
    }
    private func eventually(_ check: () -> Bool) async throws {
        let limit = Date().addingTimeInterval(20)
        while Date() < limit {
            if check() { return }
            try await Task.sleep(for: .milliseconds(50))
        }
        XCTFail("Native App session did not reach the expected durable state")
        throw MobileClientError.invalidResponse
    }
}
