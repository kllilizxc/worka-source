import Foundation

public enum EnvelopeError: Error { case invalidStructure, invalidValue, wrongBinding, expired, invalidHash }

public struct DeviceScope: Sendable {
    public let instanceId: String
    public let deviceId: String
    public let noteId: String
    public let revision: Int
    public let listRef: String
    public let adapterMode: AdapterMode

    public init(instanceId: String, deviceId: String, noteId: String, revision: Int, listRef: String, adapterMode: AdapterMode = .eventkit) {
        self.instanceId = instanceId; self.deviceId = deviceId; self.noteId = noteId
        self.revision = revision; self.listRef = listRef; self.adapterMode = adapterMode
    }
}

/// A validated envelope is still not an execution permit. The server's atomic
/// start endpoint must verify authorization and return the persistent attempt.
public struct ReminderEnvelope: Codable, Sendable {
    public let protocolVersion: Int
    public let requestId: String
    public let createdAt: String
    public let expiresAt: String
    public let authorizationRef: String
    public let payloadHash: String
    public let payload: ReminderPayload

    private enum CodingKeys: String, CodingKey {
        case protocolVersion, requestId, createdAt, expiresAt, authorizationRef, payloadHash
    }
    private struct AnyKey: CodingKey {
        let stringValue: String
        let intValue: Int? = nil
        init?(stringValue: String) { self.stringValue = stringValue }
        init?(intValue: Int) { return nil }
    }
    public init(from decoder: Decoder) throws {
        // Validate before Codable discards unknown fields. HTTP decoding is also
        // an entry point; re-encoding an already decoded envelope cannot recover them.
        let raw = try decoder.container(keyedBy: AnyKey.self)
        let expected = Set(["protocolVersion", "requestId", "createdAt", "expiresAt", "authorizationRef", "payloadHash", "instanceId", "deviceId", "noteId", "capability", "scopeRevision", "params"])
        guard Set(raw.allKeys.map(\.stringValue)) == expected else { throw EnvelopeError.invalidStructure }
        let params = try raw.nestedContainer(keyedBy: AnyKey.self, forKey: AnyKey(stringValue: "params")!)
        guard Set(params.allKeys.map(\.stringValue)) == Set(["title", "dueAt", "timeZone", "listRef"]) else { throw EnvelopeError.invalidStructure }
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        protocolVersion = try fields.decode(Int.self, forKey: .protocolVersion)
        requestId = try fields.decode(String.self, forKey: .requestId)
        createdAt = try fields.decode(String.self, forKey: .createdAt)
        expiresAt = try fields.decode(String.self, forKey: .expiresAt)
        authorizationRef = try fields.decode(String.self, forKey: .authorizationRef)
        payloadHash = try fields.decode(String.self, forKey: .payloadHash)
        payload = try ReminderPayload(from: decoder)
    }
    public func encode(to encoder: Encoder) throws {
        try payload.encode(to: encoder)
        var fields = encoder.container(keyedBy: CodingKeys.self)
        try fields.encode(protocolVersion, forKey: .protocolVersion)
        try fields.encode(requestId, forKey: .requestId)
        try fields.encode(createdAt, forKey: .createdAt)
        try fields.encode(expiresAt, forKey: .expiresAt)
        try fields.encode(authorizationRef, forKey: .authorizationRef)
        try fields.encode(payloadHash, forKey: .payloadHash)
    }

    public static func parse(_ data: Data, scope: DeviceScope, now: Date) throws -> ReminderEnvelope {
        guard data.count <= 16_384,
              let root = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              Set(root.keys) == Set(["protocolVersion", "requestId", "createdAt", "expiresAt", "authorizationRef", "payloadHash", "instanceId", "deviceId", "noteId", "capability", "scopeRevision", "params"]),
              let params = root["params"] as? [String: Any],
              Set(params.keys) == Set(["title", "dueAt", "timeZone", "listRef"]) else { throw EnvelopeError.invalidStructure }
        let value = try JSONDecoder().decode(ReminderEnvelope.self, from: data)
        try value.validate(scope: scope, now: now)
        return value
    }

    public func validate(scope: DeviceScope, now: Date) throws {
        func identifier(_ value: String) -> Bool {
            !value.isEmpty && value.unicodeScalars.count <= 256 && !value.unicodeScalars.contains { $0.value < 32 }
        }
        func uuid(_ value: String) -> Bool {
            UUID(uuidString: value)?.uuidString.lowercased() == value
        }
        guard protocolVersion == 1, payload.capability == "reminder.create.v1",
              uuid(requestId), uuid(payload.instanceId), uuid(payload.deviceId),
              payload.scopeRevision > 0, payload.scopeRevision <= 9_007_199_254_740_991,
              identifier(payload.noteId), identifier(authorizationRef), identifier(payload.params.listRef),
              !payload.params.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              payload.params.title.unicodeScalars.count <= 200,
              !payload.params.title.unicodeScalars.contains(where: { $0.value < 32 }),
              TimeZoneRules.supports(payload.params.timeZone)
        else { throw EnvelopeError.invalidValue }
        guard payload.instanceId == scope.instanceId, payload.deviceId == scope.deviceId,
              payload.noteId == scope.noteId, payload.scopeRevision == scope.revision,
              payload.params.listRef == scope.listRef else { throw EnvelopeError.wrongBinding }
        let created = try Self.date(createdAt)
        let expires = try Self.date(expiresAt)
        let due = try Self.date(payload.params.dueAt)
        guard created <= now, expires > now, due > now, expires > created,
              expires <= due, expires.timeIntervalSince(created) <= 1800 else { throw EnvelopeError.expired }
        guard payloadHash == payload.payloadHash else { throw EnvelopeError.invalidHash }
    }

    public static func date(_ value: String) throws -> Date {
        guard value.range(of: "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$", options: .regularExpression) != nil else { throw EnvelopeError.invalidValue }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        guard let date = formatter.date(from: value), formatter.string(from: date) == value else { throw EnvelopeError.invalidValue }
        return date
    }
}
