import Foundation

public func validWidgetNoteId(_ value: String) -> Bool {
    !value.isEmpty && value.utf16.count <= 256 && !value.unicodeScalars.contains { $0.value < 0x20 || $0.value == 0x7f }
}

/// Resolves the shared App Group container across Xcode builds, simulator test
/// bundles, and SideStore / AltStore personal-team re-signing (`ALTAppGroups`).
public enum AppGroupContainer {
    public static let defaultGroup = "group.dev.worka.mobile"
    private static let widgetSuffix = ".widget"
    private static let widgetInfix = ".widget."

    private static func validGroup(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              trimmed.hasPrefix("group."), trimmed.count > 6, !trimmed.contains("$(") else {
            return nil
        }
        return trimmed
    }

    private static func derivedGroup(from bundleIdentifier: String?) -> String? {
        guard var bundleId = bundleIdentifier?.trimmingCharacters(in: .whitespacesAndNewlines),
              !bundleId.isEmpty else {
            return nil
        }
        if bundleId.hasSuffix(widgetSuffix) {
            bundleId = String(bundleId.dropLast(widgetSuffix.count))
        } else if let range = bundleId.range(of: widgetInfix, options: .backwards) {
            bundleId.replaceSubrange(range, with: ".")
        }
        guard !bundleId.isEmpty else { return nil }
        return "group." + bundleId
    }

    private static func hostAppBundle(for bundle: Bundle) -> Bundle? {
        let url = bundle.bundleURL
        guard url.pathExtension == "appex",
              url.deletingLastPathComponent().lastPathComponent == "PlugIns" else {
            return nil
        }
        let hostURL = url.deletingLastPathComponent().deletingLastPathComponent()
        return Bundle(url: hostURL)
    }

    public static func candidateIdentifiers(
        infoDictionary: [String: Any]? = Bundle.main.infoDictionary,
        bundleIdentifier: String? = Bundle.main.bundleIdentifier,
        hostInfoDictionary: [String: Any]? = nil,
        hostBundleIdentifier: String? = nil
    ) -> [String] {
        let altGroups = ((infoDictionary?["ALTAppGroups"] as? [String] ?? [])
            + (hostInfoDictionary?["ALTAppGroups"] as? [String] ?? []))
            .compactMap(validGroup)
        let configuredGroups = [
            validGroup(infoDictionary?["WorkaAppGroup"] as? String),
            validGroup(hostInfoDictionary?["WorkaAppGroup"] as? String),
        ].compactMap { $0 }
        let derivedGroups = [
            derivedGroup(from: bundleIdentifier),
            derivedGroup(from: hostBundleIdentifier),
        ].compactMap { $0 }

        func isShadowedBySuffixedBundle(_ group: String) -> Bool {
            let prefix = group + "."
            return derivedGroups.contains { $0.hasPrefix(prefix) }
        }

        let ordered = altGroups.filter { !isShadowedBySuffixedBundle($0) }
            + configuredGroups.filter { !isShadowedBySuffixedBundle($0) }
            + derivedGroups
            + altGroups.filter(isShadowedBySuffixedBundle)
            + configuredGroups.filter(isShadowedBySuffixedBundle)
            + [defaultGroup]

        var seen: Set<String> = []
        return ordered.filter { seen.insert($0).inserted }
    }

    public static func resolveIdentifier(
        infoDictionary: [String: Any]? = Bundle.main.infoDictionary,
        bundleIdentifier: String? = Bundle.main.bundleIdentifier,
        hostInfoDictionary: [String: Any]? = nil,
        hostBundleIdentifier: String? = nil
    ) -> String {
        candidateIdentifiers(
            infoDictionary: infoDictionary,
            bundleIdentifier: bundleIdentifier,
            hostInfoDictionary: hostInfoDictionary,
            hostBundleIdentifier: hostBundleIdentifier
        ).first ?? defaultGroup
    }

    public static func containerURL(
        fileManager: FileManager = .default,
        bundle: Bundle = .main
    ) -> URL? {
        let host = hostAppBundle(for: bundle)
        return containerURL(
            infoDictionary: bundle.infoDictionary,
            bundleIdentifier: bundle.bundleIdentifier,
            hostInfoDictionary: host?.infoDictionary,
            hostBundleIdentifier: host?.bundleIdentifier,
            lookup: { fileManager.containerURL(forSecurityApplicationGroupIdentifier: $0) }
        )
    }

