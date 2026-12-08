import Foundation

public struct ConnectionPolicy: Sendable {
    public let baseURL: URL
    public let allowsLoopbackHTTP: Bool

    public init(address: String, allowsLoopbackHTTP: Bool) throws {
        guard let url = URL(string: address), let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let host = parts.host, !host.isEmpty, parts.user == nil, parts.password == nil,
              parts.query == nil, parts.fragment == nil,
              parts.path.isEmpty || parts.path == "/" || parts.path == "/workbench/",
              parts.port == nil || (1...65535).contains(parts.port!),
              parts.scheme == "https" || (allowsLoopbackHTTP && parts.scheme == "http" && host == "127.0.0.1")
        else { throw URLError(.badURL) }
        var origin = parts; origin.path = "/"
        guard let base = origin.url else { throw URLError(.badURL) }
        self.baseURL = base
        self.allowsLoopbackHTTP = allowsLoopbackHTTP
    }
    public var workbenchURL: URL { baseURL.appendingPathComponent("workbench/") }
    public func workbenchURL(desktopId: String?) -> URL {
        guard let desktopId, validOwnerDesktopText(desktopId), desktopId.utf16.count <= 256,
              !desktopId.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7f }),
              var components = URLComponents(url: workbenchURL, resolvingAgainstBaseURL: false) else {
            return workbenchURL
        }
        components.queryItems = [URLQueryItem(name: "desktop", value: desktopId)]
        return components.url ?? workbenchURL
    }
    public func permitsNativeBridge(on url: URL) -> Bool {
        sameOrigin(url, baseURL) && url.user == nil && url.password == nil
            && ["/workbench", "/workbench/"].contains(url.standardized.path)
    }
    public func permitsNavigation(to url: URL, mainFrame: Bool) -> Bool {
        guard url.user == nil, url.password == nil else { return false }
        if sameOrigin(url, baseURL) { return true }
        // Worka deliberately serves note frames from a separate loopback origin.
        return !mainFrame && allowsLoopbackHTTP && baseURL.host == "127.0.0.1"
            && url.host == "localhost" && url.scheme == baseURL.scheme && port(url) == port(baseURL)
    }
    private func port(_ url: URL) -> Int { url.port ?? (url.scheme == "https" ? 443 : 80) }
    private func sameOrigin(_ lhs: URL, _ rhs: URL) -> Bool {
        lhs.scheme == rhs.scheme && lhs.host == rhs.host && port(lhs) == port(rhs)
    }
}
