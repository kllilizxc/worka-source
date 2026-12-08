import CoreGraphics
import CryptoKit
import Foundation
import ImageIO
import UniformTypeIdentifiers

public struct PinnedWidgetNoteTarget: Codable, Equatable, Hashable, Sendable {
    public let connectionId: String
    public let desktopId: String
    public let noteId: String
    public var pinnedAt: Double

    public init(connectionId: String, desktopId: String, noteId: String, pinnedAt: Double = Date().timeIntervalSince1970) {
        self.connectionId = connectionId
        self.desktopId = desktopId
        self.noteId = noteId
        self.pinnedAt = pinnedAt
    }

    public var entityIdentifier: String {
        "\(connectionId)\n\(desktopId)\n\(noteId)"
    }

    public init?(entityIdentifier: String) {
        let parts = entityIdentifier.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        guard parts.count == 3,
              let link = try? WidgetDeepLink(connectionId: parts[0], desktopId: parts[1], noteId: parts[2]) else {
            return nil
        }
        self.init(connectionId: link.connectionId, desktopId: link.desktopId, noteId: link.noteId)
    }
}

public struct StoredWidgetConnectionSummary: Codable, Equatable, Sendable {
    public let id: String
    public let name: String
    public let instanceId: String
    public var selectedDesktopId: String?
    public var updatedAt: Double

    public init(id: String, name: String, instanceId: String, selectedDesktopId: String? = nil, updatedAt: Double = Date().timeIntervalSince1970) {
        self.id = id
        self.name = name
        self.instanceId = instanceId
        self.selectedDesktopId = selectedDesktopId
        self.updatedAt = updatedAt
    }
}

public struct StoredWidgetPictureMeta: Codable, Equatable, Sendable {
    public let fileName: String
    public let width: Int
    public let height: Int
    public let bare: Bool
    public let capturedAt: Double
    public let fresh: Bool

    public init(fileName: String, width: Int, height: Int, bare: Bool, capturedAt: Double, fresh: Bool) {
        self.fileName = fileName
        self.width = width
        self.height = height
        self.bare = bare
        self.capturedAt = capturedAt
        self.fresh = fresh
    }
}

public struct StoredWidgetNoteRecord: Codable, Equatable, Sendable {
    public var version: Int = 1
    public let connectionId: String
    public var connectionName: String
    public let instanceId: String
    public var desktopId: String
    public var desktopName: String?
    public let noteId: String
    public var status: String
    public var revision: String?
    public var title: String
    public var subtitle: String?
    public var body: String?
    public var icon: WidgetNoteIcon?
    public var paletteId: String?
    public var color: String?
    public var kind: String?
    public var activity: String?
    public var updatedAt: Double?
    public var syncedAt: Double
    public var items: [WidgetNoteItem]
    public var lightPicture: StoredWidgetPictureMeta?
    public var darkPicture: StoredWidgetPictureMeta?
    public var smallLightPicture: StoredWidgetPictureMeta?
    public var smallDarkPicture: StoredWidgetPictureMeta?

    public init(
        version: Int = 1,
        connectionId: String,
        connectionName: String,
        instanceId: String,
        desktopId: String,
        desktopName: String? = nil,
        noteId: String,
        status: String,
        revision: String? = nil,
        title: String,
        subtitle: String? = nil,
        body: String? = nil,
        icon: WidgetNoteIcon? = nil,
        paletteId: String? = nil,
        color: String? = nil,
        kind: String? = nil,
        activity: String? = nil,
        updatedAt: Double? = nil,
        syncedAt: Double,
        items: [WidgetNoteItem] = [],
        lightPicture: StoredWidgetPictureMeta? = nil,
        darkPicture: StoredWidgetPictureMeta? = nil,
        smallLightPicture: StoredWidgetPictureMeta? = nil,
        smallDarkPicture: StoredWidgetPictureMeta? = nil
    ) {
        self.version = version
        self.connectionId = connectionId
        self.connectionName = connectionName
        self.instanceId = instanceId
        self.desktopId = desktopId
        self.desktopName = desktopName
        self.noteId = noteId
        self.status = status
        self.revision = revision
        self.title = title
        self.subtitle = subtitle
        self.body = body
        self.icon = icon
        self.paletteId = paletteId
        self.color = color
        self.kind = kind
        self.activity = activity
        self.updatedAt = updatedAt
        self.syncedAt = syncedAt
        self.items = items
        self.lightPicture = lightPicture
        self.darkPicture = darkPicture
        self.smallLightPicture = smallLightPicture
        self.smallDarkPicture = smallDarkPicture
    }
}

