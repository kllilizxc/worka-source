import CryptoKit
import Foundation

public func validNotificationIdentifier(_ value: String) -> Bool {
    !value.isEmpty && value.utf8.count <= 512 && !value.unicodeScalars.contains { $0.value < 0x20 || $0.value == 0x7f }
}

private func validNotificationText(_ value: String, maxUTF16: Int) -> Bool {
    !value.isEmpty && value.utf16.count <= maxUTF16 && !value.unicodeScalars.contains { $0.value == 0 }
}

private func validNotificationHref(_ value: String) -> Bool {
    !value.isEmpty && value.utf8.count <= 2048 && !value.unicodeScalars.contains { $0.value < 0x20 || $0.value == 0x7f }
}

public struct NativeNotificationSeed: Codable, Equatable, Sendable {
    public let id: String
    public let occurrenceId: String
    public init(id: String, occurrenceId: String) {
        self.id = id
        self.occurrenceId = occurrenceId
    }
    public func validated() throws -> Self {
        guard validNotificationIdentifier(id), validNotificationIdentifier(occurrenceId) else {
            throw NativeBridgeError.invalidRequest
        }
        return self
    }
    public static func parse(_ object: Any) throws -> Self {
        guard let fields = object as? [String: Any], Set(fields.keys) == ["id", "occurrenceId"],
              let id = fields["id"] as? String, let occurrenceId = fields["occurrenceId"] as? String else {
            throw NativeBridgeError.invalidRequest
        }
        return try Self(id: id, occurrenceId: occurrenceId).validated()
    }
}

public struct NativeNotificationPayload: Codable, Equatable, Sendable {
    public let id: String
    public let occurrenceId: String
    public let desktopId: String?
    public let title: String
    public let body: String
    public let href: String?
    public let replySessionId: String?

    public init(id: String, occurrenceId: String, desktopId: String? = nil, title: String, body: String, href: String? = nil, replySessionId: String? = nil) {
        self.id = id
        self.occurrenceId = occurrenceId
        self.desktopId = desktopId
        self.title = title
        self.body = body
        self.href = href
        self.replySessionId = replySessionId
    }

    public func validated() throws -> Self {
        guard validNotificationIdentifier(id), validNotificationIdentifier(occurrenceId),
              desktopId.map(validOwnerDesktopText) ?? true,
              validNotificationText(title, maxUTF16: 240),
              validNotificationText(body, maxUTF16: 512),
              href.map(validNotificationHref) ?? true,
              replySessionId.map(validNotificationIdentifier) ?? true else {
            throw NativeBridgeError.invalidRequest
        }
        return self
    }

    public static func parse(_ object: Any) throws -> Self {
        guard let fields = object as? [String: Any] else { throw NativeBridgeError.invalidRequest }
        let allowed: Set<String> = ["id", "occurrenceId", "desktopId", "title", "body", "href", "replySessionId"]
        guard Set(fields.keys).isSubset(of: allowed),
              let id = fields["id"] as? String,
              let occurrenceId = fields["occurrenceId"] as? String,
              let title = fields["title"] as? String,
              let body = fields["body"] as? String else {
            throw NativeBridgeError.invalidRequest
        }
        let desktopId: String?
        if let raw = fields["desktopId"] {
            guard let text = raw as? String else { throw NativeBridgeError.invalidRequest }
            desktopId = text
        } else {
            desktopId = nil
        }
        let href: String?
        if let raw = fields["href"] {
            guard let text = raw as? String else { throw NativeBridgeError.invalidRequest }
            href = text
        } else {
            href = nil
        }
        let session = fields["replySessionId"] as? String
        guard fields["replySessionId"] == nil || session != nil else { throw NativeBridgeError.invalidRequest }
        return try Self(id: id, occurrenceId: occurrenceId, desktopId: desktopId, title: title, body: body, href: href, replySessionId: session).validated()
    }
}

public struct OwnerPendingNotification: Codable, Equatable, Sendable {
    public let id: String
    public let occurrenceId: String
    public let desktopId: String?
    public let title: String
    public let body: String
    public let href: String?
    public let updatedAt: Double
    public let replySessionId: String?

    public var payload: NativeNotificationPayload {
        NativeNotificationPayload(id: id, occurrenceId: occurrenceId, desktopId: desktopId, title: title, body: body, href: href, replySessionId: replySessionId)
    }

