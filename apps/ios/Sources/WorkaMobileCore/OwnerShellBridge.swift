import Foundation
import CoreFoundation

public struct OwnerOpenRequest: Equatable, Sendable {
    public let connectionId: String
    public let desktopId: String?
    public let notificationId: String?
    public let launchHash: String?
    public init(connectionId: String, desktopId: String? = nil, notificationId: String? = nil, launchHash: String? = nil) {
        self.connectionId = connectionId
        self.desktopId = desktopId
        self.notificationId = notificationId
        self.launchHash = launchHash
    }
}

public struct OwnerShellRequest: Sendable {
    public enum Method: Sendable {
        case list, connect(OwnerConnectionKind), reconnect(String), authorize(String)
        case desktops(String), create(String, String), open(OwnerOpenRequest)
        case readVisibility, writeVisibility([OwnerDesktopTarget]), cancel
    }
    public let requestId: String
    public let method: Method
    public init(requestId: String = UUID().uuidString.lowercased(), method: Method) {
        self.requestId = requestId
        self.method = method
    }
    public static func parse(_ body: Any, mainFrame: Bool, scheme: String, host: String, port: Int, policy: ConnectionPolicy, pageURL: URL?) throws -> Self {
        // Reuse the existing native frame/origin gate, rather than inventing an
        // alternative authority check for the owner directory bridge.
        _ = try NativeBridgeRequest.parse(["method": "getClientInfo"], mainFrame: mainFrame, scheme: scheme, host: host, port: port, policy: policy, pageURL: pageURL)
        guard let fields = body as? [String: Any], Set(fields.keys) == ["version", "requestId", "method", "input"],
              let version = fields["version"] as? NSNumber, CFGetTypeID(version) != CFBooleanGetTypeID(), version == 1,
              let id = fields["requestId"] as? String, UUID(uuidString: id)?.uuidString.lowercased() == id,
              let method = fields["method"] as? String, let input = fields["input"] as? [String: Any],
              JSONSerialization.isValidJSONObject(fields), try JSONSerialization.data(withJSONObject: fields).count <= 65536 else { throw OwnerShellFailure.invalidRequest }
        func exact(_ keys: Set<String>) throws { guard Set(input.keys) == keys else { throw OwnerShellFailure.invalidRequest } }
        func connection() throws -> String {
            guard let value = input["connectionId"] as? String, validOwnerConnectionId(value) else { throw OwnerShellFailure.invalidRequest }; return value
        }
        func desktop() throws -> String {
            guard let value = input["desktopId"] as? String, validOwnerDesktopText(value) else { throw OwnerShellFailure.invalidRequest }; return value
        }
        let parsed: Method
        switch method {
        case "connections.list": try exact([]); parsed = .list
        case "connections.connect":
            try exact(["kind"])
            guard let raw = input["kind"] as? String, let kind = OwnerConnectionKind(rawValue: raw == "remote" ? "local" : raw) else { throw OwnerShellFailure.invalidRequest }
            parsed = .connect(kind)
        case "connections.reconnect": try exact(["connectionId"]); parsed = .reconnect(try connection())
        case "connections.authorize": try exact(["connectionId"]); parsed = .authorize(try connection())
        case "desktops.list": try exact(["connectionId"]); parsed = .desktops(try connection())
        case "desktops.create":
            try exact(["connectionId", "name"])
            guard let raw = input["name"] as? String else { throw OwnerShellFailure.invalidRequest }
            let name = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !name.isEmpty, name.utf16.count <= 120 else { throw OwnerShellFailure.invalidRequest }
            parsed = .create(try connection(), name)
        case "desktops.open":
            let allowed: Set<String> = ["connectionId", "desktopId", "notificationId"]
            guard Set(input.keys).isSubset(of: allowed) else { throw OwnerShellFailure.invalidRequest }
            let connectionId = try connection()
            let desktopId: String?
            if let raw = input["desktopId"] {
                guard let value = raw as? String, validOwnerDesktopText(value) else { throw OwnerShellFailure.invalidRequest }
                desktopId = value
            } else {
                desktopId = nil
            }
            let notificationId: String?
            if let raw = input["notificationId"] {
                guard let value = raw as? String, validNotificationIdentifier(value) else { throw OwnerShellFailure.invalidRequest }
                notificationId = value
            } else {
                notificationId = nil
            }
            guard desktopId != nil || notificationId != nil else { throw OwnerShellFailure.invalidRequest }
            parsed = .open(.init(connectionId: connectionId, desktopId: desktopId, notificationId: notificationId))
        case "desktops.visibility.get": try exact([]); parsed = .readVisibility
        case "desktops.visibility.set":
            try exact(["targets"])
            guard let rows = input["targets"] as? [[String: Any]], rows.count <= 4096 else { throw OwnerShellFailure.invalidRequest }
            let targets = try rows.map { row -> OwnerDesktopTarget in
                guard Set(row.keys) == ["connectionId", "desktopId"], let connection = row["connectionId"] as? String, validOwnerConnectionId(connection),
                      let desktop = row["desktopId"] as? String, validOwnerDesktopText(desktop) else { throw OwnerShellFailure.invalidRequest }
                return .init(connectionId: connection, desktopId: desktop)
            }
            guard Set(targets).count == targets.count else { throw OwnerShellFailure.invalidRequest }
            parsed = .writeVisibility(targets)
        case "cancel": try exact([]); parsed = .cancel
        default: throw OwnerShellFailure.invalidRequest
        }
        return Self(requestId: id, method: parsed)
    }
}

public enum OwnerShellScript {
    public static func source(policy: ConnectionPolicy, identity: OwnerPageIdentity) throws -> String {
        guard validOwnerConnectionId(identity.connectionId), identity.desktopId.map(validOwnerDesktopText) ?? true else { throw OwnerShellFailure.invalidRequest }
        func json<T: Encodable>(_ value: T) throws -> String {
            String(decoding: try JSONEncoder().encode(value), as: UTF8.self).replacingOccurrences(of: "<", with: "\\u003c")
        }
        let origin = try json(policy.baseURL.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")))
        let selection = try json(identity)
        return """
        (() => {
          if (window.top !== window || location.origin !== \(origin) || !['/workbench', '/workbench/'].includes(location.pathname)) return;
          const transport = window.webkit?.messageHandlers?.workaOwner;
          if (!transport) return;
          let pendingNotification = null;
          const notificationListeners = new Set();
          window.addEventListener('worka-owner-notification', event => {
            if (!event?.detail || typeof event.detail !== 'object') return;
            if (notificationListeners.size === 0) { pendingNotification = event.detail; return; }
            for (const listener of [...notificationListeners]) listener(event.detail);
          });
          Object.defineProperty(window, '__WORKA_OWNER_CLIENT__', {value:Object.freeze(\(selection))});
          Object.defineProperty(window, 'workaOwner', {value:Object.freeze({
            client: 'ios',
            request: envelope => transport.postMessage(envelope),
            cancel: requestId => { void transport.postMessage({version:1,requestId,method:'cancel',input:{}}).catch(() => {}); },
            subscribe: listener => { const update=()=>listener(); window.addEventListener('worka-owner-changed',update); return ()=>window.removeEventListener('worka-owner-changed',update); },
            onNotification: callback => {
              notificationListeners.add(callback);
              if (pendingNotification) {
                const queued = pendingNotification;
                pendingNotification = null;
                queueMicrotask(() => { if (notificationListeners.has(callback)) callback(queued); });
              }
              return () => { notificationListeners.delete(callback); };
            }
          })});
        })();
        """
    }
}