public struct StoredHomeWidgetMessage: Codable, Equatable, Sendable {
    public var version: Int = 1
    public let connectionId: String
    public let connectionName: String
    public let desktopId: String
    public let working: Bool
    public let reply: String?
    public let updatedAt: Double

    public init(
        version: Int = 1,
        connectionId: String,
        connectionName: String,
        desktopId: String,
        working: Bool,
        reply: String?,
        updatedAt: Double = Date().timeIntervalSince1970
    ) {
        self.version = version
        self.connectionId = connectionId
        self.connectionName = connectionName
        self.desktopId = desktopId
        self.working = working
        self.reply = reply
        self.updatedAt = updatedAt
    }
}

/// Shared App Group storage read by `WorkaWidgetExtension` and populated by `WorkaMobile`.
/// Downsamples compact snapshots via ImageIO before writing so WidgetKit stays well under its 30 MB memory limit.
public final class WidgetNoteStore: @unchecked Sendable {
    public static let maxThumbnailPixelSize = 960
    private static let maxPinnedTargets = 32

    private struct IndexPayload: Codable {
        var version: Int = 1
        var activeConnectionId: String?
        var connections: [StoredWidgetConnectionSummary] = []
        var pinned: [PinnedWidgetNoteTarget] = []
    }

    private struct CatalogPayload: Codable {
        var version: Int = 1
        var connectionId: String
        var connectionName: String
        var instanceId: String
        var updatedAt: Double
        var notes: [OwnerWidgetNoteEntry]
    }

    public let rootDirectory: URL?
    private let lock = NSLock()

    public init(rootDirectory: URL? = nil) {
        if let rootDirectory {
            self.rootDirectory = rootDirectory
        } else if let container = AppGroupContainer.containerURL() {
            self.rootDirectory = container.appendingPathComponent("WorkaWidgets", isDirectory: true)
        } else {
            self.rootDirectory = nil
        }
    }

    public var isAvailable: Bool { rootDirectory != nil }

    // MARK: - Catalog & Connection Management

    @discardableResult
    public func saveCatalog(
        _ catalog: OwnerWidgetNoteCatalog,
        connectionId: String,
        connectionName: String,
        selectedDesktopId: String?,
        isActiveConnection: Bool,
        now: Date = Date()
    ) -> Bool {
        guard let root = rootDirectory, validOwnerConnectionId(connectionId) else { return false }
        return lock.withLock {
            do {
                try ensureRootDirectory(root)
                let timestamp = now.timeIntervalSince1970
                var index = readIndexUnlocked(root)
                if isActiveConnection || index.activeConnectionId == nil {
                    index.activeConnectionId = connectionId
                }
                if let existingIdx = index.connections.firstIndex(where: { $0.id == connectionId }) {
                    let priorInstance = index.connections[existingIdx].instanceId
                    if priorInstance != catalog.instanceId {
                        try? FileManager.default.removeItem(at: connectionDir(root, connectionId: connectionId))
                    }
                    index.connections[existingIdx] = StoredWidgetConnectionSummary(
                        id: connectionId,
                        name: connectionName,
                        instanceId: catalog.instanceId,
                        selectedDesktopId: selectedDesktopId ?? index.connections[existingIdx].selectedDesktopId,
                        updatedAt: timestamp
                    )
                } else {
                    index.connections.append(StoredWidgetConnectionSummary(
                        id: connectionId,
                        name: connectionName,
                        instanceId: catalog.instanceId,
                        selectedDesktopId: selectedDesktopId,
                        updatedAt: timestamp
                    ))
                }
                try writeJSONUnlocked(index, to: indexURL(root))

                let connFolder = connectionDir(root, connectionId: connectionId)
                try FileManager.default.createDirectory(at: connFolder, withIntermediateDirectories: true)
                let payload = CatalogPayload(
                    connectionId: connectionId,
                    connectionName: connectionName,
                    instanceId: catalog.instanceId,
                    updatedAt: timestamp,
                    notes: catalog.notes
                )
                let url = catalogURL(root, connectionId: connectionId)
                if let previous = try? JSONDecoder().decode(CatalogPayload.self, from: Data(contentsOf: url)),
                   previous.notes == catalog.notes, previous.connectionName == connectionName {
                    return false
                }
                try writeJSONUnlocked(payload, to: url)
                return true
            } catch {
                return false
            }
        }
    }

