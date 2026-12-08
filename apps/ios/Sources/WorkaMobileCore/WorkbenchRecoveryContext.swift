import Foundation

/// Non-secret display identity. Online authorization is still checked by the
/// owner gateway; this record only chooses a previously saved local namespace.
public struct WorkbenchContentIdentity: Codable, Sendable, Equatable {
    public let sourceId: String
    public let instanceId: String
    public let accountId: String
    public let deviceId: String
    public var owner: String {
        get throws {
            String(decoding: try JSONSerialization.data(withJSONObject: [sourceId, instanceId, accountId, deviceId], options: [.withoutEscapingSlashes]), as: UTF8.self)
        }
    }
    public func validated(connection: OwnerConnection) throws -> Self {
        guard [sourceId, instanceId, accountId, deviceId].allSatisfy(validRecoveryText),
              connection.cloudSource == nil, instanceId == connection.instanceId,
              deviceId == connection.ownerDeviceId else { throw OwnerShellFailure.identityChanged }
        return self
    }
}

public struct WorkbenchRecoverySource: Codable, Sendable, Equatable {
    public let version: Int
    public let id: String
    public let name: String
    public let kind: String
}

public struct WorkbenchRecoveryContext: Codable, Sendable, Equatable {
    public let version: Int
    public let identity: WorkbenchContentIdentity
    public let source: WorkbenchRecoverySource
    public var desktopId: String?
    public var profileKey: String?
    public var connectionId: String?
    public var hash: String?
    public var canvasMode: String?
    public let origin: String
    public func validated(connection: OwnerConnection) throws -> Self {
        _ = try identity.validated(connection: connection)
        guard version == 1, source.version == 1, source.id == identity.sourceId,
              validOwnerConnectionId(source.id), validRecoveryText(source.name), source.name.utf16.count <= 128,
              ["local", "remote", "cloud"].contains(source.kind),
              origin + "/" == connection.origin, desktopId.map(validRecoveryText) ?? true,
              profileKey.map(validRecoveryText) ?? true,
              hash.map({ ($0.isEmpty || $0.hasPrefix("#")) && $0.utf16.count <= 4096 && !$0.unicodeScalars.contains { $0.value < 32 } }) ?? true,
              connectionId == nil || connectionId == connection.id
        else { throw OwnerShellFailure.identityChanged }
        return self
    }
}

private func validRecoveryText(_ value: String) -> Bool {
    !value.isEmpty && value.utf16.count <= 256 && !value.unicodeScalars.contains { $0.value < 32 }
}

extension OwnerDesktopCatalog {
    /// Keep a requested target only while the freshly verified directory still
    /// contains it. A deleted/archived cached desktop must not pin readiness to
    /// an impossible destination forever; the Web directory selects a fallback.
    public func recoveryIdentity(connectionId: String, preferredDesktopId: String?) -> OwnerPageIdentity {
        let target = preferredDesktopId.flatMap { id in desktops.contains { $0.id == id && !$0.archived } ? id : nil }
        return .init(connectionId: connectionId, desktopId: target)
    }
}
