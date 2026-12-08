import Foundation
import Security

public struct CredentialError: Error { public let status: OSStatus }
public enum CredentialNamespace: String, Sendable { case device, owner, cleanup }

/// Native-only credential storage. Bind each item to both origin and instance;
/// no value is copied into cookies, URL parameters, web scripts or UserDefaults.
public struct DeviceCredential: Sendable {
    private let account: String
    private let service: String
    public init(origin: URL, instanceId: String, namespace: CredentialNamespace = .device) {
        account = origin.absoluteString + "|" + instanceId
        service = "dev.worka.mobile." + namespace.rawValue
    }
    private var query: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: service,
         kSecAttrAccount as String: account,
         kSecAttrSynchronizable as String: false]
    }
    public func save(_ token: String) throws {
        guard !token.isEmpty, token.utf8.count <= 512, !token.contains("\n"), !token.contains("\r") else { throw CredentialError(status: errSecParam) }
        let value = Data(token.utf8)
        let changes: [String: Any] = [kSecValueData as String: value, kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly]
        let updated = SecItemUpdate(query as CFDictionary, changes as CFDictionary)
        if updated == errSecItemNotFound {
            var item = query
            for (key, value) in changes { item[key] = value }
            let result = SecItemAdd(item as CFDictionary, nil)
            guard result == errSecSuccess else { throw CredentialError(status: result) }
        } else if updated != errSecSuccess { throw CredentialError(status: updated) }
    }
    public func load() throws -> String {
        var request = query
        request[kSecReturnData as String] = true
        request[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &result)
        guard status == errSecSuccess else { throw CredentialError(status: status) }
        guard let data = result as? Data, let token = String(data: data, encoding: .utf8) else { throw CredentialError(status: errSecDecode) }
        return token
    }
    public func remove() throws {
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw CredentialError(status: status) }
    }
}