    public func listCatalogNotes() -> [(connection: StoredWidgetConnectionSummary, notes: [OwnerWidgetNoteEntry])] {
        guard let root = rootDirectory else { return [] }
        return lock.withLock {
            let index = readIndexUnlocked(root)
            let orderedConnections = index.connections.sorted { lhs, rhs in
                if lhs.id == index.activeConnectionId { return true }
                if rhs.id == index.activeConnectionId { return false }
                return lhs.updatedAt > rhs.updatedAt
            }
            var result: [(StoredWidgetConnectionSummary, [OwnerWidgetNoteEntry])] = []
            for conn in orderedConnections {
                let url = catalogURL(root, connectionId: conn.id)
                guard let data = try? Data(contentsOf: url),
                      let payload = try? JSONDecoder().decode(CatalogPayload.self, from: data),
                      payload.instanceId == conn.instanceId else { continue }
                result.append((conn, payload.notes))
            }
            return result
        }
    }

    public func defaultTarget() -> PinnedWidgetNoteTarget? {
        let catalogs = listCatalogNotes()
        guard let firstGroup = catalogs.first(where: { !$0.notes.isEmpty }) else { return nil }
        let preferredDesktop = firstGroup.connection.selectedDesktopId
        let note = firstGroup.notes.first(where: { $0.desktopId == preferredDesktop }) ?? firstGroup.notes[0]
        return PinnedWidgetNoteTarget(
            connectionId: firstGroup.connection.id,
            desktopId: note.desktopId,
            noteId: note.id
        )
    }

    // MARK: - Pinned Targets Tracking

    public func recordPinnedTarget(_ target: PinnedWidgetNoteTarget, now: Date = Date()) {
        guard let root = rootDirectory,
              (try? WidgetDeepLink(connectionId: target.connectionId, desktopId: target.desktopId, noteId: target.noteId)) != nil else {
            return
        }
        lock.withLock {
            do {
                try ensureRootDirectory(root)
                var index = readIndexUnlocked(root)
                let timestamp = now.timeIntervalSince1970
                if let idx = index.pinned.firstIndex(where: {
                    $0.connectionId == target.connectionId && $0.noteId == target.noteId
                }) {
                    if abs(index.pinned[idx].pinnedAt - timestamp) < 60, index.pinned[idx].desktopId == target.desktopId {
                        return
                    }
                    index.pinned[idx] = PinnedWidgetNoteTarget(
                        connectionId: target.connectionId,
                        desktopId: target.desktopId,
                        noteId: target.noteId,
                        pinnedAt: timestamp
                    )
                } else {
                    index.pinned.append(PinnedWidgetNoteTarget(
                        connectionId: target.connectionId,
                        desktopId: target.desktopId,
                        noteId: target.noteId,
                        pinnedAt: timestamp
                    ))
                }
                if index.pinned.count > Self.maxPinnedTargets {
                    index.pinned.sort { $0.pinnedAt > $1.pinnedAt }
                    index.pinned = Array(index.pinned.prefix(Self.maxPinnedTargets))
                }
                try writeJSONUnlocked(index, to: indexURL(root))
            } catch {}
        }
    }

    public func pinnedTargets(for connectionId: String? = nil) -> [PinnedWidgetNoteTarget] {
        guard let root = rootDirectory else { return [] }
        return lock.withLock {
            let all = readIndexUnlocked(root).pinned
            guard let connectionId else { return all }
            return all.filter { $0.connectionId == connectionId }
        }
    }

    // MARK: - Snapshot Read / Write / Downsample

    public func knownRevision(connectionId: String, noteId: String) -> String? {
        guard let record = readNoteSnapshot(connectionId: connectionId, noteId: noteId),
              record.status == "ok" else { return nil }
        return record.revision
    }