    public func validated() throws -> Self {
        guard updatedAt.isFinite, updatedAt >= 0 else { throw MobileClientError.invalidResponse }
        do { _ = try payload.validated() } catch { throw MobileClientError.invalidResponse }
        return self
    }
}

public struct OwnerNotificationCatalog: Codable, Sendable {
    public let desktopProtocolVersion: Int
    public let instanceId: String
    public let notifications: [OwnerPendingNotification]

    public func validated(expectedInstanceId: String) throws -> Self {
        guard desktopProtocolVersion == 1 else { throw MobileClientError.protocolMismatch }
        guard validOwnerDesktopText(expectedInstanceId), instanceId == expectedInstanceId,
              notifications.count <= 64 else { throw MobileClientError.invalidResponse }
        for item in notifications { _ = try item.validated() }
        return self
    }
}

/// Stored in the notification at delivery. Selection changes cannot redirect a background reply.
public struct NotificationReplyTarget: Equatable, Sendable {
    public let connectionId: String
    public let instanceId: String
    public let desktopId: String
    public let sessionId: String
    public let notificationId: String
    public let occurrenceId: String

    public init?(userInfo: [AnyHashable: Any]) {
        guard case let .workbench(connectionId, desktopId?, id, _) = NotificationOpenTarget(userInfo: userInfo),
              let instance = userInfo["instanceId"] as? String, validOwnerDesktopText(instance),
              let session = userInfo["replySessionId"] as? String, validNotificationIdentifier(session),
              let occurrence = userInfo["occurrenceId"] as? String, validNotificationIdentifier(occurrence),
              id == "session-reply:" + session || id.hasPrefix("home-attention:") else { return nil }
        self.connectionId = connectionId; self.instanceId = instance; self.desktopId = desktopId
        self.sessionId = session; self.notificationId = id; self.occurrenceId = occurrence
    }

    public func requestBody(_ text: String) throws -> [String:String] {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard validNotificationText(trimmed, maxUTF16: 2000) else { throw NativeBridgeError.invalidRequest }
        return ["instanceId":instanceId, "desktopId":desktopId, "sessionId":sessionId,
                "notificationId":notificationId, "occurrenceId":occurrenceId, "text":trimmed]
    }
}

public struct OwnerNotificationReplyReceipt: Decodable, Sendable {
    public let desktopProtocolVersion: Int
    public let instanceId: String
    public let desktopId: String
    public let accepted: Bool
    public func validate(_ target: NotificationReplyTarget) throws {
        guard desktopProtocolVersion == 1, instanceId == target.instanceId, desktopId == target.desktopId, accepted else {
            throw MobileClientError.invalidResponse
        }
    }
}

public enum NotificationOpenTarget: Equatable, Sendable {
    case workbench(connectionId: String, desktopId: String?, notificationId: String, href: String?)
    case deviceTasks(origin: String, requestId: String?)
    case deviceSettings

    public func userInfo() -> [String: String] {
        switch self {
        case let .workbench(connectionId, desktopId, notificationId, href):
            var info = ["kind": "workbench", "connectionId": connectionId, "notificationId": notificationId]
            if let desktopId { info["desktopId"] = desktopId }
            if let href { info["href"] = href }
            return info
        case let .deviceTasks(origin, requestId):
            var info = ["kind": "deviceTasks", "origin": origin]
            if let requestId { info["requestId"] = requestId }
            return info
        case .deviceSettings:
            return ["kind": "deviceSettings"]
        }
    }

    public init?(userInfo: [AnyHashable: Any]) {
        guard let kind = userInfo["kind"] as? String else { return nil }
        switch kind {
        case "workbench":
            guard let connectionId = userInfo["connectionId"] as? String, validOwnerConnectionId(connectionId),
                  let notificationId = userInfo["notificationId"] as? String, validNotificationIdentifier(notificationId) else { return nil }
            let desktopId = userInfo["desktopId"] as? String
            if let desktopId, !validOwnerDesktopText(desktopId) { return nil }
            let href = userInfo["href"] as? String
            if let href, !validNotificationHref(href) { return nil }
            self = .workbench(connectionId: connectionId, desktopId: desktopId, notificationId: notificationId, href: href)
        case "deviceTasks":
            guard let origin = userInfo["origin"] as? String, !origin.isEmpty, origin.utf8.count <= 512 else { return nil }
            let requestId = userInfo["requestId"] as? String
            if let requestId, UUID(uuidString: requestId)?.uuidString.lowercased() != requestId { return nil }
            self = .deviceTasks(origin: origin, requestId: requestId)
        case "deviceSettings":
            self = .deviceSettings
        default:
            return nil
        }
    }
}