    public static func containerURL(
        infoDictionary: [String: Any]?,
        bundleIdentifier: String?,
        hostInfoDictionary: [String: Any]? = nil,
        hostBundleIdentifier: String? = nil,
        lookup: (String) -> URL?
    ) -> URL? {
        for groupId in candidateIdentifiers(
            infoDictionary: infoDictionary,
            bundleIdentifier: bundleIdentifier,
            hostInfoDictionary: hostInfoDictionary,
            hostBundleIdentifier: hostBundleIdentifier
        ) {
            if let url = lookup(groupId) {
                return url
            }
        }
        return nil
    }
}

public struct WidgetNoteIcon: Codable, Equatable, Sendable {
    public let type: String
    public let value: String?
    public let base64: String?
    public let monochrome: Bool?

    public init(type: String, value: String? = nil, base64: String? = nil, monochrome: Bool? = nil) {
        self.type = type
        self.value = value
        self.base64 = base64
        self.monochrome = monochrome
    }

    public func validated() throws -> Self {
        switch type {
        case "emoji":
            guard let value, !value.isEmpty, value.utf16.count <= 32, base64 == nil else {
                throw MobileClientError.invalidResponse
            }
            return self
        case "png":
            guard let base64, !base64.isEmpty, base64.utf8.count <= 65536,
                  Data(base64Encoded: base64) != nil else {
                throw MobileClientError.invalidResponse
            }
            return self
        default:
            throw MobileClientError.invalidResponse
        }
    }
}

public struct WidgetNoteItem: Codable, Equatable, Sendable {
    public let title: String
    public let subtitle: String?
    public let done: Bool?
    public let badge: String?

    public init(title: String, subtitle: String? = nil, done: Bool? = nil, badge: String? = nil) {
        self.title = title
        self.subtitle = subtitle
        self.done = done
        self.badge = badge
    }

    public func validated() throws -> Self {
        guard !title.isEmpty, title.utf16.count <= 240,
              subtitle.map({ !$0.isEmpty && $0.utf16.count <= 160 }) ?? true,
              badge.map({ !$0.isEmpty && $0.utf16.count <= 40 }) ?? true else {
            throw MobileClientError.invalidResponse
        }
        return self
    }
}

public struct WidgetPicturePayload: Codable, Equatable, Sendable {
    public let mime: String
    public let imageBase64: String
    public let width: Int
    public let height: Int
    public let bare: Bool
    public let capturedAt: Double
    public let fresh: Bool

    public init(mime: String, imageBase64: String, width: Int, height: Int, bare: Bool, capturedAt: Double, fresh: Bool) {
        self.mime = mime
        self.imageBase64 = imageBase64
        self.width = width
        self.height = height
        self.bare = bare
        self.capturedAt = capturedAt
        self.fresh = fresh
    }

    public func validated() throws -> Self {
        guard ["image/png", "image/webp"].contains(mime),
              !imageBase64.isEmpty, imageBase64.utf8.count <= 262144,
              width > 0, width <= 4096, height > 0, height <= 4096,
              capturedAt.isFinite, capturedAt >= 0 else {
            throw MobileClientError.invalidResponse
        }
        return self
    }
}

public struct WidgetPicturesPayload: Codable, Equatable, Sendable {
    public let light: WidgetPicturePayload?
    public let dark: WidgetPicturePayload?
    public let smallLight: WidgetPicturePayload?
    public let smallDark: WidgetPicturePayload?

    public init(
        light: WidgetPicturePayload? = nil,
        dark: WidgetPicturePayload? = nil,
        smallLight: WidgetPicturePayload? = nil,
        smallDark: WidgetPicturePayload? = nil
    ) {
        self.light = light
        self.dark = dark
        self.smallLight = smallLight
        self.smallDark = smallDark
    }

    public func validated() throws -> Self {
        _ = try light?.validated()
        _ = try dark?.validated()
        _ = try smallLight?.validated()
        _ = try smallDark?.validated()
        return self
    }
}

public struct OwnerWidgetNoteEntry: Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let desktopId: String
    public let desktopName: String
    public let title: String
    public let subtitle: String?
    public let icon: WidgetNoteIcon?
    public let paletteId: String?
    public let color: String?
    public let kind: String?
    public let activity: String?
    public let updatedAt: Double?

    public init(
        id: String,
        desktopId: String,
        desktopName: String,
        title: String,
        subtitle: String? = nil,
        icon: WidgetNoteIcon? = nil,
        paletteId: String? = nil,
        color: String? = nil,
        kind: String? = nil,
        activity: String? = nil,
        updatedAt: Double? = nil
    ) {
        self.id = id
        self.desktopId = desktopId
        self.desktopName = desktopName
        self.title = title
        self.subtitle = subtitle
        self.icon = icon
        self.paletteId = paletteId
        self.color = color
        self.kind = kind
        self.activity = activity
        self.updatedAt = updatedAt
    }

    public func validated() throws -> Self {
        guard validWidgetNoteId(id),
              validOwnerDesktopText(desktopId),
              validOwnerDesktopText(desktopName),
              !title.isEmpty, title.utf16.count <= 300,
              subtitle.map({ $0.utf16.count <= 240 }) ?? true,
              paletteId.map({ $0.utf16.count <= 32 }) ?? true,
              color.map({ $0.utf16.count <= 64 }) ?? true,
              kind.map({ ["content", "view", "code"].contains($0) }) ?? true,
              activity.map({ $0.utf16.count <= 32 }) ?? true,
              updatedAt.map({ $0.isFinite && $0 >= 0 }) ?? true else {
            throw MobileClientError.invalidResponse
        }
        _ = try icon?.validated()
        return self
    }
}

