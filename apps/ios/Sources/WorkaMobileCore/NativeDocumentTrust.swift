import Foundation

/// A bridge belongs to a committed document, not to the lifetime of a WebView.
/// Starting another navigation invalidates asynchronous replies. A failed load
/// can resume the retained document; a login/share document gets no authority.
public struct NativeDocumentTrust: Sendable {
    public private(set) var revision: UInt64 = 0
    private var committedURL: URL?
    private var navigating = false

    public init() {}
    public mutating func beginNavigation() { revision &+= 1; navigating = true }
    public mutating func commit(_ url: URL?) { committedURL = url; navigating = false }
    public mutating func navigationFailed() { navigating = false }
    public mutating func close() { revision &+= 1; committedURL = nil; navigating = false }

    public func permits(frameURL: URL?, policy: ConnectionPolicy) -> Bool {
        guard !navigating, let committedURL, let frameURL else { return false }
        return policy.permitsNativeBridge(on: committedURL) && policy.permitsNativeBridge(on: frameURL)
    }
}
