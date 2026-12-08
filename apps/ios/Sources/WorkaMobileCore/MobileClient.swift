import Foundation

public enum MobileClientError: Error { case http(Int), invalidResponse, uncertainExecution, protocolMismatch }
public enum MobileTransport: String, Codable, Sendable { case loopback, owner }
public struct CleanupAuthorization: Codable, Sendable {
    public let credential: String
    public let expiresAt: String
    public var bindingId: String?
    public var validUntil: Date? { TransportDate.parse(expiresAt) }
}
public struct MobileInfo: Codable, Sendable {
    public let protocolVersion: Int
    public let mobileTransportVersion: Int?
    public let bindingRevision: Int?
    public let instanceId: String
    public let deviceId: String
    public let noteId: String
    public let scopeRevision: Int
    public let adapterMode: AdapterMode?
    public let listRef: String
    public let calendarRefs: [String]?
    public let includeLocation: Bool?
    public var scope: DeviceScope { DeviceScope(instanceId: instanceId, deviceId: deviceId, noteId: noteId, revision: scopeRevision, listRef: listRef, adapterMode: adapterMode ?? .eventkit) }
}
public struct RemoteAction: Decodable, Sendable {
    public let envelope: ReminderEnvelope
    public let adapterMode: AdapterMode?
    public let status: ActionStatus
    public let attemptId: String?
    public init(envelope: ReminderEnvelope, adapterMode: AdapterMode?, status: ActionStatus, attemptId: String?) {
        self.envelope = envelope; self.adapterMode = adapterMode; self.status = status; self.attemptId = attemptId
    }
}

public struct ActionPage: Decodable, Sendable {
    public let actions: [RemoteAction]
    public let nextCursor: String?
}

final class NoRedirects: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