    /// Saves a validated snapshot. Returns `true` when visible widget state changed and timelines should reload.
    @discardableResult
    public func saveNoteSnapshot(
        _ snapshot: OwnerNoteWidgetSnapshot,
        connectionId: String,
        connectionName: String,
        now: Date = Date()
    ) -> Bool {
        guard let root = rootDirectory, validOwnerConnectionId(connectionId), validWidgetNoteId(snapshot.noteId) else {
            return false
        }
        return lock.withLock {
            do {
                try ensureRootDirectory(root)
                let notesFolder = notesDir(root, connectionId: connectionId)
                try FileManager.default.createDirectory(at: notesFolder, withIntermediateDirectories: true)
                let key = Self.noteHash(snapshot.noteId)
                let recordURL = notesFolder.appendingPathComponent("\(key).json")
                let existing = (try? Data(contentsOf: recordURL)).flatMap { try? JSONDecoder().decode(StoredWidgetNoteRecord.self, from: $0) }

                if snapshot.status == "unavailable" {
                    if existing?.status == "unavailable" { return false }
                    removePicturesUnlocked(in: notesFolder, key: key)
                    let tomb = StoredWidgetNoteRecord(
                        connectionId: connectionId,
                        connectionName: connectionName,
                        instanceId: snapshot.instanceId,
                        desktopId: snapshot.desktopId,
                        desktopName: snapshot.desktopName,
                        noteId: snapshot.noteId,
                        status: "unavailable",
                        revision: nil,
                        title: existing?.title ?? "便笺已归档或移除",
                        paletteId: existing?.paletteId,
                        color: existing?.color,
                        syncedAt: now.timeIntervalSince1970,
                        items: []
                    )
                    try writeJSONUnlocked(tomb, to: recordURL)
                    return true
                }

                if snapshot.unchanged == true {
                    if let existing, existing.revision == snapshot.revision { return false }
                    return false
                }

                if let existing, existing.status == "ok", existing.revision == snapshot.revision, existing.connectionName == connectionName {
                    return false
                }

                let lightFile = "\(key)-light.png"
                let darkFile = "\(key)-dark.png"
                let smallLightFile = "\(key)-small-light.png"
                let smallDarkFile = "\(key)-small-dark.png"
                let savedLight = saveDownsampledPictureUnlocked(snapshot.pictures?.light, to: notesFolder.appendingPathComponent(lightFile), fileName: lightFile)
                let savedDark = saveDownsampledPictureUnlocked(snapshot.pictures?.dark, to: notesFolder.appendingPathComponent(darkFile), fileName: darkFile)
                let savedSmallLight = saveDownsampledPictureUnlocked(snapshot.pictures?.smallLight, to: notesFolder.appendingPathComponent(smallLightFile), fileName: smallLightFile)
                let savedSmallDark = saveDownsampledPictureUnlocked(snapshot.pictures?.smallDark, to: notesFolder.appendingPathComponent(smallDarkFile), fileName: smallDarkFile)

                let record = StoredWidgetNoteRecord(
                    connectionId: connectionId,
                    connectionName: connectionName,
                    instanceId: snapshot.instanceId,
                    desktopId: snapshot.desktopId,
                    desktopName: snapshot.desktopName,
                    noteId: snapshot.noteId,
                    status: "ok",
                    revision: snapshot.revision,
                    title: snapshot.title ?? existing?.title ?? "便笺",
                    subtitle: snapshot.subtitle,
                    body: snapshot.body,
                    icon: snapshot.icon,
                    paletteId: snapshot.paletteId,
                    color: snapshot.color,
                    kind: snapshot.kind,
                    activity: snapshot.activity,
                    updatedAt: snapshot.updatedAt,
                    syncedAt: now.timeIntervalSince1970,
                    items: snapshot.items ?? [],
                    lightPicture: savedLight,
                    darkPicture: savedDark,
                    smallLightPicture: savedSmallLight,
                    smallDarkPicture: savedSmallDark
                )
                try writeJSONUnlocked(record, to: recordURL)
                return true
            } catch {
                return false
            }
        }
    }

    public func readNoteSnapshot(connectionId: String, noteId: String) -> StoredWidgetNoteRecord? {
        guard let root = rootDirectory, validOwnerConnectionId(connectionId), validWidgetNoteId(noteId) else {
            return nil
        }
        return lock.withLock {
            let key = Self.noteHash(noteId)
            let url = notesDir(root, connectionId: connectionId).appendingPathComponent("\(key).json")
            guard let data = try? Data(contentsOf: url),
                  let record = try? JSONDecoder().decode(StoredWidgetNoteRecord.self, from: data),
                  record.version == 1 else {
                return nil
            }
            return record
        }
    }

