import Foundation

public enum OwnerConnectionKind: String, Codable, Sendable { case local, cloud }
public enum OwnerConnectionStatus: String, Sendable { case online, connecting, offline; case authRequired = "auth-required" }

/// Native metadata only. The existing origin/device Keychain item owns the secret.
public struct OwnerConnection: Codable, Sendable, Identifiable {
    public let id: String
    public let name: String
    public let kind: OwnerConnectionKind
    public let origin: String
    public let ownerDeviceId: String?
    public let instanceId: String
    public var cloudSource: CloudDesktopSource? = nil
}

public struct OwnerDesktopTarget: Codable, Equatable, Hashable, Sendable {
    public let connectionId: String
    public let desktopId: String
    public init(connectionId: String, desktopId: String) { self.connectionId = connectionId; self.desktopId = desktopId }
}

public struct OwnerPageIdentity: Codable, Equatable, Sendable {
    public let connectionId: String
    public let desktopId: String?
    public init(connectionId: String, desktopId: String? = nil) { self.connectionId = connectionId; self.desktopId = desktopId }
}

public struct OwnerShellFailure: Error, Sendable {
    public let code: String
    public let message: String
    public init(_ code: String, _ message: String) { self.code = code; self.message = message }
    public static let invalidRequest = Self("invalid-request", "连接请求无效，请重新打开桌面菜单。")
    public static let cancelled = Self("cancelled", "连接操作已取消，当前桌面和草稿已保留。")
    public static let authRequired = Self("auth-required", "访问需要主人批准，请检查设备或使用新的配对邀请。")
    public static let identityChanged = Self("identity-changed", "连接身份已变化，请核对电脑或云端来源后重新授权。")
    public static let offline = Self("offline", "这个 Worka 暂时无法连接，请恢复网络后重试。")
}

public func validOwnerConnectionId(_ value: String) -> Bool {
    !value.isEmpty && value.utf8.count <= 128 && value.utf8.allSatisfy {
        (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || [45, 46, 95].contains($0)
    }
}

/// One client directory survives owner-origin changes. No desktop/note contents
/// or credentials are persisted here; visibility never grants authorization.
public struct OwnerConnectionRegistry: Codable, Sendable {
    public private(set) var version = 1
    public private(set) var connections: [OwnerConnection] = []
    public private(set) var selection: OwnerPageIdentity?
    public private(set) var visibility: [OwnerDesktopTarget]?
    public init() {}
    public func connection(_ id: String) throws -> OwnerConnection {
        guard let value = connections.first(where: { $0.id == id }) else { throw OwnerShellFailure.invalidRequest }
        return value
    }
    public func validated(allowsLoopbackHTTP: Bool) throws -> Self {
        guard version == 1, connections.count <= 32,
              Set(connections.map(\.id)).count == connections.count,
              Set(connections.map(\.origin)).count == connections.count else { throw OwnerShellFailure.identityChanged }
        for value in connections {
            let policy = try ConnectionPolicy(address: value.origin, allowsLoopbackHTTP: allowsLoopbackHTTP)
            guard value.origin == policy.baseURL.absoluteString, validOwnerConnectionId(value.id),
                  validOwnerDesktopText(value.name), validOwnerDesktopText(value.instanceId) else { throw OwnerShellFailure.identityChanged }
            if let source = value.cloudSource {
                guard value.kind == .cloud, value.ownerDeviceId == nil, value.id == source.id,
                      value.origin == source.origin + "/" else { throw OwnerShellFailure.identityChanged }
            } else {
                guard let device = value.ownerDeviceId, UUID(uuidString: device)?.uuidString.lowercased() == device else { throw OwnerShellFailure.identityChanged }
            }
        }
        if let selection {
            _ = try connection(selection.connectionId)
            guard selection.desktopId.map(validOwnerDesktopText) ?? true else { throw OwnerShellFailure.invalidRequest }
        }
        if let visibility { try validateVisibility(visibility) }
        return self
    }
    @discardableResult
    public mutating func admit(policy: ConnectionPolicy, device: PairedOwnerDevice, approval: OwnerApproval, name: String, kind: OwnerConnectionKind, replacing id: String? = nil) throws -> OwnerConnection {
        let previous = try id.map(connection) ?? connections.first(where: { $0.origin == policy.baseURL.absoluteString })
        let instance = try approval.pinnedInstanceId(ownerDeviceId: device.id, expectedInstanceId: previous?.instanceId)
        guard previous?.cloudSource == nil, previous == nil || previous?.origin == policy.baseURL.absoluteString,
              validOwnerDesktopText(name), UUID(uuidString: device.id)?.uuidString.lowercased() == device.id,
              previous != nil || connections.count < 32 else { throw OwnerShellFailure.identityChanged }
        let value = OwnerConnection(id: previous?.id ?? UUID().uuidString.lowercased(), name: previous?.name ?? name,
                                    kind: previous?.kind ?? kind, origin: policy.baseURL.absoluteString,
                                    ownerDeviceId: device.id, instanceId: instance)
        if let previous { connections.removeAll { $0.id == previous.id } }
        connections.append(value)
        return value
    }
    @discardableResult
    public mutating func admitCloud(source: CloudDesktopSource, portal: ConnectionPolicy, catalog: OwnerDesktopCatalog) throws -> OwnerConnection {
        _ = try source.validated(portal: portal)
        _ = try catalog.validated(expectedInstanceId: catalog.instanceId)
        let previous = connections.first { $0.id == source.id || $0.origin == source.origin + "/" }
        guard previous == nil || (previous?.cloudSource?.id == source.id && previous?.origin == source.origin + "/" && previous?.instanceId == catalog.instanceId),
              previous != nil || connections.count < 32 else { throw OwnerShellFailure.identityChanged }
        let value = OwnerConnection(id: source.id, name: previous?.name ?? source.name, kind: .cloud,
                                    origin: source.origin + "/", ownerDeviceId: nil, instanceId: catalog.instanceId, cloudSource: source)
        connections.removeAll { $0.id == value.id }; connections.append(value)
        return value
    }
    public mutating func select(_ identity: OwnerPageIdentity) throws {
        _ = try connection(identity.connectionId)
        guard identity.desktopId.map(validOwnerDesktopText) ?? true else { throw OwnerShellFailure.invalidRequest }
        selection = identity
    }
    public mutating func setVisibility(_ targets: [OwnerDesktopTarget]) throws {
        try validateVisibility(targets)
        visibility = targets
    }
    private func validateVisibility(_ targets: [OwnerDesktopTarget]) throws {
        guard targets.count <= 4096, Set(targets).count == targets.count,
              targets.allSatisfy({ validOwnerConnectionId($0.connectionId) && validOwnerDesktopText($0.desktopId) }) else { throw OwnerShellFailure.invalidRequest }
        for target in targets { _ = try connection(target.connectionId) }
    }
}

extension OwnerApproval {
    public func pinnedInstanceId(ownerDeviceId: String, expectedInstanceId: String? = nil) throws -> String {
        guard device.id == ownerDeviceId else { throw OwnerShellFailure.identityChanged }
        guard approved else { throw OwnerShellFailure.authRequired }
        guard let instanceId, validOwnerDesktopText(instanceId),
              expectedInstanceId == nil || expectedInstanceId == instanceId else { throw OwnerShellFailure.identityChanged }
        return instanceId
    }
}
