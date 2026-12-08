import Foundation

/// Only directory metadata crosses the owner boundary; no note content is
/// synchronized and no credential/origin is returned to JavaScript.
public struct OwnerDesktopEntry: Codable, Sendable {
    public let id: String
    public let name: String
    public let archived: Bool
}

public struct OwnerDesktopCatalog: Codable, Sendable {
    public let desktopProtocolVersion: Int
    public let instanceId: String
    public let desktops: [OwnerDesktopEntry]

    public func validated(expectedInstanceId: String) throws -> Self {
        guard desktopProtocolVersion == 1 else { throw MobileClientError.protocolMismatch }
        guard validOwnerDesktopText(expectedInstanceId), instanceId == expectedInstanceId,
              desktops.allSatisfy({ validOwnerDesktopText($0.id) && validOwnerDesktopText($0.name) }),
              Set(desktops.map(\.id)).count == desktops.count else { throw MobileClientError.invalidResponse }
        return self
    }
}

public struct OwnerDesktopCreated: Codable, Sendable {
    public let desktopProtocolVersion: Int
    public let instanceId: String
    public let desktopId: String

    public func validated(expectedInstanceId: String) throws -> Self {
        guard desktopProtocolVersion == 1 else { throw MobileClientError.protocolMismatch }
        guard validOwnerDesktopText(expectedInstanceId), instanceId == expectedInstanceId,
              validOwnerDesktopText(desktopId) else { throw MobileClientError.invalidResponse }
        return self
    }
}

func validOwnerDesktopText(_ value: String) -> Bool { !value.isEmpty && value.utf16.count <= 1024 }

/// Shares in-flight catalog checks per connection while keeping each caller's
/// task cancellation independent. Explicit invalidation retires pre-admission checks.
@MainActor
public final class OwnerCatalogChecks {
    public struct Context: Sendable {
        public let isCurrent: @MainActor @Sendable () -> Bool
        public let isInvalidated: @MainActor @Sendable () -> Bool
    }
    @MainActor
    private final class Entry {
        let id = UUID()
        var waiters: [UUID: CheckedContinuation<OwnerDesktopCatalog, Error>] = [:]
        var task: Task<Void, Never>?
        var active = true
        var invalidated = false
    }
    private var entries: [String: Entry] = [:]
    public init() {}
    public func hasActive(_ id: String) -> Bool { entries[id] != nil }
    public func invalidate(_ id: String) {
        guard let entry = entries.removeValue(forKey: id) else { return }
        entry.active = false
        entry.invalidated = true
        invalidatedEntries.insert(entry.id)
        entry.task?.cancel()
        let waiters = entry.waiters.values
        entry.waiters.removeAll()
        for waiter in waiters { waiter.resume(throwing: OwnerShellFailure.cancelled) }
    }
    private func settle(_ id: String, entryId: UUID, result: Result<OwnerDesktopCatalog, Error>) {
        invalidatedEntries.remove(entryId)
        guard let entry = entries[id], entry.id == entryId, entry.active else { return }
        entry.active = false
        entries.removeValue(forKey: id)
        let waiters = entry.waiters.values
        entry.waiters.removeAll()
        for waiter in waiters { waiter.resume(with: result) }
    }
    private func cancelWaiter(_ id: String, entryId: UUID, waiterId: UUID) {
        guard let entry = entries[id], entry.id == entryId,
              let continuation = entry.waiters.removeValue(forKey: waiterId) else { return }
        continuation.resume(throwing: OwnerShellFailure.cancelled)
        if entry.waiters.isEmpty, entry.active {
            entry.active = false
            entries.removeValue(forKey: id)
            entry.task?.cancel()
        }
    }
    public func run(
        _ id: String,
        background: Bool = false,
        load: @MainActor @escaping (Context) async throws -> OwnerDesktopCatalog
    ) async throws -> OwnerDesktopCatalog {
        if Task.isCancelled { throw OwnerShellFailure.cancelled }
        if background && entries[id] != nil { throw OwnerShellFailure.cancelled }
        let entry: Entry
        let created: Bool
        if let existing = entries[id] {
            entry = existing
            created = false
        } else {
            let fresh = Entry()
            entries[id] = fresh
            entry = fresh
            created = true
        }
        let entryId = entry.id
        let waiterId = UUID()
        return try await withTaskCancellationHandler {
            try Task.checkCancellation()
            return try await withCheckedThrowingContinuation { continuation in
                guard let current = self.entries[id], current.id == entryId, current.active else {
                    continuation.resume(throwing: OwnerShellFailure.cancelled)
                    return
                }
                if Task.isCancelled {
                    if created && current.waiters.isEmpty {
                        current.active = false
                        self.entries.removeValue(forKey: id)
                    }
                    continuation.resume(throwing: OwnerShellFailure.cancelled)
                    return
                }
                current.waiters[waiterId] = continuation
                if created {
                    let context = Context(
                        isCurrent: { [weak self] in
                            guard let live = self?.entries[id], live.id == entryId else { return false }
                            return !live.invalidated && live.active
                        },
                        isInvalidated: { [weak self] in
                            guard let live = self?.entries[id], live.id == entryId else { return self?.invalidatedEntries.contains(entryId) == true }
                            return live.invalidated
                        }
                    )
                    current.task = Task { @MainActor [weak self] in
                        let result: Result<OwnerDesktopCatalog, Error>
                        do {
                            result = .success(try await load(context))
                        } catch {
                            result = .failure(error)
                        }
                        self?.settle(id, entryId: entryId, result: result)
                    }
                }
            }
        } onCancel: { [weak self] in
            Task { @MainActor in
                self?.cancelWaiter(id, entryId: entryId, waiterId: waiterId)
            }
        }
    }
    private var invalidatedEntries: Set<UUID> = []
}