    /// Synthesizes a lightweight fallback record from the cached catalog if a newly chosen note hasn't fetched its full snapshot yet.
    public func readNoteOrCatalogFallback(connectionId: String, desktopId: String, noteId: String) -> StoredWidgetNoteRecord? {
        if let full = readNoteSnapshot(connectionId: connectionId, noteId: noteId) {
            return full
        }
        let groups = listCatalogNotes()
        guard let group = groups.first(where: { $0.connection.id == connectionId }),
              let entry = group.notes.first(where: { $0.id == noteId }) else {
            return nil
        }
        return StoredWidgetNoteRecord(
            connectionId: connectionId,
            connectionName: group.connection.name,
            instanceId: group.connection.instanceId,
            desktopId: entry.desktopId.isEmpty ? desktopId : entry.desktopId,
            desktopName: entry.desktopName,
            noteId: entry.id,
            status: "ok",
            revision: nil,
            title: entry.title,
            subtitle: entry.subtitle,
            icon: entry.icon,
            paletteId: entry.paletteId,
            color: entry.color,
            kind: entry.kind,
            activity: entry.activity,
            updatedAt: entry.updatedAt,
            syncedAt: group.connection.updatedAt,
            items: []
        )
    }

    public func pictureFileURL(connectionId: String, fileName: String) -> URL? {
        guard let root = rootDirectory,
              validOwnerConnectionId(connectionId),
              !fileName.isEmpty,
              !fileName.contains("/"), !fileName.contains("\\"), !fileName.contains(".."),
              fileName.hasSuffix(".png") else {
            return nil
        }
        let url = notesDir(root, connectionId: connectionId).appendingPathComponent(fileName)
        return FileManager.default.fileExists(atPath: url.path) ? url : nil
    }

    // MARK: - Home Latest Message

    @discardableResult
    public func saveHomeMessage(
        connectionId: String,
        connectionName: String,
        desktopId: String,
        mascot: MiniWindowMascot,
        now: Date = Date()
    ) -> Bool {
        guard let root = rootDirectory,
              validOwnerConnectionId(connectionId),
              validOwnerDesktopText(desktopId) else {
            return false
        }
        return lock.withLock {
            do {
                try ensureRootDirectory(root)
                let url = homeMessageURL(root)
                let existing = readHomeMessageUnlocked(root)
                let trimmedReply: String? = mascot.reply.flatMap { raw in
                    let cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                    return cleaned.isEmpty ? nil : cleaned
                }
                let effectiveReply: String?
                if let trimmedReply {
                    effectiveReply = trimmedReply
                } else if mascot.working,
                          let existing,
                          existing.connectionId == connectionId,
                          existing.desktopId == desktopId {
                    effectiveReply = existing.reply
                } else {
                    effectiveReply = nil
                }
                let next = StoredHomeWidgetMessage(
                    connectionId: connectionId,
                    connectionName: connectionName,
                    desktopId: desktopId,
                    working: mascot.working,
                    reply: effectiveReply,
                    updatedAt: now.timeIntervalSince1970
                )
                if let existing,
                   existing.connectionId == next.connectionId,
                   existing.connectionName == next.connectionName,
                   existing.desktopId == next.desktopId,
                   existing.working == next.working,
                   existing.reply == next.reply {
                    return false
                }
                try writeJSONUnlocked(next, to: url)
                return true
            } catch {
                return false
            }
        }
    }

    public func readHomeMessage() -> StoredHomeWidgetMessage? {
        guard let root = rootDirectory else { return nil }
        return lock.withLock {
            readHomeMessageUnlocked(root)
        }
    }

    // MARK: - Revocation Cleanup

    @discardableResult
    public func revokeConnection(_ connectionId: String) -> Bool {
        guard let root = rootDirectory, validOwnerConnectionId(connectionId) else { return false }
        return lock.withLock {
            var changed = false
            if let currentHome = readHomeMessageUnlocked(root), currentHome.connectionId == connectionId {
                try? FileManager.default.removeItem(at: homeMessageURL(root))
                changed = true
            }
            let folder = connectionDir(root, connectionId: connectionId)
            if FileManager.default.fileExists(atPath: folder.path) {
                try? FileManager.default.removeItem(at: folder)
                changed = true
            }
            var index = readIndexUnlocked(root)
            let beforeConn = index.connections.count
            let beforePinned = index.pinned.count
            index.connections.removeAll { $0.id == connectionId }
            index.pinned.removeAll { $0.connectionId == connectionId }
            if index.activeConnectionId == connectionId {
                index.activeConnectionId = index.connections.first?.id
                changed = true
            }
            if index.connections.count != beforeConn || index.pinned.count != beforePinned {
                changed = true
            }
            if changed {
                try? writeJSONUnlocked(index, to: indexURL(root))
            }
            return changed
        }
    }

    // MARK: - ImageIO Downsampling & Private File Helpers

