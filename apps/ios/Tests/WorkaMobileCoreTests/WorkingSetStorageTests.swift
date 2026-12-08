import XCTest
@testable import WorkaMobileCore

@MainActor
final class WorkingSetStorageTests: XCTestCase {
    private func encoded(_ value: Any) throws -> Data { try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys, .withoutEscapingSlashes]) }
    private func string(_ value: Any) throws -> String { String(decoding: try encoded(value), as: UTF8.self) }
    private var owner: String { "[\"source\",\"instance\",\"account\",\"device\"]" }
    private var other: String { "[\"other\",\"instance\",\"account\",\"device\"]" }
    private func request(_ store: WorkingSetStorage, _ method: String, _ values: [String: Any] = [:], owner: String? = nil) async throws -> [String: Any] {
        var body = values; body["version"] = 1; body["method"] = "workingSet." + method
        let result = try await store.perform(encoded(body), owner: owner ?? self.owner)
        return try XCTUnwrap(JSONSerialization.jsonObject(with: result) as? [String: Any])
    }
    private func entry(_ kind: String = "overview", owner: String? = nil, json: String = "{\"title\":\"保存的内容\"}") throws -> [String: Any] {
        let owner = owner ?? self.owner
        return ["id": try string([owner, "desktop", kind, 1, NSNull(), NSNull(), NSNull()]),
                "owner": owner, "desktop": try string([owner, "desktop"]), "kind": kind,
                "bytes": json.utf8.count, "touchedAt": 10, "savedAt": 10, "format": 1, "json": json]
    }
    private func commit(_ store: WorkingSetStorage, _ entries: [[String: Any]], revision: String = "0", delete: [[String: Any]] = [], touch: [[String: Any]] = []) async throws -> Bool {
        let result = try await request(store, "commit", ["revision": revision, "put": entries, "delete": delete, "touch": touch])
        return try XCTUnwrap(result["committed"] as? Bool)
    }
    private func temporaryPath() throws -> URL {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        return directory.appendingPathComponent("working-set.sqlite")
    }

    func testAtomicCommitSurvivesReopenAndSeparatesProtectedRecords() async throws {
        let path = try temporaryPath(), store = try WorkingSetStorage(path: path.path)
        let content = try entry(), draft = try entry("draft")
        let saved = try await commit(store, [content, draft]); XCTAssertTrue(saved)
        let reopened = try WorkingSetStorage(path: path.path)
        let snapshot = try await request(reopened, "snapshot")
        XCTAssertNotEqual(snapshot["revision"] as? String, "0")
        let metadata = try XCTUnwrap(snapshot["metadata"] as? [[String: Any]])
        XCTAssertEqual(metadata.count, 1); XCTAssertEqual(metadata[0]["kind"] as? String, "overview")
        let restored = try await request(reopened, "read", ["id": draft["id"]!, "protected": true])
        XCTAssertEqual((restored["entry"] as? [String: Any])?["json"] as? String, draft["json"] as? String)
    }

    func testCrossConnectionCASRejectsStaleWriterWithoutChangingRecords() async throws {
        let path = try temporaryPath(), first = try WorkingSetStorage(path: path.path), second = try WorkingSetStorage(path: path.path)
        let original = try entry(), replacement = try entry(json: "{\"title\":\"stale\"}")
        let accepted = try await commit(first, [original]); XCTAssertTrue(accepted)
        let stale = try await commit(second, [replacement]); XCTAssertFalse(stale)
        let read = try await request(second, "read", ["id": original["id"]!, "protected": false])
        XCTAssertEqual((read["entry"] as? [String: Any])?["json"] as? String, original["json"] as? String)
        let snapshot = try await request(second, "snapshot")
        let retry = try await commit(second, [replacement], revision: XCTUnwrap(snapshot["revision"] as? String)); XCTAssertTrue(retry)
    }

    func testOwnerScopeRejectsForeignReadDeletePutAndTouch() async throws {
        let store = try WorkingSetStorage(path: temporaryPath().path)
        let foreign = try entry(owner: other)
        for method in ["read", "delete", "put", "touch"] {
            do {
                switch method {
                case "read": _ = try await request(store, "read", ["id": foreign["id"]!, "protected": false])
                case "delete": _ = try await commit(store, [], delete: [["id": foreign["id"]!, "protected": false]])
                case "put": _ = try await commit(store, [foreign])
                default: _ = try await commit(store, [], touch: [["id": foreign["id"]!, "touchedAt": 11]])
                }
                XCTFail("Allowed foreign \(method)")
            } catch { XCTAssertTrue(error is WorkingSetStorageError) }
        }
        let own = try entry()
        let saved = try await commit(store, [own]); XCTAssertTrue(saved)
        let foreignSnapshot = try await request(store, "snapshot", owner: other)
        XCTAssertEqual((foreignSnapshot["metadata"] as? [Any])?.count, 0)
    }

    func testInvalidBatchNeverCommitsAndBooleanVersionIsRejected() async throws {
        let store = try WorkingSetStorage(path: temporaryPath().path), good = try entry()
        var bad = try entry("messages"); bad["desktop"] = "[\"foreign\",\"desktop\"]"
        do { _ = try await commit(store, [good, bad]); XCTFail("Invalid batch accepted") } catch {}
        let after = try await request(store, "snapshot")
        XCTAssertEqual(after["revision"] as? String, "0"); XCTAssertEqual((after["metadata"] as? [Any])?.count, 0)
        do {
            _ = try await store.perform(encoded(["version": true, "method": "workingSet.snapshot"]), owner: owner)
            XCTFail("Boolean protocol version accepted")
        } catch {}
    }

    func testTouchCommitsBothMetadataAndRecordAndRevocationPreservesDraft() async throws {
        let store = try WorkingSetStorage(path: temporaryPath().path), content = try entry(), draft = try entry("draft"), pending = try entry("pending-operation")
        _ = try await commit(store, [content, draft, pending])
        let before = try await request(store, "snapshot")
        _ = try await commit(store, [], revision: XCTUnwrap(before["revision"] as? String), touch: [["id": content["id"]!, "touchedAt": 99]])
        let read = try await request(store, "read", ["id": content["id"]!, "protected": false])
        XCTAssertEqual((read["entry"] as? [String: Any])?["touchedAt"] as? Int, 99)
        let after = try await request(store, "snapshot")
        XCTAssertEqual((after["metadata"] as? [[String: Any]])?.first?["touchedAt"] as? Int, 99)
        try await store.clearContent(owner: owner)
        let cleared = try await request(store, "read", ["id": content["id"]!, "protected": false]); XCTAssertTrue(cleared["entry"] is NSNull)
        for retained in [draft, pending] {
            let result = try await request(store, "read", ["id": retained["id"]!, "protected": true])
            XCTAssertNotNil(result["entry"] as? [String: Any])
        }
    }
}
