import Foundation
import CryptoKit
import WorkaMobileCore

/// All cache policy lives in TypeScript. Native owns durable byte storage and
/// pins each bridge to the verified main document's connection identity.
@MainActor
final class NativeWorkingSet {
    private struct SavedContext: Codable { let connectionId: String; let context: WorkbenchRecoveryContext }
    private var storage: WorkingSetStorage?
    private var revokedOwners = Set<String>()
    private var root: URL {
        get throws {
            let directory = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
                .appendingPathComponent("workbench-working-set", isDirectory: true)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
            return directory
        }
    }
    private func contextFile(_ connection: OwnerConnection) throws -> URL {
        let key = SHA256.hash(data: Data(connection.id.utf8)).map { String(format: "%02x", $0) }.joined()
        return try root.appendingPathComponent(key + ".json")
    }
    func context(for connection: OwnerConnection) throws -> WorkbenchRecoveryContext? {
        let path = try contextFile(connection)
        guard FileManager.default.fileExists(atPath: path.path) else { return nil }
        let data = try Data(contentsOf: path)
        guard data.count <= 8192 else { throw OwnerShellFailure.identityChanged }
        let saved = try JSONDecoder().decode(SavedContext.self, from: data)
        guard saved.connectionId == connection.id else { throw OwnerShellFailure.identityChanged }
        return try saved.context.validated(connection: connection)
    }
    func save(_ value: WorkbenchRecoveryContext, connection: OwnerConnection, verifiedOnline: Bool = false) throws {
        var context = try value.validated(connection: connection)
        context.connectionId = connection.id
        let owner = try context.identity.owner
        guard verifiedOnline || !revokedOwners.contains(owner) else { throw OwnerShellFailure.authRequired }
        if let previous = try? self.context(for: connection), previous.identity != context.identity {
            // Never let a changed account fall back to the previous account's
            // offline display on the next launch. Its drafts remain isolated.
            try? FileManager.default.removeItem(at: contextFile(connection))
            throw OwnerShellFailure.identityChanged
        }
        try JSONEncoder().encode(SavedContext(connectionId: connection.id, context: context))
            .write(to: contextFile(connection), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        if verifiedOnline { revokedOwners.remove(owner) }
    }
    func perform(_ data: Data, identity: WorkbenchContentIdentity) async throws -> Data {
        let owner = try identity.owner
        guard !revokedOwners.contains(owner) else { throw OwnerShellFailure.authRequired }
        if storage == nil { storage = try WorkingSetStorage(path: root.appendingPathComponent("content.sqlite").path) }
        return try await storage!.perform(data, owner: owner)
    }
    func revoke(_ connection: OwnerConnection) async {
        let context = try? context(for: connection)
        if let path = try? contextFile(connection) { try? FileManager.default.removeItem(at: path) }
        guard let context else { return }
        if let owner = try? context.identity.owner { revokedOwners.insert(owner) }
        if storage == nil { storage = try? WorkingSetStorage(path: root.appendingPathComponent("content.sqlite").path) }
        if let owner = try? context.identity.owner { try? await storage?.clearContent(owner: owner) }
    }
}