    public static func downsampleImageToPNG(_ rawData: Data, maxPixelSize: Int = maxThumbnailPixelSize) -> (data: Data, width: Int, height: Int)? {
        let sourceOptions: [CFString: Any] = [kCGImageSourceShouldCache: false]
        guard let source = CGImageSourceCreateWithData(rawData as CFData, sourceOptions as CFDictionary) else {
            return nil
        }
        let thumbOptions: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: max(64, maxPixelSize),
        ]
        guard let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, thumbOptions as CFDictionary) else {
            return nil
        }
        let output = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(output, UTType.png.identifier as CFString, 1, nil) else {
            return nil
        }
        CGImageDestinationAddImage(destination, cgImage, nil)
        guard CGImageDestinationFinalize(destination) else {
            return nil
        }
        return (output as Data, cgImage.width, cgImage.height)
    }

    private func saveDownsampledPictureUnlocked(
        _ payload: WidgetPicturePayload?,
        to destinationURL: URL,
        fileName: String
    ) -> StoredWidgetPictureMeta? {
        guard let payload, let rawBytes = Data(base64Encoded: payload.imageBase64),
              let converted = Self.downsampleImageToPNG(rawBytes) else {
            try? FileManager.default.removeItem(at: destinationURL)
            return nil
        }
        do {
            try writeDataUnlocked(converted.data, to: destinationURL)
            return StoredWidgetPictureMeta(
                fileName: fileName,
                width: converted.width,
                height: converted.height,
                bare: payload.bare,
                capturedAt: payload.capturedAt,
                fresh: payload.fresh
            )
        } catch {
            try? FileManager.default.removeItem(at: destinationURL)
            return nil
        }
    }

    private func removePicturesUnlocked(in folder: URL, key: String) {
        try? FileManager.default.removeItem(at: folder.appendingPathComponent("\(key)-light.png"))
        try? FileManager.default.removeItem(at: folder.appendingPathComponent("\(key)-dark.png"))
        try? FileManager.default.removeItem(at: folder.appendingPathComponent("\(key)-small-light.png"))
        try? FileManager.default.removeItem(at: folder.appendingPathComponent("\(key)-small-dark.png"))
    }

    private static func noteHash(_ noteId: String) -> String {
        SHA256.hash(data: Data(noteId.utf8)).prefix(20).map { String(format: "%02x", $0) }.joined()
    }

    private static func connectionFolderName(_ connectionId: String) -> String {
        SHA256.hash(data: Data(connectionId.utf8)).prefix(16).map { String(format: "%02x", $0) }.joined()
    }

    private func ensureRootDirectory(_ root: URL) throws {
        var isDir: ObjCBool = false
        if !FileManager.default.fileExists(atPath: root.path, isDirectory: &isDir) {
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            var mutableRoot = root
            try? mutableRoot.setResourceValues(values)
        }
    }

    private func indexURL(_ root: URL) -> URL {
        root.appendingPathComponent("index.json")
    }

    private func homeMessageURL(_ root: URL) -> URL {
        root.appendingPathComponent("home-message.json")
    }

    private func readHomeMessageUnlocked(_ root: URL) -> StoredHomeWidgetMessage? {
        guard let data = try? Data(contentsOf: homeMessageURL(root)),
              let decoded = try? JSONDecoder().decode(StoredHomeWidgetMessage.self, from: data),
              decoded.version == 1 else {
            return nil
        }
        return decoded
    }

    private func connectionDir(_ root: URL, connectionId: String) -> URL {
        root.appendingPathComponent("connections", isDirectory: true)
            .appendingPathComponent(Self.connectionFolderName(connectionId), isDirectory: true)
    }

    private func catalogURL(_ root: URL, connectionId: String) -> URL {
        connectionDir(root, connectionId: connectionId).appendingPathComponent("catalog.json")
    }

    private func notesDir(_ root: URL, connectionId: String) -> URL {
        connectionDir(root, connectionId: connectionId).appendingPathComponent("notes", isDirectory: true)
    }

    private func readIndexUnlocked(_ root: URL) -> IndexPayload {
        guard let data = try? Data(contentsOf: indexURL(root)),
              let decoded = try? JSONDecoder().decode(IndexPayload.self, from: data),
              decoded.version == 1 else {
            return IndexPayload()
        }
        return decoded
    }

    private func writeJSONUnlocked<T: Encodable>(_ value: T, to url: URL) throws {
        let data = try JSONEncoder().encode(value)
        try writeDataUnlocked(data, to: url)
    }

    private func writeDataUnlocked(_ data: Data, to url: URL) throws {
        #if os(iOS)
        try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        #else
        try data.write(to: url, options: [.atomic])
        #endif
    }
}
