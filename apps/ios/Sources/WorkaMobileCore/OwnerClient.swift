import Foundation
import Security

public struct PairingInvitation: Sendable {
    public let policy: ConnectionPolicy
    public let token: String
    public let desktopId: String?
    public init(link: String, allowsLoopbackHTTP: Bool) throws {
        guard let url = URL(string: link), let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              parts.path == "/pair", let token = parts.fragment,
              Self.validToken(token, kind: "pair") else { throw MobileClientError.invalidResponse }
        let query = parts.queryItems ?? []
        guard query.isEmpty || (query.count == 1 && query[0].name == "desktop" && query[0].value.map(validOwnerDesktopText) == true) else { throw MobileClientError.invalidResponse }
        self.desktopId = query.first?.value
        var origin = parts; origin.path = "/"; origin.fragment = nil; origin.query = nil
        guard let address = origin.url?.absoluteString else { throw MobileClientError.invalidResponse }
        self.policy = try ConnectionPolicy(address: address, allowsLoopbackHTTP: allowsLoopbackHTTP)
        self.token = token
    }
    static func validToken(_ token: String, kind: String) -> Bool {
        let parts = token.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 3, parts[0] == "wa_" + kind,
              let id = UUID(uuidString: String(parts[1])), id.uuidString.lowercased() == String(parts[1]), parts[2].count == 43 else { return false }
        return parts[2].utf8.allSatisfy { (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 || $0 == 95 }
    }
}
public struct PairedOwnerDevice: Codable, Sendable { public let id: String; public let label: String; public let createdAt: Double }
public struct OwnerPairResult: Decodable, Sendable { public let token: String; public let device: PairedOwnerDevice }
public struct OwnerApproval: Decodable, Sendable { public let approved: Bool; public let device: PairedOwnerDevice; public let instanceId: String? }
public struct BindingTarget: Decodable, Sendable, Identifiable { public let noteId: String; public let title: String; public var id: String { noteId } }
public struct NativeBinding: Codable, Sendable {
    public let bindingId: String; public let workspaceId: String; public let ownerDeviceId: String
    public let mobileInstanceId: String; public let mobileDeviceId: String?; public let noteId: String
    public let bindingRevision: Int; public let scopeRevision: Int; public let adapterMode: AdapterMode; public let status: String
}
public struct WebBootstrap: Decodable, Sendable {
    public let mobileTransportVersion: Int; public let ticket: String; public let expiresAt: String
    public let origin: String; public let destination: String
    public func request(policy: ConnectionPolicy, desktopId: String? = nil) throws -> URLRequest {
        let deadline = TransportDate.parse(expiresAt)
        guard mobileTransportVersion == 1, origin == policy.baseURL.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")),
              let deadline, deadline > Date(), deadline.timeIntervalSinceNow <= 120,
              destination == "/workbench/", ticket.utf8.count == 43,
              ticket.utf8.allSatisfy({ (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 || $0 == 95 }) else { throw MobileClientError.invalidResponse }
        if let desktopId {
            guard validOwnerDesktopText(desktopId), desktopId.utf16.count <= 256,
                  !desktopId.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7f }) else { throw MobileClientError.invalidResponse }
        }
        var request = URLRequest(url: policy.baseURL.appendingPathComponent("remote/v1/native/web-session"))
        request.httpMethod = "POST"; request.httpBody = try JSONSerialization.data(withJSONObject: ["ticket":ticket])
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("1", forHTTPHeaderField: "X-Worka-Mobile-Transport")
        if let desktopId {
            var allowed = CharacterSet.alphanumerics
            allowed.insert(charactersIn: "-._~")
            guard let encoded = desktopId.addingPercentEncoding(withAllowedCharacters: allowed) else { throw MobileClientError.invalidResponse }
            request.setValue(encoded, forHTTPHeaderField: "X-Worka-Desktop")
        }
        // Initial WK navigation otherwise sends Origin: null from about:blank.
        // This origin was verified against policy above; keep the server's
        // exact-origin gate and the one-use ticket in the POST body.
        request.setValue(origin, forHTTPHeaderField: "Origin")
        return request
    }
}

/** Native owner requests use an ephemeral cookie-free session, reject redirects,
 * and never load the QR URL into WebKit. The owner secret stays in Keychain. */
