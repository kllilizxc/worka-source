import Foundation

/// Authenticated portal metadata, never a credential. Exact source origins are
/// admitted by the portal directory, not by a wildcard DNS suffix or a callback.
public struct CloudDesktopSources: Decodable, Sendable {
    public let version: Int
    public let sources: [CloudDesktopSource]
    public let checkoutOrigins: [String]?
    public func validated(portal: ConnectionPolicy) throws -> [CloudDesktopSource] {
        guard version == 1, sources.count <= 32, Set(sources.map(\.id)).count == sources.count,
              Set(sources.map(\.origin)).count == sources.count else { throw MobileClientError.invalidResponse }
        return try sources.map { try $0.validated(portal: portal) }
    }
    public func validatedCheckoutOrigins() throws -> [String] {
        let origins = checkoutOrigins ?? []
        guard origins.count <= 8, Set(origins).count == origins.count else { throw MobileClientError.invalidResponse }
        for origin in origins {
            let policy = try ConnectionPolicy(address: origin, allowsLoopbackHTTP: false)
            guard origin == policy.baseURL.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")) else { throw MobileClientError.invalidResponse }
        }
        return origins
    }

}

public struct CloudDesktopSource: Codable, Sendable, Equatable {
    public let id: String
    public let name: String
    public let kind: String
    public let origin: String
    public let entryUrl: String
    public func validated(portal: ConnectionPolicy) throws -> Self {
        guard id.hasPrefix("cloud-"), let workspace = UUID(uuidString: String(id.dropFirst(6))),
              id == "cloud-" + workspace.uuidString.lowercased(), kind == "cloud", !name.isEmpty, name.utf16.count <= 120,
              let entry = URLComponents(string: entryUrl), let entryURL = entry.url,
              entry.user == nil, entry.password == nil, entry.fragment == nil, entry.path == "/enter",
              entryURL.scheme == portal.baseURL.scheme, entryURL.host == portal.baseURL.host, entryURL.port == portal.baseURL.port,
              entry.queryItems?.count == 1, entry.queryItems?.first?.name == "workspace",
              entry.queryItems?.first?.value == workspace.uuidString.lowercased() else { throw MobileClientError.invalidResponse }
        let policy = try ConnectionPolicy(address: origin, allowsLoopbackHTTP: portal.baseURL.scheme == "http")
        guard origin == policy.baseURL.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")) else { throw MobileClientError.invalidResponse }
        return self
    }
    public func entryRequest(desktopId: String? = nil) throws -> URLRequest {
        guard var entry = URLComponents(string: entryUrl) else { throw MobileClientError.invalidResponse }
        if let desktopId {
            guard validOwnerDesktopText(desktopId) else { throw MobileClientError.invalidResponse }
            entry.queryItems = (entry.queryItems ?? []) + [URLQueryItem(name: "desktop", value: desktopId)]
        }
        guard let url = entry.url else { throw MobileClientError.invalidResponse }
        return URLRequest(url: url)
    }
}
