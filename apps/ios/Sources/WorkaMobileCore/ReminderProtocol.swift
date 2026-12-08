import Foundation
import CryptoKit

public struct ReminderPayload: Codable, Sendable {
    public struct Parameters: Codable, Sendable {
        public let title: String
        public let dueAt: String
        public let timeZone: String
        public let listRef: String
    }
    public let instanceId: String
    public let deviceId: String
    public let noteId: String
    public let capability: String
    public let scopeRevision: Int
    public let params: Parameters

    public var canonicalJSON: String {
        let parameters = [
            "\"title\":" + quote(params.title),
            "\"dueAt\":" + quote(params.dueAt),
            "\"timeZone\":" + quote(params.timeZone),
            "\"listRef\":" + quote(params.listRef)
        ].joined(separator: ",")
        let fields = [
            "\"instanceId\":" + quote(instanceId),
            "\"deviceId\":" + quote(deviceId),
            "\"noteId\":" + quote(noteId),
            "\"capability\":" + quote(capability),
            "\"scopeRevision\":" + String(scopeRevision),
            "\"params\":{" + parameters + "}"
        ]
        return "{" + fields.joined(separator: ",") + "}"
    }
    public var payloadHash: String {
        SHA256.hash(data: Data(canonicalJSON.utf8)).map { String(format: "%02x", $0) }.joined()
    }
}

// Match JSON.stringify, including short control escapes and unescaped slashes.
private func quote(_ value: String) -> String {
    var result = "\""
    for scalar in value.unicodeScalars {
        switch scalar.value {
        case 0x22: result += "\\\""
        case 0x5c: result += "\\\\"
        case 8: result += "\\b"
        case 9: result += "\\t"
        case 10: result += "\\n"
        case 12: result += "\\f"
        case 13: result += "\\r"
        case 0..<32: result += String(format: "\\u%04x", scalar.value)
        default: result.unicodeScalars.append(scalar)
        }
    }
    return result + "\""
}

public enum ActionStatus: String, Codable, Sendable {
    case draft, pending, executing, succeeded, rejected, failed, cancelled, expired, unknown
}
public enum ActionEvent: String, Codable, Sendable {
    case accept, reject, cancel, expire, start, saveSucceeded, definitelyNotSaved, uncertain
}
public enum ProtocolError: Error { case illegalTransition }

public func transition(_ state: ActionStatus, _ event: ActionEvent) throws -> ActionStatus {
    switch (state, event) {
    case (.draft, .accept): return .pending
    case (.draft, .reject): return .rejected
    case (.draft, .cancel), (.pending, .cancel): return .cancelled
    case (.draft, .expire), (.pending, .expire): return .expired
    case (.pending, .start): return .executing
    case (.executing, .saveSucceeded), (.unknown, .saveSucceeded), (.succeeded, .saveSucceeded): return .succeeded
    case (.executing, .definitelyNotSaved), (.unknown, .definitelyNotSaved), (.failed, .definitelyNotSaved): return .failed
    case (.executing, .uncertain), (.unknown, .uncertain): return .unknown
    default: throw ProtocolError.illegalTransition
    }
}