public final class OwnerClient: Sendable {
    public let policy: ConnectionPolicy
    private let credential: @Sendable () throws -> String
    private let session: URLSession
    private let redirects = NoRedirects()
    public convenience init(policy: ConnectionPolicy, credential: @escaping @Sendable () throws -> String) {
        self.init(policy: policy, credential: credential, configuration: .ephemeral)
    }
    // Internal transport injection lets tests exercise the actual request path
    // without a real owner or credentials. Production always uses .ephemeral.
    init(policy: ConnectionPolicy, credential: @escaping @Sendable () throws -> String, configuration: URLSessionConfiguration) {
        self.policy = policy; self.credential = credential
        configuration.httpShouldSetCookies = false; configuration.httpCookieStorage = nil; configuration.urlCache = nil
        configuration.timeoutIntervalForRequest = 15; configuration.timeoutIntervalForResource = 20
        session = URLSession(configuration: configuration, delegate: redirects, delegateQueue: nil)
    }
    deinit { session.invalidateAndCancel() }
    public func invalidate() { session.invalidateAndCancel() }
    public func claim(invitation: PairingInvitation, label: String) async throws -> OwnerPairResult {
        guard invitation.policy.baseURL == policy.baseURL else { throw MobileClientError.invalidResponse }
        let value: OwnerPairResult = try await remote("pair", body: ["token":invitation.token,"label":label], authorized: false)
        guard PairingInvitation.validToken(value.token, kind: "device"), UUID(uuidString: value.device.id) != nil else { throw MobileClientError.invalidResponse }
        return value
    }
    public func approval() async throws -> OwnerApproval { try await remote("device", body: [:]) }
    public func targets() async throws -> [BindingTarget] { try await native("binding-targets", body: [:]) }
    public func requestBinding(requestId: String, noteId: String, label: String, mobileCredential: String, mode: AdapterMode) async throws -> NativeBinding {
        try await native("bindings", body: ["requestId":requestId,"noteId":noteId,"label":label,"credential":mobileCredential,"adapterMode":mode.rawValue])
    }
    public func bindingStatus(_ bindingId: String) async throws -> NativeBinding { try await native("binding-status", body: ["bindingId":bindingId]) }
    public func bootstrapRequest(desktopId: String? = nil) async throws -> URLRequest {
        let value: WebBootstrap = try await native("web-bootstrap", body: [:]); return try value.request(policy: policy, desktopId: desktopId)
    }
    /// Callers supply the registry's pinned owner identity; a response from a
    /// different instance must never silently retarget the foreground desktop.
    public func desktops(expectedInstanceId: String) async throws -> OwnerDesktopCatalog {
        guard validOwnerDesktopText(expectedInstanceId) else { throw MobileClientError.invalidResponse }
        let value: OwnerDesktopCatalog = try await native("desktop-list", body: [:])
        return try value.validated(expectedInstanceId: expectedInstanceId)
    }
    public func createDesktop(name: String, expectedInstanceId: String) async throws -> OwnerDesktopCreated {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard validOwnerDesktopText(expectedInstanceId), !name.isEmpty, name.utf16.count <= 120 else { throw MobileClientError.invalidResponse }
        let value: OwnerDesktopCreated = try await native("desktop-create", body: ["name": name])
        return try value.validated(expectedInstanceId: expectedInstanceId)
    }
    public func pendingNotifications(expectedInstanceId: String) async throws -> OwnerNotificationCatalog {
        guard validOwnerDesktopText(expectedInstanceId) else { throw MobileClientError.invalidResponse }
        let value: OwnerNotificationCatalog = try await native("notifications-pending", body: [:])
        return try value.validated(expectedInstanceId: expectedInstanceId)
    }
    public func reply(to target: NotificationReplyTarget, text: String) async throws {
        let receipt: OwnerNotificationReplyReceipt = try await native("notification-reply", body: target.requestBody(text))
        try receipt.validate(target)
    }
    public func mascot(instance: String, desktop: String) async throws -> MiniWindowMascot {
        let snapshot: OwnerMascotSnapshot = try await native("mascot", body: ["instanceId":instance, "desktopId":desktop])
        return try snapshot.validated(instance: instance, desktop: desktop)
    }
    public func widgetNotes(expectedInstanceId: String) async throws -> OwnerWidgetNoteCatalog {
        guard validOwnerDesktopText(expectedInstanceId) else { throw MobileClientError.invalidResponse }
        let catalog: OwnerWidgetNoteCatalog = try await native("desktop-notes", body: ["instanceId": expectedInstanceId])
        return try catalog.validated(expectedInstanceId: expectedInstanceId)
    }
    public func noteWidget(instance: String, desktop: String, note: String, knownRevision: String? = nil) async throws -> OwnerNoteWidgetSnapshot {
        guard validOwnerDesktopText(instance), validOwnerDesktopText(desktop), validWidgetNoteId(note) else {
            throw MobileClientError.invalidResponse
        }
        var body: [String: String] = ["instanceId": instance, "desktopId": desktop, "noteId": note]
        if let knownRevision, !knownRevision.isEmpty, knownRevision.utf8.count <= 128 {
            body["knownRevision"] = knownRevision
        }
        let snapshot: OwnerNoteWidgetSnapshot = try await native("note-widget", body: body, maxBytes: 1_048_576)
        return try snapshot.validated(expectedInstanceId: instance, expectedNoteId: note)
    }
    public static func makeMobileCredential() throws -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else { throw CredentialError(status: errSecInternalError) }
        return Data(bytes).base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
    private func remote<T: Decodable>(_ path: String, body: [String:String], authorized: Bool = true) async throws -> T {
        let data = try await request("remote/v1/" + path, body: body, authorized: authorized, native: false)
        let result = try JSONDecoder().decode(RemoteResponse<T>.self, from: data)
        guard result.ok, let value = result.data else { throw MobileClientError.invalidResponse }; return value
    }
    private func native<T: Decodable>(_ path: String, body: [String:String], maxBytes: Int = 262144) async throws -> T {
        try JSONDecoder().decode(T.self, from: await request("remote/v1/native/" + path, body: body, authorized: true, native: true, maxBytes: maxBytes))
    }
    private func request(_ path: String, body: [String:String], authorized: Bool, native: Bool, maxBytes: Int = 262144) async throws -> Data {
        let url = policy.baseURL.appendingPathComponent(path); var request = URLRequest(url: url)
        request.httpMethod = "POST"; request.httpBody = try JSONSerialization.data(withJSONObject: body)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("1", forHTTPHeaderField: native ? "X-Worka-Mobile-Transport" : "X-Worka-Remote-Protocol")
        if authorized { request.setValue("Bearer " + (try credential()), forHTTPHeaderField: "Authorization") }
        let (data, response) = try await session.data(for: request)
        guard let response = response as? HTTPURLResponse, response.url == url, data.count <= maxBytes else { throw MobileClientError.invalidResponse }
        guard (200..<300).contains(response.statusCode) else { throw MobileClientError.http(response.statusCode) }
        return data
    }
}
private struct RemoteResponse<T: Decodable>: Decodable { let ok: Bool; let data: T? }