public struct OwnerWidgetNoteCatalog: Codable, Equatable, Sendable {
    public let desktopProtocolVersion: Int
    public let instanceId: String
    public let notes: [OwnerWidgetNoteEntry]

    public func validated(expectedInstanceId: String) throws -> Self {
        guard desktopProtocolVersion == 1 else { throw MobileClientError.protocolMismatch }
        guard validOwnerDesktopText(expectedInstanceId), instanceId == expectedInstanceId,
              notes.count <= 256 else { throw MobileClientError.invalidResponse }
        for note in notes { _ = try note.validated() }
        return self
    }
}

public struct OwnerNoteWidgetSnapshot: Codable, Equatable, Sendable {
    public let desktopProtocolVersion: Int
    public let instanceId: String
    public let desktopId: String
    public let desktopName: String?
    public let noteId: String
    public let status: String
    public let unchanged: Bool?
    public let revision: String?
    public let title: String?
    public let subtitle: String?
    public let body: String?
    public let icon: WidgetNoteIcon?
    public let paletteId: String?
    public let color: String?
    public let kind: String?
    public let activity: String?
    public let updatedAt: Double?
    public let items: [WidgetNoteItem]?
    public let pictures: WidgetPicturesPayload?

    public func validated(expectedInstanceId: String, expectedNoteId: String) throws -> Self {
        guard desktopProtocolVersion == 1 else { throw MobileClientError.protocolMismatch }
        guard validOwnerDesktopText(expectedInstanceId), instanceId == expectedInstanceId,
              validWidgetNoteId(expectedNoteId), noteId == expectedNoteId,
              validOwnerDesktopText(desktopId),
              ["ok", "unavailable"].contains(status) else {
            throw MobileClientError.invalidResponse
        }
        if status == "unavailable" { return self }
        guard let revision, !revision.isEmpty, revision.utf8.count <= 128 else {
            throw MobileClientError.invalidResponse
        }
        if unchanged == true { return self }
        guard let title, !title.isEmpty, title.utf16.count <= 300,
              desktopName.map(validOwnerDesktopText) ?? true,
              subtitle.map({ $0.utf16.count <= 240 }) ?? true,
              body.map({ $0.utf16.count <= 1024 }) ?? true,
              paletteId.map({ $0.utf16.count <= 32 }) ?? true,
              color.map({ $0.utf16.count <= 64 }) ?? true,
              kind.map({ ["content", "view", "code"].contains($0) }) ?? true,
              activity.map({ $0.utf16.count <= 32 }) ?? true,
              updatedAt.map({ $0.isFinite && $0 >= 0 }) ?? true,
              (items?.count ?? 0) <= 16 else {
            throw MobileClientError.invalidResponse
        }
        _ = try icon?.validated()
        for item in items ?? [] { _ = try item.validated() }
        _ = try pictures?.validated()
        return self
    }
}

/// Non-secret widget tap deep link (`worka://open-note?connection=...&desktop=...&note=...`).
/// Never carries tokens, URLs, or credentials.
public struct WidgetDeepLink: Equatable, Sendable {
    public static let scheme = "worka"
    public static let host = "open-note"

    public let connectionId: String
    public let desktopId: String
    public let noteId: String

