import Foundation
import CoreFoundation

/// A narrow, read-only handoff signal. It grants no business bridge authority
/// to a provisional page and must additionally match the live document nonce.
public struct WorkbenchReadable: Sendable {
    public let generation: String
    public let identity: OwnerPageIdentity?

    public static func parse(_ body: Any, generation: String?, expectedIdentity: OwnerPageIdentity?) throws -> Self {
        guard let body = body as? [String: Any],
              Set(body.keys).isSubset(of: ["version", "method", "generation", "connectionId", "desktopId"]),
              let version = body["version"] as? NSNumber, CFGetTypeID(version) != CFBooleanGetTypeID(), version == 1,
              body["method"] as? String == "workbench.readable",
              let received = body["generation"] as? String, received == generation else { throw OwnerShellFailure.invalidRequest }
        var identity: OwnerPageIdentity?
        if let expectedIdentity {
            guard body["connectionId"] as? String == expectedIdentity.connectionId,
                  let desktop = body["desktopId"] as? String, validOwnerDesktopText(desktop),
                  expectedIdentity.desktopId == nil || desktop == expectedIdentity.desktopId else { throw OwnerShellFailure.invalidRequest }
            identity = .init(connectionId: expectedIdentity.connectionId, desktopId: desktop)
        } else {
            guard body["connectionId"] == nil, body["desktopId"] == nil else { throw OwnerShellFailure.invalidRequest }
        }
        return Self(generation: received, identity: identity)
    }
}

/// Native recovery is only for missing/terminated pages. Live resource sessions
/// recover in the shared Web layer. Successful quick loads do not erase crash
/// history, otherwise a page that repeatedly crashes after ready loops forever.
public struct WorkbenchRecoveryPolicy: Sendable {
    private var failures = 0
    private var terminations: [TimeInterval] = []
    public init() {}
    public mutating func nextDelay() -> TimeInterval {
        let delays: [TimeInterval] = [0.5, 1, 2, 4, 8, 15]
        let delay = delays[min(failures, delays.count - 1)]
        failures += 1
        return delay
    }
    public mutating func readable() { failures = 0 }
    public mutating func allowsProcessRecovery(at now: TimeInterval) -> Bool {
        terminations.removeAll { now - $0 >= 60 }
        terminations.append(now)
        return terminations.count <= 3
    }
    public static func retries(_ failure: OwnerShellFailure) -> Bool {
        ["offline", "timeout", "host-unreachable", "service-unavailable", "page-session-expired", "navigation-timeout", "content-process-terminated", "handoff-failed"].contains(failure.code)
    }
}

extension OwnerShellFailure {
    public static func recovering(_ error: Error, mutation: Bool = false) -> Self {
        if let failure = error as? Self { return failure }
        if error is CancellationError || (error as? URLError)?.code == .cancelled { return mutation ? .unconfirmed : .cancelled }
        if mutation { return .unconfirmed }
        if case MobileClientError.http(let status) = error {
            if [401, 403].contains(status) { return .authRequired }
            if status == 429 || status >= 500 { return .init("service-unavailable", "电脑或连接服务暂时不可用，正在自动重试。") }
        }
        if case MobileClientError.protocolMismatch = error { return .init("version-incompatible", "两端 Worka 的协议版本不兼容，请检查并更新 App 和电脑端。") }
        if case MobileClientError.invalidResponse = error { return .init("invalid-response", "连接服务返回了无法识别的内容，请检查两端 Worka 版本。") }
        if let error = error as? URLError {
            switch error.code {
            case .timedOut: return .init("timeout", "连接响应较慢，正在自动重试。")
            case .cannotFindHost, .cannotConnectToHost, .networkConnectionLost, .dnsLookupFailed:
                return .init("host-unreachable", "暂时连接不到电脑，正在自动恢复。请确认电脑已唤醒。")
            case .notConnectedToInternet: return .init("offline", "网络暂时不可用，恢复后会自动连接。")
            default: break
            }
        }
        return .offline
    }
    private static let unconfirmed = Self("unconfirmed", "创建结果未确认，请先刷新桌面目录，避免重复创建。")
}
