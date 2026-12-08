import SwiftUI
import Security
import WorkaMobileCore

/// The existing Web menu owns all desktop UI. This object owns only the native
/// connection metadata, Keychain-backed owner calls and pending pairing waits.
@MainActor
final class NativeOwnerDirectory: ObservableObject {
    static let shared = NativeOwnerDirectory()
    @Published private(set) var registry = OwnerConnectionRegistry()
    @Published private(set) var statuses: [String: OwnerConnectionStatus] = [:]
    @Published private(set) var revision: UInt64 = 0
    @Published var connectionKind: OwnerConnectionKind = .local
    @Published var connectionName = "我的电脑"
    @Published var feedback: String?
    let cloud = NativeCloudSession()
    let workingSet = NativeWorkingSet()
    private var errors: [String: String] = [:]
    private let checks = OwnerCatalogChecks()
    private var stableStatuses: [String: OwnerConnectionStatus] = [:]
    private var catalogs: [String: OwnerDesktopCatalog] = [:]
    private var refreshTask: Task<Void, Never>?
    private struct Admission { let connectionId: String; let desktopId: String? }
    private var pending: (id: UUID, expected: String?, continuation: CheckedContinuation<Admission, Error>)?
    var hasPendingConnection: Bool { pending != nil }
    var expectedConnection: OwnerConnection? { pending?.expected.flatMap { try? registry.connection($0) } }
    static var allowsLoopback: Bool {
        #if DEBUG
        true
        #else
        false
        #endif
    }
    private var file: URL {
        get throws { try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true).appendingPathComponent("owner-connections.json") }
    }
    func restore() {
        do {
            guard FileManager.default.fileExists(atPath: try file.path) else { return }
            let data = try Data(contentsOf: file)
            guard data.count <= 1048576 else { throw OwnerShellFailure.identityChanged }
            registry = try JSONDecoder().decode(OwnerConnectionRegistry.self, from: data).validated(allowsLoopbackHTTP: Self.allowsLoopback)
            for value in registry.connections {
                if let source = value.cloudSource { _ = try source.validated(portal: cloud.portal) }
                statuses[value.id] = .offline
            }
            revision &+= 1
        } catch { feedback = "连接目录尚未恢复，请重新配对。" }
    }
    func setForeground(_ active: Bool, activeOrigin: String) {
        refreshTask?.cancel(); refreshTask = nil
        guard active else { return }
        let saved = registry.connections.filter { $0.origin != activeOrigin }
        refreshTask = Task { @MainActor [weak self] in
            for connection in saved {
                guard let self, !Task.isCancelled else { return }
                if (try? await self.checkedCatalog(connection.id, background: true)) != nil {
                    await self.pollNotifications(for: connection)
                }
            }
        }
    }

    func pendingNotifications(for connection: OwnerConnection) async throws -> OwnerNotificationCatalog {
        if let source = connection.cloudSource {
            return try await cloud.pendingNotifications(source, expectedInstance: connection.instanceId)
        }
        return try await client(connection).pendingNotifications(expectedInstanceId: connection.instanceId)
    }

    func pollNotifications(for connection: OwnerConnection) async {
        guard statuses[connection.id] != .authRequired else { return }
        guard NativeNotificationManager.shared.isAuthorized else { return }
        guard let catalog = try? await pendingNotifications(for: connection) else { return }
        let multiple = registry.connections.count > 1
        for item in catalog.notifications {
            guard !Task.isCancelled else { return }
            await NativeNotificationManager.shared.deliverWorkbenchNotification(
                item.payload, connectionId: connection.id, instanceId: connection.instanceId,
                connectionName: connection.name, multipleConnections: multiple
            )
        }
    }

    func sendNotificationReply(to target: NotificationReplyTarget, text: String) async throws {
        if registry.connections.isEmpty { restore() }
        let connection = try registry.connection(target.connectionId)
        guard connection.instanceId == target.instanceId else { throw OwnerShellFailure.identityChanged }
        if let source = connection.cloudSource { try await cloud.reply(source, target: target, text: text) }
        else { try await client(connection).reply(to: target, text: text) }
    }

    func mascot(for connection: OwnerConnection, desktop: String) async throws -> MiniWindowMascot {
        if let source = connection.cloudSource { return try await cloud.mascot(source, instance: connection.instanceId, desktop: desktop) }
        return try await client(connection).mascot(instance: connection.instanceId, desktop: desktop)
    }

    func widgetNotes(for connection: OwnerConnection) async throws -> OwnerWidgetNoteCatalog {
        if let source = connection.cloudSource {
            return try await cloud.widgetNotes(source, expectedInstance: connection.instanceId)
        }
        return try await client(connection).widgetNotes(expectedInstanceId: connection.instanceId)
    }

    func noteWidget(for connection: OwnerConnection, desktop: String, note: String, knownRevision: String? = nil) async throws -> OwnerNoteWidgetSnapshot {
        if let source = connection.cloudSource {
            return try await cloud.noteWidget(source, instance: connection.instanceId, desktop: desktop, note: note, knownRevision: knownRevision)
        }
        return try await client(connection).noteWidget(instance: connection.instanceId, desktop: desktop, note: note, knownRevision: knownRevision)
    }

    func pollAllPendingNotifications(excludingOrigin: String? = nil) async -> Bool {
        if registry.connections.isEmpty { restore() }
        guard !registry.connections.isEmpty else { return true }
        await NativeNotificationManager.shared.refreshAuthorizationStatus()
        guard NativeNotificationManager.shared.isAuthorized else { return true }
        var allSucceeded = true
        let targets = registry.connections.filter { $0.origin != excludingOrigin && statuses[$0.id] != .authRequired }
        for connection in targets {
            if Task.isCancelled { return false }
            do {
                _ = try await checkedCatalog(connection.id, background: true)
                await pollNotifications(for: connection)
            } catch {
                allSucceeded = false
            }
        }
        return allSucceeded
    }
    private func persist(_ value: OwnerConnectionRegistry) throws {
        try JSONEncoder().encode(value).write(to: file, options: [.atomic, .completeFileProtection])
        registry = value
        revision &+= 1
    }
    private func setStatus(_ id: String, _ status: OwnerConnectionStatus?, error: String? = nil) {
        if status == .offline { lastOfflineAt[id] = Date() }
        else if status == .online || status == .authRequired { lastOfflineAt[id] = nil }
        if status != .connecting { stableStatuses[id] = status }
        guard statuses[id] != status || errors[id] != error else { return }
        statuses[id] = status; errors[id] = error; revision &+= 1
    }
    private var clients: [String: OwnerClient] = [:]
    private var lastOfflineAt: [String: Date] = [:]
    func client(_ value: OwnerConnection) throws -> OwnerClient {
        let policy = try ConnectionPolicy(address: value.origin, allowsLoopbackHTTP: Self.allowsLoopback)
        guard value.cloudSource == nil, let deviceId = value.ownerDeviceId else { throw OwnerShellFailure.authRequired }
        let cacheKey = policy.baseURL.absoluteString + "|" + deviceId
        if let cached = clients[cacheKey] { return cached }
        if clients.count >= 32 { clients.removeAll() }
        let key = DeviceCredential(origin: policy.baseURL, instanceId: deviceId, namespace: .owner)
        let created = OwnerClient(policy: policy, credential: { try key.load() })
        clients[cacheKey] = created
        return created
    }
    func resetClient(for connection: OwnerConnection, cancelInFlight: Bool = false) {
        guard connection.cloudSource == nil, let deviceId = connection.ownerDeviceId,
              let policy = try? ConnectionPolicy(address: connection.origin, allowsLoopbackHTTP: Self.allowsLoopback) else { return }
        let cacheKey = policy.baseURL.absoluteString + "|" + deviceId
        let removed = clients.removeValue(forKey: cacheKey)
        if cancelInFlight {
            checks.invalidate(connection.id)
            removed?.invalidate()
        }
    }
    func resetConnection(for policy: ConnectionPolicy) {
        guard let connection = registry.connections.first(where: { $0.origin == policy.baseURL.absoluteString }) else { return }
        resetClient(for: connection, cancelInFlight: true)
    }
    func resetClientsOnForeground(cancelStaleChecksFor origin: String?) {
        if let origin, let active = registry.connections.first(where: { $0.origin == origin }) {
            resetClient(for: active, cancelInFlight: true)
        }
        clients.removeAll()
    }
    func identity(for policy: ConnectionPolicy, preferredDesktopId: String? = nil) -> OwnerPageIdentity? {
        guard let value = registry.connections.first(where: { $0.origin == policy.baseURL.absoluteString }), statuses[value.id] == .online else { return nil }
        let selected = preferredDesktopId ?? (registry.selection?.connectionId == value.id ? registry.selection?.desktopId : nil)
        return catalogs[value.id]?.recoveryIdentity(connectionId: value.id, preferredDesktopId: selected) ?? .init(connectionId: value.id)
    }
    func savedContext(for policy: ConnectionPolicy) -> (OwnerConnection, WorkbenchRecoveryContext)? {
        guard let connection = registry.connections.first(where: { $0.origin == policy.baseURL.absoluteString }),
              statuses[connection.id] != .authRequired,
              let context = try? workingSet.context(for: connection) else { return nil }
        return (connection, context)
    }
    func commit(_ identity: OwnerPageIdentity) throws {
        var next = registry; try next.select(identity); try persist(next)
    }
    @discardableResult
    func admit(policy: ConnectionPolicy, approval: OwnerApproval, name: String, kind: OwnerConnectionKind, desktopId: String? = nil) async throws -> OwnerConnection {
        let admissionWait = pending?.id
        let expected = expectedConnection
        let existing = registry.connections.first { $0.origin == policy.baseURL.absoluteString }
        let instance = try approval.pinnedInstanceId(ownerDeviceId: approval.device.id, expectedInstanceId: expected?.instanceId ?? existing?.instanceId)
        guard expected == nil || expected?.origin == policy.baseURL.absoluteString else { throw OwnerShellFailure.identityChanged }
        let key = DeviceCredential(origin: policy.baseURL, instanceId: approval.device.id, namespace: .owner)
        let client = OwnerClient(policy: policy, credential: { try key.load() })
        let catalog = try await client.desktops(expectedInstanceId: instance)
        if let desktopId { guard catalog.desktops.contains(where: { $0.id == desktopId && !$0.archived }) else { throw OwnerShellFailure("missing-desktop", "邀请中的桌面已变化，请在电脑上重新选择。") } }
        try Task.checkCancellation()
        guard admissionWait == pending?.id else { throw OwnerShellFailure.cancelled }
        var next = registry
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let connection = try next.admit(policy: policy, device: approval.device, approval: approval,
                                        name: name.isEmpty ? (kind == .cloud ? "云端" : "我的电脑") : name,
                                        kind: kind, replacing: expected?.id)
        if next.selection == nil { try next.select(.init(connectionId: connection.id, desktopId: desktopId)) }
        try persist(next); checks.invalidate(connection.id); catalogs[connection.id] = catalog; setStatus(connection.id, .online); feedback = nil
        if let waiting = pending, waiting.id == admissionWait { pending = nil; waiting.continuation.resume(returning: Admission(connectionId: connection.id, desktopId: desktopId)) }
        return connection
    }
    @discardableResult
    func admitCloud(source: CloudDesktopSource, catalog: OwnerDesktopCatalog, desktopId: String?) throws -> OwnerConnection {
        if let expected = expectedConnection { guard expected.id == source.id else { throw OwnerShellFailure.identityChanged } }
        var next = registry
        let connection = try next.admitCloud(source: source, portal: cloud.portal, catalog: catalog)
        if next.selection == nil { try next.select(.init(connectionId: connection.id, desktopId: desktopId)) }
        try persist(next); checks.invalidate(connection.id); catalogs[connection.id] = catalog; setStatus(connection.id, .online); feedback = nil
        if let waiting = pending { pending = nil; waiting.continuation.resume(returning: Admission(connectionId: connection.id, desktopId: desktopId)) }
        return connection
    }
    func usesCloudCookies(for policy: ConnectionPolicy) -> Bool {
        registry.connections.contains { $0.origin == policy.baseURL.absoluteString && $0.cloudSource != nil }
    }
    private func pageRequest(_ connection: OwnerConnection, desktopId: String? = nil) async throws -> URLRequest {
        if connection.cloudSource != nil {
            let policy = try ConnectionPolicy(address: connection.origin, allowsLoopbackHTTP: Self.allowsLoopback)
            return URLRequest(url: policy.workbenchURL(desktopId: desktopId))
        }
        return try await client(connection).bootstrapRequest(desktopId: desktopId)
    }
    func checkedCatalog(_ id: String, background: Bool = false) async throws -> OwnerDesktopCatalog {
        if background && checks.hasActive(id) {
            cloud.recordRecoveryEvent("background-check-skipped")
            throw OwnerShellFailure.cancelled
        }
        return try await checks.run(id, background: background) { [weak self] context in
            guard let self else { throw OwnerShellFailure.cancelled }
            let connection = try self.registry.connection(id), previous = self.stableStatuses[id] ?? .offline
            self.cloud.recordRecoveryEvent("catalog-start", fields: ["background": background, "replacesCheck": false])
            if previous != .online { self.setStatus(id, .connecting) }
            do {
                let catalog: OwnerDesktopCatalog
                if let source = connection.cloudSource {
                    catalog = try await self.cloud.catalog(source, expectedInstance: connection.instanceId)
                } else {
                    guard let deviceId = connection.ownerDeviceId else { throw OwnerShellFailure.authRequired }
                    let client = try self.client(connection), approval = try await client.approval()
                    _ = try approval.pinnedInstanceId(ownerDeviceId: deviceId, expectedInstanceId: connection.instanceId)
                    catalog = try await client.desktops(expectedInstanceId: connection.instanceId)
                }
                self.cloud.recordRecoveryEvent("catalog-completed", fields: ["background": background, "checkIsCurrent": context.isCurrent(),
                    "taskCancelled": Task.isCancelled, "instanceMatches": catalog.instanceId == connection.instanceId])
                try Task.checkCancellation()
                guard context.isCurrent() else { throw OwnerShellFailure.cancelled }
                let registered = try self.registry.connection(id)
                guard registered.ownerDeviceId == connection.ownerDeviceId, registered.instanceId == connection.instanceId,
                      registered.origin == connection.origin else { throw OwnerShellFailure.identityChanged }
                self.catalogs[id] = catalog
                self.setStatus(id, .online); return catalog
            } catch {
                self.cloud.recordRecoveryEvent("catalog-failed", fields: ["background": background, "checkIsCurrent": context.isCurrent(),
                    "taskCancelled": Task.isCancelled, "code": Self.failure(error).code])
                guard !context.isInvalidated() else { throw OwnerShellFailure.cancelled }
                if Task.isCancelled || error is CancellationError || (error as? URLError)?.code == .cancelled {
                    if !self.checks.hasActive(id) { self.setStatus(id, previous) }
                    throw OwnerShellFailure.cancelled
                }
                guard context.isCurrent() else { throw OwnerShellFailure.cancelled }
                let safe = Self.failure(error)
                if ["timeout", "host-unreachable", "offline"].contains(safe.code) {
                    self.resetClient(for: connection)
                }
                let revoked = safe.code == "auth-required" || safe.code == "identity-changed"
                self.catalogs[id] = nil
                self.setStatus(id, revoked ? .authRequired : .offline, error: safe.message)
                if revoked {
                    await self.workingSet.revoke(connection)
                    await NativeNotificationManager.shared.revokeConnection(connection.id)
                    NativeMiniWindowManager.shared.revokeConnection(connection.id)
                    NativeWidgetSyncManager.shared.revokeConnection(connection.id)
                }
                throw safe
            }
        }
    }
    func bootstrap(for policy: ConnectionPolicy, preferredDesktopId: String? = nil) async throws -> URLRequest? {
        guard let connection = registry.connections.first(where: { $0.origin == policy.baseURL.absoluteString }) else { return nil }
        let catalog = try await checkedCatalog(connection.id)
        let preferred = preferredDesktopId ?? (registry.selection?.connectionId == connection.id ? registry.selection?.desktopId : nil)
        let desktopId = catalog.recoveryIdentity(connectionId: connection.id, preferredDesktopId: preferred).desktopId
        return try await pageRequest(connection, desktopId: desktopId)
    }
    func cancelConnectionWait() {
        guard let waiting = pending else { return }
        pending = nil; waiting.continuation.resume(throwing: OwnerShellFailure.cancelled)
    }
    private func requestConnection(_ kind: OwnerConnectionKind, expected: String? = nil, present: () -> Void) async throws -> Admission {
        guard pending == nil else { throw OwnerShellFailure("busy", "请先完成或关闭当前连接申请。") }
        let id = UUID()
        let previous = try expected.map(registry.connection)
        connectionKind = previous?.kind ?? kind
        connectionName = previous?.name ?? (kind == .local ? "我的电脑" : "云端 Worka")
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                pending = (id, expected, continuation); present()
            }
        } onCancel: { Task { @MainActor [weak self] in
            if self?.pending?.id == id { self?.cancelConnectionWait() }
        } }
    }
    func perform(_ request: OwnerShellRequest, present: @MainActor (OwnerConnection?) -> Void,
                 navigate: @MainActor (OwnerOpenRequest, OwnerConnection, URLRequest) async throws -> Void) async throws -> Any {
        try Task.checkCancellation()
        switch request.method {
        case .list:
            let now = Date()
            for connection in registry.connections where (statuses[connection.id] ?? .offline) == .offline && !checks.hasActive(connection.id) {
                if let last = lastOfflineAt[connection.id], now.timeIntervalSince(last) < 5 { continue }
                lastOfflineAt[connection.id] = now
                let id = connection.id
                Task { @MainActor [weak self] in _ = try? await self?.checkedCatalog(id, background: true) }
            }
            return registry.connections.map { connection -> [String: Any] in
                var row: [String: Any] = ["id": connection.id, "name": connection.name, "kind": connection.kind == .local ? "remote" : connection.kind.rawValue, "status": (statuses[connection.id] ?? .offline).rawValue]
                if let error = errors[connection.id] { row["error"] = error }; return row
            }
        case .connect(let kind):
            let admitted = try await requestConnection(kind, present: { present(nil) })
            var result = ["connectionId": admitted.connectionId]
            if let desktopId = admitted.desktopId { result["desktopId"] = desktopId }
            return result
        case .authorize(let id):
            let value = try registry.connection(id)
            _ = try await requestConnection(value.kind, expected: id, present: { present(value) }); return NSNull()
        case .reconnect(let id): _ = try await checkedCatalog(id); return NSNull()
        case .readVisibility: return ["targets": try registry.visibility.map(json) ?? NSNull()]
        case .writeVisibility(let targets): var next = registry; try next.setVisibility(targets); try persist(next); return NSNull()
        case .desktops(let id): return try json(await checkedCatalog(id))
        case .create(let id, let name):
            _ = try await checkedCatalog(id)
            let connection = try registry.connection(id)
            do {
                if let source = connection.cloudSource {
                    return try json(await cloud.create(source, name: name, expectedInstance: connection.instanceId))
                }
                return try json(await client(connection).createDesktop(name: name, expectedInstanceId: connection.instanceId))
            }
            catch { throw Self.failure(error, mutation: true) }
        case .open(let target):
            let catalog = try await checkedCatalog(target.connectionId)
            let remembered = registry.selection?.connectionId == target.connectionId ? registry.selection?.desktopId : nil
            let selectedDesktopId = target.desktopId
                ?? remembered.flatMap { id in catalog.desktops.contains(where: { $0.id == id && !$0.archived }) ? id : nil }
                ?? catalog.desktops.first(where: { !$0.archived })?.id
            guard let selectedDesktopId, catalog.desktops.contains(where: { $0.id == selectedDesktopId && !$0.archived }) else {
                throw OwnerShellFailure("missing-desktop", "这个桌面已变化，请刷新桌面目录。")
            }
            let connection = try registry.connection(target.connectionId)
            let resolved = OwnerOpenRequest(connectionId: target.connectionId, desktopId: selectedDesktopId, notificationId: target.notificationId)
            do {
                let request = try await pageRequest(connection, desktopId: selectedDesktopId)
                try Task.checkCancellation()
                try await navigate(resolved, connection, request)
            } catch {
                let safe = Self.failure(error)
                if safe.code != "cancelled" { setStatus(connection.id, safe.code == "auth-required" || safe.code == "identity-changed" ? .authRequired : .offline, error: safe.message) }
                throw safe
            }
            return ["opened": true, "connectionId": target.connectionId, "desktopId": selectedDesktopId]
        case .cancel: throw OwnerShellFailure.invalidRequest
        }
    }
    private func json<T: Encodable>(_ value: T) throws -> Any { try JSONSerialization.jsonObject(with: JSONEncoder().encode(value)) }
    static func failure(_ error: Error, mutation: Bool = false) -> OwnerShellFailure {
        if let error = error as? CredentialError {
            if error.status == errSecItemNotFound { return .authRequired }
            return .init("credential-unavailable", "此设备暂时无法读取连接凭据，请解锁设备后重试。")
        }
        return .recovering(Task.isCancelled ? CancellationError() : error, mutation: mutation)
    }
}
