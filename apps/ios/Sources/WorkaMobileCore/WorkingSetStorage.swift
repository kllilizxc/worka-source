import Foundation
import CoreFoundation

public enum WorkingSetStorageError: Error { case invalidRequest, invalidRecord }

/// The shared TypeScript store owns budgets, eviction and draft policy. This
/// adapter only scopes records to the trusted owner and commits their bytes.
/// SQLite CAS also protects concurrent provisional/current WebKit documents.
public actor WorkingSetStorage {
    private let database: Database
    public init(path: String) throws {
        database = try Database(path: path)
        try database.execute("PRAGMA journal_mode=WAL")
        try database.execute("PRAGMA synchronous=FULL")
        try database.execute("PRAGMA secure_delete=ON")
        try database.execute("CREATE TABLE IF NOT EXISTS working_set_entries (owner TEXT NOT NULL, id TEXT NOT NULL, protected INTEGER NOT NULL, entry TEXT NOT NULL, metadata TEXT NOT NULL, PRIMARY KEY(owner,id))")
        try database.execute("CREATE TABLE IF NOT EXISTS working_set_revisions (owner TEXT PRIMARY KEY, revision TEXT NOT NULL)")
    }

    public func perform(_ data: Data, owner: String) throws -> Data {
        try Self.validateOwner(owner)
        guard data.count <= 64 * 1024 * 1024,
              let body = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let version = body["version"] as? NSNumber, CFGetTypeID(version) != CFBooleanGetTypeID(), version == 1,
              let method = body["method"] as? String else { throw WorkingSetStorageError.invalidRequest }
        switch method {
        case "workingSet.read":
            guard Set(body.keys) == ["version", "method", "id", "protected"],
                  let id = body["id"] as? String, let protected = Self.boolean(body["protected"]) else { throw WorkingSetStorageError.invalidRequest }
            try Self.validateKey(id, owner: owner, protected: protected)
            let entry = try read(id, owner: owner, protected: protected)
            return try Self.encode(["entry": entry.map { $0.jsonObject as Any } ?? NSNull()])
        case "workingSet.snapshot":
            guard Set(body.keys) == ["version", "method"] else { throw WorkingSetStorageError.invalidRequest }
            return try database.transaction {
                let metadata = try database.rows("SELECT metadata FROM working_set_entries WHERE owner=? AND protected=0 ORDER BY id", values: [owner]).map {
                    try JSONSerialization.jsonObject(with: Data($0.utf8))
                }
                return try Self.encode(["revision": revision(owner), "metadata": metadata])
            }
        case "workingSet.commit":
            guard Set(body.keys) == ["version", "method", "revision", "put", "delete", "touch"],
                  let expected = body["revision"] as? String, !expected.isEmpty, expected.utf8.count <= 128,
                  let puts = body["put"] as? [[String: Any]], let deletes = body["delete"] as? [[String: Any]],
                  let touches = body["touch"] as? [[String: Any]], puts.count + deletes.count + touches.count <= 8192 else { throw WorkingSetStorageError.invalidRequest }
            // Validate the whole mutation before opening a transaction. An
            // invalid final row must never partially commit preceding rows.
            let entries = try puts.map { try Entry($0, owner: owner) }
            let removals = try deletes.map { row -> (String, Bool) in
                guard Set(row.keys) == ["id", "protected"], let id = row["id"] as? String,
                      let protected = Self.boolean(row["protected"]) else { throw WorkingSetStorageError.invalidRequest }
                try Self.validateKey(id, owner: owner, protected: protected)
                return (id, protected)
            }
            let accesses = try touches.map { row -> (String, Double) in
                guard Set(row.keys) == ["id", "touchedAt"], let id = row["id"] as? String,
                      let touchedAt = Self.number(row["touchedAt"]) else { throw WorkingSetStorageError.invalidRequest }
                try Self.validateKey(id, owner: owner, protected: false)
                return (id, touchedAt)
            }
            let committed = try database.transaction {
                guard try revision(owner) == expected else { return false }
                for (id, protected) in removals {
                    try database.execute("DELETE FROM working_set_entries WHERE owner=? AND id=? AND protected=?", values: [owner, id, protected ? "1" : "0"])
                }
                for entry in entries { try write(entry) }
                for (id, touchedAt) in accesses {
                    if var entry = try read(id, owner: owner, protected: false) {
                        entry.touchedAt = touchedAt; try write(entry)
                    }
                }
                try advance(owner)
                return true
            }
            return try Self.encode(["committed": committed])
        default: throw WorkingSetStorageError.invalidRequest
        }
    }

    /// Revocation discards readable content while retaining the user's own
    /// unsent drafts and uncertain-operation records in their original scope.
    public func clearContent(owner: String) throws {
        try Self.validateOwner(owner)
        try database.transaction {
            try database.execute("DELETE FROM working_set_entries WHERE owner=? AND protected=0", values: [owner])
            try advance(owner)
        }
    }

    private func revision(_ owner: String) throws -> String {
        try database.rows("SELECT revision FROM working_set_revisions WHERE owner=?", values: [owner]).first ?? "0"
    }
    private func advance(_ owner: String) throws {
        try database.execute("INSERT INTO working_set_revisions(owner,revision) VALUES (?,?) ON CONFLICT(owner) DO UPDATE SET revision=excluded.revision", values: [owner, UUID().uuidString.lowercased()])
    }
    private func read(_ id: String, owner: String, protected: Bool) throws -> Entry? {
        try database.rows("SELECT entry FROM working_set_entries WHERE owner=? AND id=? AND protected=?", values: [owner, id, protected ? "1" : "0"]).first.map {
            guard let value = try JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] else { throw WorkingSetStorageError.invalidRecord }
            return try Entry(value, owner: owner)
        }
    }
    private func write(_ entry: Entry) throws {
        try database.execute("INSERT INTO working_set_entries(owner,id,protected,entry,metadata) VALUES (?,?,?,?,?) ON CONFLICT(owner,id) DO UPDATE SET protected=excluded.protected,entry=excluded.entry,metadata=excluded.metadata", values: [entry.owner, entry.id, entry.protected ? "1" : "0", String(decoding: Self.encode(entry.jsonObject), as: UTF8.self), String(decoding: Self.encode(entry.metadata), as: UTF8.self)])
    }
    private static let kinds: Set<String> = ["directory", "overview", "resource", "projection", "messages", "navigation", "draft", "pending-operation"]
    private static func isProtected(_ kind: String) -> Bool { kind == "draft" || kind == "pending-operation" }
    private static func validateOwner(_ owner: String) throws {
        guard owner.utf8.count <= 8192, let parts = try JSONSerialization.jsonObject(with: Data(owner.utf8)) as? [String], parts.count == 4,
              parts.allSatisfy({ !$0.isEmpty && $0.utf16.count <= 256 && !$0.unicodeScalars.contains(where: { $0.value < 32 }) }) else { throw WorkingSetStorageError.invalidRequest }
    }
    @discardableResult
    private static func validateKey(_ id: String, owner: String, protected: Bool) throws -> [Any] {
        guard id.utf8.count <= 1024 * 1024, let parts = try JSONSerialization.jsonObject(with: Data(id.utf8)) as? [Any], parts.count == 7,
              parts[0] as? String == owner, let desktop = parts[1] as? String, !desktop.isEmpty,
              let kind = parts[2] as? String, kinds.contains(kind), isProtected(kind) == protected,
              let schema = number(parts[3]), schema > 0, schema.rounded() == schema,
              parts[4] is String || parts[4] is NSNull, parts[5] is String || parts[5] is NSNull else { throw WorkingSetStorageError.invalidRequest }
        return parts
    }
    private static func encode(_ value: Any) throws -> Data { try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys, .withoutEscapingSlashes]) }
    private static func number(_ value: Any?) -> Double? {
        guard let value = value as? NSNumber, CFGetTypeID(value) != CFBooleanGetTypeID(), value.doubleValue.isFinite else { return nil }
        return value.doubleValue
    }
    private static func boolean(_ value: Any?) -> Bool? {
        guard let value = value as? NSNumber, CFGetTypeID(value) == CFBooleanGetTypeID() else { return nil }
        return value.boolValue
    }
    private struct Entry {
        let id: String, owner: String, desktop: String, kind: String, object: String?, json: String
        let bytes: Int, savedAt: Double
        var touchedAt: Double
        var protected: Bool { WorkingSetStorage.isProtected(kind) }
        init(_ value: [String: Any], owner: String) throws {
            guard Set(value.keys).isSubset(of: ["id", "owner", "desktop", "kind", "object", "bytes", "touchedAt", "format", "json", "savedAt"]),
                  value["owner"] as? String == owner, let id = value["id"] as? String,
                  let desktop = value["desktop"] as? String, let kind = value["kind"] as? String,
                  value["object"] == nil || value["object"] is String,
                  let bytes = number(value["bytes"]), bytes >= 0, bytes <= 9_007_199_254_740_991, bytes.rounded() == bytes,
                  let touchedAt = number(value["touchedAt"]), let savedAt = number(value["savedAt"]),
                  number(value["format"]) == 1, let json = value["json"] as? String,
                  json.utf8.count <= 64 * 1024 * 1024, bytes == Double(json.utf8.count) else { throw WorkingSetStorageError.invalidRecord }
            let key = try validateKey(id, owner: owner, protected: isProtected(kind))
            guard key[2] as? String == kind,
                  let desktopParts = try JSONSerialization.jsonObject(with: Data(desktop.utf8)) as? [String],
                  desktopParts.count == 2, desktopParts[0] == owner, desktopParts[1] == key[1] as? String else { throw WorkingSetStorageError.invalidRecord }
            if let object = value["object"] as? String {
                guard let parts = try JSONSerialization.jsonObject(with: Data(object.utf8)) as? [String],
                      parts.count == 2, parts[0] == desktop, parts[1] == key[4] as? String else { throw WorkingSetStorageError.invalidRecord }
            }
            _ = try JSONSerialization.jsonObject(with: Data(json.utf8), options: [.fragmentsAllowed])
            self.id = id; self.owner = owner; self.desktop = desktop; self.kind = kind; self.object = value["object"] as? String
            self.bytes = Int(bytes); self.touchedAt = touchedAt; self.savedAt = savedAt; self.json = json
        }
        var metadata: [String: Any] {
            var value: [String: Any] = ["id": id, "owner": owner, "desktop": desktop, "kind": kind, "bytes": bytes, "touchedAt": touchedAt]
            if let object { value["object"] = object }; return value
        }
        var jsonObject: [String: Any] {
            var value = metadata; value["format"] = 1; value["json"] = json; value["savedAt"] = savedAt; return value
        }
    }
}