    public init(connectionId: String, desktopId: String, noteId: String) throws {
        guard validOwnerConnectionId(connectionId),
              validOwnerDesktopText(desktopId),
              !desktopId.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7f }),
              validWidgetNoteId(noteId),
              noteId != ".", noteId != ".." else {
            throw OwnerShellFailure.invalidRequest
        }
        self.connectionId = connectionId
        self.desktopId = desktopId
        self.noteId = noteId
    }

    public init?(url: URL) {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              components.scheme?.lowercased() == Self.scheme,
              components.host?.lowercased() == Self.host,
              components.user == nil, components.password == nil,
              components.path.isEmpty || components.path == "/",
              components.fragment == nil,
              let items = components.queryItems else { return nil }
        var map: [String: String] = [:]
        for item in items {
            guard ["connection", "desktop", "note"].contains(item.name),
                  let value = item.value, map[item.name] == nil else { return nil }
            map[item.name] = value
        }
        guard let connectionId = map["connection"],
              let desktopId = map["desktop"],
              let noteId = map["note"],
              let validated = try? Self(connectionId: connectionId, desktopId: desktopId, noteId: noteId) else {
            return nil
        }
        self = validated
    }

    public var url: URL {
        var components = URLComponents()
        components.scheme = Self.scheme
        components.host = Self.host
        components.queryItems = [
            URLQueryItem(name: "connection", value: connectionId),
            URLQueryItem(name: "desktop", value: desktopId),
            URLQueryItem(name: "note", value: noteId),
        ]
        return components.url!
    }

    /// Exact match with `noteHref(noteId)` in `sdk/runtime/src/note-routing.ts`.
    public var workbenchHash: String {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-_.!*'()")
        let encoded = noteId.addingPercentEncoding(withAllowedCharacters: allowed) ?? noteId
        return "#/notes/\(encoded)/"
    }
}

/// Non-secret widget tap deep link (`worka://open-home?connection=...&desktop=...`).
/// Never carries tokens, URLs, or credentials.
public struct HomeWidgetDeepLink: Equatable, Sendable {
    public static let scheme = "worka"
    public static let host = "open-home"

    public let connectionId: String
    public let desktopId: String

    public init(connectionId: String, desktopId: String) throws {
        guard validOwnerConnectionId(connectionId),
              validOwnerDesktopText(desktopId),
              !desktopId.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7f }) else {
            throw OwnerShellFailure.invalidRequest
        }
        self.connectionId = connectionId
        self.desktopId = desktopId
    }

    public init?(url: URL) {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              components.scheme?.lowercased() == Self.scheme,
              components.host?.lowercased() == Self.host,
              components.user == nil, components.password == nil,
              components.path.isEmpty || components.path == "/",
              components.fragment == nil,
              let items = components.queryItems else { return nil }
        var map: [String: String] = [:]
        for item in items {
            guard ["connection", "desktop"].contains(item.name),
                  let value = item.value, map[item.name] == nil else { return nil }
            map[item.name] = value
        }
        guard let connectionId = map["connection"],
              let desktopId = map["desktop"],
              let validated = try? Self(connectionId: connectionId, desktopId: desktopId) else {
            return nil
        }
        self = validated
    }

    public var url: URL {
        var components = URLComponents()
        components.scheme = Self.scheme
        components.host = Self.host
        components.queryItems = [
            URLQueryItem(name: "connection", value: connectionId),
            URLQueryItem(name: "desktop", value: desktopId),
        ]
        return components.url!
    }
}

public struct NoteRGBColor: Equatable, Sendable {
    public let red: Double
    public let green: Double
    public let blue: Double

    public init(hex: UInt32) {
        self.red = Double((hex >> 16) & 0xff) / 255.0
        self.green = Double((hex >> 8) & 0xff) / 255.0
        self.blue = Double(hex & 0xff) / 255.0
    }

    public init?(cssHex: String) {
        let trimmed = cssHex.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("#") else { return nil }
        let hexPart = String(trimmed.dropFirst())
        if hexPart.count == 6, let value = UInt32(hexPart, radix: 16) {
            self.init(hex: value)
        } else if hexPart.count == 3, let short = UInt32(hexPart, radix: 16) {
            let r = (short >> 8) & 0xf
            let g = (short >> 4) & 0xf
            let b = short & 0xf
            self.init(hex: ((r * 17) << 16) | ((g * 17) << 8) | (b * 17))
        } else {
            return nil
        }
    }
}

public struct ResolvedNotePalette: Equatable, Sendable {
    public let id: String
    public let primary: NoteRGBColor
    public let accent: NoteRGBColor
    public let primaryForeground: NoteRGBColor
    public let cardBackground: NoteRGBColor
    public let foreground: NoteRGBColor
    public let mutedForeground: NoteRGBColor
    public let border: NoteRGBColor
}

/// Exact port of `sdk/runtime/src/note-palette.ts` and `design/themes/{light,dark}/theme.json`.
public enum NotePaletteTheme {
    private static let legacyPalettes = ["blue", "violet", "rose", "amber", "green", "teal"]
    public static let allPalettes = ["blue", "violet", "rose", "amber", "green", "teal", "orange", "lime", "cyan", "indigo", "fuchsia", "slate"]