public final class MobileClient: ReminderTransport, Sendable {
    private let policy: ConnectionPolicy
    private let credential: @Sendable () throws -> String
    private let session: URLSession
    private let transport: MobileTransport
    private let bindingRevision: Int?
    private let saveCleanup: (@Sendable (String, CleanupAuthorization) throws -> Void)?
    private let loadCleanup: (@Sendable (String) throws -> CleanupAuthorization?)?
    private let redirectDelegate = NoRedirects()
    public init(policy: ConnectionPolicy, credential: @escaping @Sendable () throws -> String,
                transport: MobileTransport = .loopback, bindingRevision: Int? = nil,
                saveCleanup: (@Sendable (String, CleanupAuthorization) throws -> Void)? = nil,
                loadCleanup: (@Sendable (String) throws -> CleanupAuthorization?)? = nil) {
        self.policy = policy; self.credential = credential
        self.transport = transport; self.bindingRevision = bindingRevision; self.saveCleanup = saveCleanup; self.loadCleanup = loadCleanup
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.httpCookieStorage = nil
        configuration.urlCache = nil
        configuration.timeoutIntervalForRequest = 15
        configuration.timeoutIntervalForResource = 30
        session = URLSession(configuration: configuration, delegate: redirectDelegate, delegateQueue: nil)
    }
    deinit { session.invalidateAndCancel() }
    public func info() async throws -> MobileInfo {
        let info = try JSONDecoder().decode(MobileInfo.self, from: await request("info"))
        guard info.protocolVersion == 1 else { throw MobileClientError.protocolMismatch }
        guard UUID(uuidString: info.instanceId) != nil, UUID(uuidString: info.deviceId) != nil else { throw MobileClientError.invalidResponse }
        if transport == .owner {
            guard info.mobileTransportVersion == 1, let revision = info.bindingRevision, revision > 0,
                  bindingRevision == nil || bindingRevision == revision else { throw MobileClientError.protocolMismatch }
        }
        return info
    }
    public func actionPage(before: String? = nil, activeOnly: Bool = false) async throws -> ActionPage {
        var query: [URLQueryItem] = []
        if let before { _ = try Self.cursor(before); query.append(URLQueryItem(name: "before", value: before)) }
        if activeOnly { query.append(URLQueryItem(name: "view", value: "active")) }
        let page = try JSONDecoder().decode(ActionPage.self, from: await request("actions", query: query))
        if let next = page.nextCursor {
            let value = try Self.cursor(next)
            if let before, value >= (try Self.cursor(before)) { throw MobileClientError.invalidResponse }
            guard !page.actions.isEmpty else { throw MobileClientError.invalidResponse }
        }
        return page
    }
    static func cursor(_ text: String) throws -> Int64 {
        guard text.first != "0", !text.isEmpty, text.utf8.allSatisfy({ (48...57).contains($0) }),
              let value = Int64(text), value > 0, value <= 9_007_199_254_740_991 else { throw MobileClientError.invalidResponse }
        return value
    }
    public func pollActions(previous: [RemoteAction] = []) async throws -> ActionPage {
        var active: [String: RemoteAction] = [:]
        var cursor: String?
        repeat {
            let page = try await actionPage(before: cursor, activeOnly: true)
            for action in page.actions { active[action.envelope.requestId] = action }
            cursor = page.nextCursor
        } while cursor != nil
        let recent = try await actionPage()
        for action in recent.actions { active[action.envelope.requestId] = action }
        // An older task may finish between polls and disappear from both active
        // pages and the recent page. Read its final state instead of leaving a
        // previously displayed pending row stale.
        for prior in previous where [.draft, .pending, .executing, .unknown].contains(prior.status) {
            let id = prior.envelope.requestId
            if active[id] == nil {
                do { active[id] = try await action(requestId: id) }
                catch MobileClientError.http(410) { /* Terminal details retired; no execution authority. */ }
            }
        }
        return ActionPage(actions: active.values.sorted { $0.envelope.requestId < $1.envelope.requestId }, nextCursor: recent.nextCursor)
    }
    public func actions() async throws -> [RemoteAction] { try await pollActions().actions }
    public func action(requestId: String) async throws -> RemoteAction {
        try JSONDecoder().decode(RemoteAction.self, from: await request("actions/\(pathID(requestId))"))
    }
    public func sendSnapshot(_ snapshot: CalendarSnapshot) async throws {
        _ = try await request("calendar-snapshot", method: "PUT", body: snapshot.encoded())
    }
    public func clearSnapshot() async throws {
        _ = try await request("calendar-snapshot", method: "DELETE")
    }
    public func setCalendarScope(_ references: Set<String>, includeLocation: Bool) async throws {
        _ = try await request("capabilities/calendar", method: "PUT", body: JSONSerialization.data(withJSONObject: ["calendarRefs": references.sorted(), "includeLocation": includeLocation]))
    }
    public func setList(_ listRef: String) async throws {
        _ = try await request("capabilities", method: "PUT", body: JSONSerialization.data(withJSONObject: ["listRef": listRef]))
    }
    public func cancel(requestId: String) async throws {
        _ = try await request("actions/\(pathID(requestId))/cancel", method: "POST")
    }
    public func start(_ envelope: ReminderEnvelope) async throws -> ExecutionPermit {
        struct Response: Decodable { let requestId: String; let payloadHash: String; let attemptId: String; let status: ActionStatus; let cleanup: CleanupAuthorization? }
        let id = try pathID(envelope.requestId)
        let data = try await request("actions/\(id)/start", method: "POST", body: JSONSerialization.data(withJSONObject: ["payloadHash": envelope.payloadHash]))
        let result = try JSONDecoder().decode(Response.self, from: data)
        guard result.requestId == envelope.requestId, result.payloadHash == envelope.payloadHash, UUID(uuidString: result.attemptId) != nil else { throw MobileClientError.invalidResponse }
        if transport == .owner {
            guard let cleanup = result.cleanup, let until = cleanup.validUntil, until > Date(), until.timeIntervalSinceNow <= 7 * 86400 + 60,
                  cleanup.credential.hasPrefix("wa_finish.\(id)."), let saveCleanup else { throw MobileClientError.invalidResponse }
            // A Keychain failure stops before the executor claims/saves. A
            // subsequent start recovers this same grant, never a fresh attempt.
            try saveCleanup(id, cleanup)
        }
        guard result.status == .executing else { throw MobileClientError.uncertainExecution }
        return ExecutionPermit(requestId: result.requestId, payloadHash: result.payloadHash, attemptId: result.attemptId)
    }
    public func sendReceipt(_ record: ExecutionRecord) async throws {
        guard let receiptId = record.receiptId else { throw LedgerError.invalidEvidence }
        var body: [String: Any] = ["payloadHash": record.payloadHash, "attemptId": record.attemptId, "receiptId": receiptId, "state": record.state.rawValue, "adapterMode": (record.adapterMode ?? .eventkit).rawValue]
        if let objectId = record.objectId { body["objectId"] = objectId }
        var grant: String?
        if transport == .owner, let cleanup = try loadCleanup?(record.requestId), let until = cleanup.validUntil, until > Date() { grant = cleanup.credential }
        let id = try pathID(record.requestId)
        do {
            _ = try await request("actions/\(id)/receipt", method: "PUT", body: JSONSerialization.data(withJSONObject: body), tokenOverride: grant)
        } catch MobileClientError.http(410) {
            // An expired grant alone is not acknowledgement. Only an ordinary,
            // currently authorized device can verify the same terminal attempt.
            struct Status: Decodable { let requestId: String; let payloadHash: String; let attemptId: String?; let adapterMode: AdapterMode; let status: ActionStatus }
            let status = try JSONDecoder().decode(Status.self, from: await request("actions/\(id)/receipt-status"))
            guard status.requestId == id, status.payloadHash == record.payloadHash, status.attemptId == record.attemptId,
                  status.adapterMode == (record.adapterMode ?? .eventkit), status.status == record.state,
                  status.status == .succeeded || status.status == .failed else { throw MobileClientError.http(410) }
        }
    }
    private func pathID(_ value: String) throws -> String {
        guard UUID(uuidString: value)?.uuidString.lowercased() == value else { throw MobileClientError.invalidResponse }
        return value
    }
    private func request(_ path: String, method: String = "GET", body: Data? = nil, query: [URLQueryItem] = [], tokenOverride: String? = nil) async throws -> Data {
        let prefix = transport == .owner ? "remote/v1/native/mobile/" : "worka-mobile/v1/"
        var components = URLComponents(url: policy.baseURL.appendingPathComponent(prefix + path), resolvingAgainstBaseURL: false)!
        if !query.isEmpty { components.queryItems = query }
        guard let url = components.url else { throw MobileClientError.invalidResponse }
        var request = URLRequest(url: url)
        let token = try tokenOverride ?? credential()
        guard !token.isEmpty, !token.contains("\r"), !token.contains("\n") else { throw MobileClientError.invalidResponse }
        request.httpMethod = method; request.httpBody = body
        request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if transport == .owner {
            request.setValue("1", forHTTPHeaderField: "X-Worka-Mobile-Transport")
            if let bindingRevision { request.setValue(String(bindingRevision), forHTTPHeaderField: "X-Worka-Mobile-Binding") }
        }
        if body != nil { request.setValue("application/json", forHTTPHeaderField: "Content-Type") }
        let (data, response) = try await session.data(for: request)
        guard let response = response as? HTTPURLResponse, response.url == url else { throw MobileClientError.invalidResponse }
        guard (200..<300).contains(response.statusCode) else { throw MobileClientError.http(response.statusCode) }
        guard data.count <= 1_048_576 else { throw MobileClientError.invalidResponse }
        return data
    }
}
