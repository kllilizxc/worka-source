import Foundation

public enum NativeBridgeError: Error { case untrustedFrame, invalidRequest }
public enum NativeAppearance: String, Sendable { case system, light, dark }
public enum NativeBridgeRequest: Sendable, Equatable {
    case getClientInfo
    case openSettings
    case openAccount
    case openTasks
    case toggleMiniWindow
    case setMiniWindowMode(MiniWindowMode)
    case syncMiniWindow(NativeMiniWindowSnapshot)
    case setAppearance(NativeAppearance)
    case openPendingAction(String)
    case deliverNotification(NativeNotificationPayload)
    case seedNotifications([NativeNotificationSeed])
    case clearNotifications([String])

    public static func parse(_ body: Any, mainFrame: Bool, scheme: String, host: String, port: Int, policy: ConnectionPolicy, pageURL: URL? = nil) throws -> NativeBridgeRequest {
        let actualPort = port == 0 ? (scheme == "https" ? 443 : 80) : port
        let expectedPort = policy.baseURL.port ?? (policy.baseURL.scheme == "https" ? 443 : 80)
        guard mainFrame, scheme == policy.baseURL.scheme, host == policy.baseURL.host, actualPort == expectedPort,
              let pageURL, policy.permitsNativeBridge(on: pageURL) else { throw NativeBridgeError.untrustedFrame }
        guard let fields = body as? [String: Any], let method = fields["method"] as? String else { throw NativeBridgeError.invalidRequest }
        if method == "setAppearance" {
            guard Set(fields.keys) == ["method", "appearance"], let raw = fields["appearance"] as? String,
                  let appearance = NativeAppearance(rawValue: raw) else { throw NativeBridgeError.invalidRequest }
            return .setAppearance(appearance)
        }
        if ["getClientInfo", "openSettings", "openAccount", "openTasks", "toggleMiniWindow"].contains(method) {
            guard Set(fields.keys) == ["method"] else { throw NativeBridgeError.invalidRequest }
            switch method {
            case "getClientInfo": return .getClientInfo
            case "openAccount": return .openAccount
            case "openTasks": return .openTasks
            case "toggleMiniWindow": return .toggleMiniWindow
            default: return .openSettings
            }
        }
        if method == "setMiniWindowMode" {
            guard Set(fields.keys) == ["method", "mode"],
                  let raw = fields["mode"] as? String,
                  let mode = MiniWindowMode(rawValue: raw) else {
                throw NativeBridgeError.invalidRequest
            }
            return .setMiniWindowMode(mode)
        }
        if method == "syncMiniWindow" {
            guard Set(fields.keys) == ["method", "snapshot"], let raw = fields["snapshot"] else {
                throw NativeBridgeError.invalidRequest
            }
            return .syncMiniWindow(try NativeMiniWindowSnapshot.parse(raw))
        }
        if method == "deliverNotification" {
            guard Set(fields.keys) == ["method", "notification"], let raw = fields["notification"] else {
                throw NativeBridgeError.invalidRequest
            }
            return .deliverNotification(try NativeNotificationPayload.parse(raw))
        }
        if method == "seedNotifications" {
            guard Set(fields.keys) == ["method", "notifications"], let rows = fields["notifications"] as? [Any], rows.count <= 128 else {
                throw NativeBridgeError.invalidRequest
            }
            return .seedNotifications(try rows.map(NativeNotificationSeed.parse))
        }
        if method == "clearNotifications" {
            guard Set(fields.keys) == ["method", "ids"], let ids = fields["ids"] as? [String],
                  ids.count <= 128, ids.allSatisfy(validNotificationIdentifier) else {
                throw NativeBridgeError.invalidRequest
            }
            return .clearNotifications(ids)
        }
        guard method == "openPendingAction", Set(fields.keys) == ["method", "requestId"],
              let id = fields["requestId"] as? String, UUID(uuidString: id)?.uuidString.lowercased() == id else { throw NativeBridgeError.invalidRequest }
        return .openPendingAction(id)
    }
}