    public static func defaultPaletteId(for noteId: String) -> String {
        // Matches JS `for (const character of noteId) hash = (Math.imul(hash, 31) + character.codePointAt(0)!) >>> 0;`
        var hash: UInt32 = 0
        for scalar in noteId.unicodeScalars {
            hash = (hash &* 31) &+ scalar.value
        }
        let index = Int(hash % UInt32(legacyPalettes.count))
        return legacyPalettes[index]
    }

    public static func resolve(noteId: String, paletteId: String?, customColor: String? = nil, dark: Bool) -> ResolvedNotePalette {
        let id = (paletteId.flatMap { allPalettes.contains($0) ? $0 : nil }) ?? defaultPaletteId(for: noteId)
        let table = dark ? darkPalettes : lightPalettes
        let base = table[id] ?? table["blue"]!
        let primary = customColor.flatMap(NoteRGBColor.init(cssHex:)) ?? NoteRGBColor(hex: base.primary)
        return ResolvedNotePalette(
            id: id,
            primary: primary,
            accent: NoteRGBColor(hex: base.accent),
            primaryForeground: NoteRGBColor(hex: base.primaryForeground),
            cardBackground: NoteRGBColor(hex: dark ? 0x171a20 : 0xf8fafc),
            foreground: NoteRGBColor(hex: dark ? 0xe7e9ee : 0x0f172a),
            mutedForeground: NoteRGBColor(hex: dark ? 0x9298a5 : 0x475569),
            border: NoteRGBColor(hex: dark ? 0x333842 : 0xe2e8f0)
        )
    }

    private struct Entry { let primary: UInt32; let accent: UInt32; let primaryForeground: UInt32 }

    private static let lightPalettes: [String: Entry] = [
        "blue": .init(primary: 0x2563eb, accent: 0xeff6ff, primaryForeground: 0xffffff),
        "violet": .init(primary: 0x7c3aed, accent: 0xf5f3ff, primaryForeground: 0xffffff),
        "rose": .init(primary: 0xbe185d, accent: 0xfff1f2, primaryForeground: 0xffffff),
        "amber": .init(primary: 0x92400e, accent: 0xfffbeb, primaryForeground: 0xffffff),
        "green": .init(primary: 0x166534, accent: 0xf0fdf4, primaryForeground: 0xffffff),
        "teal": .init(primary: 0x0f766e, accent: 0xf0fdfa, primaryForeground: 0xffffff),
        "orange": .init(primary: 0xc2410c, accent: 0xfff7ed, primaryForeground: 0xffffff),
        "lime": .init(primary: 0x4d7c0f, accent: 0xf7fee7, primaryForeground: 0xffffff),
        "cyan": .init(primary: 0x0e7490, accent: 0xecfeff, primaryForeground: 0xffffff),
        "indigo": .init(primary: 0x4338ca, accent: 0xeef2ff, primaryForeground: 0xffffff),
        "fuchsia": .init(primary: 0xa21caf, accent: 0xfdf4ff, primaryForeground: 0xffffff),
        "slate": .init(primary: 0x475569, accent: 0xf1f5f9, primaryForeground: 0xffffff),
    ]

    private static let darkPalettes: [String: Entry] = [
        "blue": .init(primary: 0x93c5fd, accent: 0x172b46, primaryForeground: 0x102238),
        "violet": .init(primary: 0xc4b5fd, accent: 0x302546, primaryForeground: 0x231534),
        "rose": .init(primary: 0xfda4af, accent: 0x40232b, primaryForeground: 0x35141d),
        "amber": .init(primary: 0xfcd34d, accent: 0x392c16, primaryForeground: 0x30220a),
        "green": .init(primary: 0x86efac, accent: 0x173528, primaryForeground: 0x0d2c1a),
        "teal": .init(primary: 0x5eead4, accent: 0x163832, primaryForeground: 0x092d26),
        "orange": .init(primary: 0xfdba74, accent: 0x432615, primaryForeground: 0x3b1a08),
        "lime": .init(primary: 0xbef264, accent: 0x2b3515, primaryForeground: 0x1f2d06),
        "cyan": .init(primary: 0x67e8f9, accent: 0x153642, primaryForeground: 0x07313c),
        "indigo": .init(primary: 0xa5b4fc, accent: 0x262b48, primaryForeground: 0x181e45),
        "fuchsia": .init(primary: 0xf0abfc, accent: 0x3b2542, primaryForeground: 0x35113d),
        "slate": .init(primary: 0xcbd5e1, accent: 0x2a3442, primaryForeground: 0x1e293b),
    ]
}