public enum WorkbenchLaunchLocation {
    /// Builds the `.atDocumentStart` script that preserves existing search params
    /// while attaching a pending notification ID or cold-recovery hash route.
    public static func userScriptSource(
        policy: ConnectionPolicy,
        notificationId: String?,
        recoveryHash: String?,
        restoreRoute: Bool
    ) throws -> String? {
        if let notificationId {
            guard validNotificationIdentifier(notificationId) else { throw OwnerShellFailure.invalidRequest }
        }
        let hashToRestore: String?
        if notificationId == nil, restoreRoute, let recoveryHash, !recoveryHash.isEmpty {
            hashToRestore = recoveryHash.hasPrefix("#") ? recoveryHash : "#" + recoveryHash
        } else {
            hashToRestore = nil
        }
        guard notificationId != nil || hashToRestore != nil else { return nil }

        func json(_ value: String) throws -> String {
            String(decoding: try JSONEncoder().encode(value), as: UTF8.self).replacingOccurrences(of: "<", with: "\\u003c")
        }
        let origin = try json(policy.baseURL.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")))
        if let notificationId {
            let encodedId = try json(notificationId)
            return """
            if (location.origin === \(origin) && ['/workbench','/workbench/'].includes(location.pathname)) {
              const params = new URLSearchParams(location.search);
              params.set('notification', \(encodedId));
              history.replaceState(null, '', location.pathname + '?' + params.toString());
            }
            """
        }
        let encodedHash = try json(hashToRestore!)
        return "if (location.origin === \(origin) && ['/workbench','/workbench/'].includes(location.pathname)) history.replaceState(null,'',location.pathname+location.search+\(encodedHash));"
    }
}

public actor NotificationDeduplicationStore {
    private struct Entry: Codable {
        let connectionId: String
        let notificationId: String
        var occurrenceId: String
        var updatedAt: TimeInterval
    }
    private struct FilePayload: Codable {
        var version = 1
        var entries: [Entry]
    }

    private let fileURL: URL?
    private let maxEntries: Int
    private var entries: [String: Entry] = [:]
    private var loaded = false

    public init(fileURL: URL? = nil, maxEntries: Int = 512) {
        self.fileURL = fileURL
        self.maxEntries = max(16, maxEntries)
    }

    public static func requestIdentifier(connectionId: String, notificationId: String) -> String {
        let digest = SHA256.hash(data: Data((connectionId + "\n" + notificationId).utf8))
        let hex = digest.prefix(16).map { String(format: "%02x", $0) }.joined()
        return "worka-notice:\(connectionId):\(hex)"
    }

    public static func connectionPrefix(_ connectionId: String) -> String {
        "worka-notice:\(connectionId):"
    }

    private static func mapKey(connectionId: String, notificationId: String) -> String {
        "\(connectionId)\n\(notificationId)"
    }

    private func ensureLoaded() {
        guard !loaded else { return }
        loaded = true
        guard let fileURL, FileManager.default.fileExists(atPath: fileURL.path),
              let data = try? Data(contentsOf: fileURL), data.count <= 1_048_576,
              let decoded = try? JSONDecoder().decode(FilePayload.self, from: data),
              decoded.version == 1 else { return }
        for item in decoded.entries where validOwnerConnectionId(item.connectionId) && validNotificationIdentifier(item.notificationId) && validNotificationIdentifier(item.occurrenceId) {
            entries[Self.mapKey(connectionId: item.connectionId, notificationId: item.notificationId)] = item
        }
        trimIfNeeded()
    }

    private func trimIfNeeded() {
        guard entries.count > maxEntries else { return }
        let sorted = entries.sorted { $0.value.updatedAt < $1.value.updatedAt }
        for (key, _) in sorted.prefix(entries.count - maxEntries) {
            entries.removeValue(forKey: key)
        }
    }

    private func persist() throws {
        guard let fileURL else { return }
        let payload = FilePayload(entries: Array(entries.values))
        let data = try JSONEncoder().encode(payload)
        #if os(iOS)
        try data.write(to: fileURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        #else
        try data.write(to: fileURL, options: [.atomic])
        #endif
    }

    /// Records `(connectionId, notificationId, occurrenceId)`. Returns `true`
    /// only when the occurrence has not been seen before and `markOnly` is false.
    public func record(connectionId: String, notificationId: String, occurrenceId: String, markOnly: Bool = false, now: Date = Date()) throws -> Bool {
        guard validOwnerConnectionId(connectionId), validNotificationIdentifier(notificationId), validNotificationIdentifier(occurrenceId) else {
            throw NativeBridgeError.invalidRequest
        }
        ensureLoaded()
        let key = Self.mapKey(connectionId: connectionId, notificationId: notificationId)
        if var existing = entries[key], existing.occurrenceId == occurrenceId {
            existing.updatedAt = now.timeIntervalSince1970
            entries[key] = existing
            return false
        }
        entries[key] = Entry(connectionId: connectionId, notificationId: notificationId, occurrenceId: occurrenceId, updatedAt: now.timeIntervalSince1970)
        trimIfNeeded()
        try persist()
        return !markOnly
    }

    public func seed(connectionId: String, items: [NativeNotificationSeed], now: Date = Date()) throws {
        guard validOwnerConnectionId(connectionId), items.count <= 128 else { throw NativeBridgeError.invalidRequest }
        ensureLoaded()
        var mutated = false
        let timestamp = now.timeIntervalSince1970
        for item in items {
            _ = try item.validated()
            let key = Self.mapKey(connectionId: connectionId, notificationId: item.id)
            if entries[key]?.occurrenceId != item.occurrenceId {
                entries[key] = Entry(connectionId: connectionId, notificationId: item.id, occurrenceId: item.occurrenceId, updatedAt: timestamp)
                mutated = true
            }
        }
        if mutated {
            trimIfNeeded()
            try persist()
        }
    }

    public func identifiers(connectionId: String, notificationIds: [String]) throws -> [String] {
        guard validOwnerConnectionId(connectionId), notificationIds.count <= 128,
              notificationIds.allSatisfy(validNotificationIdentifier) else {
            throw NativeBridgeError.invalidRequest
        }
        return notificationIds.map { Self.requestIdentifier(connectionId: connectionId, notificationId: $0) }
    }

    public func revokeConnection(_ connectionId: String) throws -> [String] {
        guard validOwnerConnectionId(connectionId) else { throw NativeBridgeError.invalidRequest }
        ensureLoaded()
        var removedIdentifiers: [String] = []
        for (key, entry) in entries where entry.connectionId == connectionId {
            removedIdentifiers.append(Self.requestIdentifier(connectionId: connectionId, notificationId: entry.notificationId))
            entries.removeValue(forKey: key)
        }
        if !removedIdentifiers.isEmpty { try persist() }
        return removedIdentifiers
    }
}

public enum NotificationRefreshIdentifier {
    private static let suffix = ".notifications-refresh"

    /// Resolves the permitted `BGTaskScheduler` refresh identifier across Xcode
    /// builds and SideStore / AltStore re-signed bundles where `CFBundleIdentifier`
    /// changes while `BGTaskSchedulerPermittedIdentifiers` stays as originally built.
    public static func resolve(
        infoDictionary: [String: Any]? = Bundle.main.infoDictionary,
        bundleIdentifier: String? = Bundle.main.bundleIdentifier
    ) -> String? {
        let permitted = (infoDictionary?["BGTaskSchedulerPermittedIdentifiers"] as? [String] ?? [])
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty && !$0.contains("$(") }
        guard !permitted.isEmpty else { return nil }
        let expected = bundleIdentifier?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .isEmpty == false
            ? bundleIdentifier!.trimmingCharacters(in: .whitespacesAndNewlines) + suffix
            : nil
        if let expected, permitted.contains(expected) {
            return expected
        }
        if let suffixed = permitted.first(where: { $0.hasSuffix(suffix) }) {
            return suffixed
        }
        return permitted.first
    }
}
