import Foundation
import XCTest
@testable import WorkaMobileCore

final class OwnerRegistryTests: XCTestCase {
    private let deviceId = "22222222-2222-4222-8222-222222222222"
    private func approval(_ approved: Bool = true, instance: String? = "owner-a") throws -> OwnerApproval {
        var fields: [String: Any] = ["approved": approved, "device": ["id": deviceId, "label": "测试设备", "createdAt": 0]]
        if let instance { fields["instanceId"] = instance }
        return try JSONDecoder().decode(OwnerApproval.self, from: JSONSerialization.data(withJSONObject: fields))
    }
    func testOnlyApprovedPinnedOwnersEnterDirectoryAndRenewalKeepsOpaqueId() throws {
        let policy = try ConnectionPolicy(address: "https://owner-a.example", allowsLoopbackHTTP: false)
        var registry = OwnerConnectionRegistry()
        let pending = try approval(false, instance: nil)
        XCTAssertThrowsError(try registry.admit(policy: policy, device: pending.device, approval: pending, name: "本地", kind: .local))
        XCTAssertTrue(registry.connections.isEmpty)
        let missingIdentity = try approval(instance: nil)
        XCTAssertThrowsError(try registry.admit(policy: policy, device: missingIdentity.device, approval: missingIdentity, name: "本地", kind: .local))
        let ready = try approval()
        let first = try registry.admit(policy: policy, device: ready.device, approval: ready, name: "本地", kind: .local)
        let renewal = try registry.admit(policy: policy, device: ready.device, approval: ready, name: "新名称", kind: .cloud, replacing: first.id)
        XCTAssertEqual(first.id, renewal.id); XCTAssertEqual(renewal.kind, .local)
        let swapped = try approval(instance: "another-owner")
        XCTAssertThrowsError(try registry.admit(policy: policy, device: swapped.device, approval: swapped, name: "本地", kind: .local))
        XCTAssertEqual(registry.connections.first?.instanceId, "owner-a")
    }
    func testVisibilityAndSelectionStayScopedAcrossOwnersAndRelaunch() throws {
        var registry = OwnerConnectionRegistry()
        let a = try approval(), b = try approval(instance: "owner-b")
        let local = try registry.admit(policy: ConnectionPolicy(address: "https://owner-a.example", allowsLoopbackHTTP: false), device: a.device, approval: a, name: "本地", kind: .local)
        let cloud = try registry.admit(policy: ConnectionPolicy(address: "https://owner-b.example", allowsLoopbackHTTP: false), device: b.device, approval: b, name: "云端", kind: .cloud)
        let visible = OwnerDesktopTarget(connectionId: local.id, desktopId: "shared-id")
        try registry.setVisibility([visible])
        try registry.select(.init(connectionId: cloud.id, desktopId: "shared-id"))
        let restored = try JSONDecoder().decode(OwnerConnectionRegistry.self, from: JSONEncoder().encode(registry)).validated(allowsLoopbackHTTP: false)
        XCTAssertEqual(restored.selection?.connectionId, cloud.id)
        XCTAssertEqual(restored.visibility, [visible])
        XCTAssertThrowsError(try registry.setVisibility([visible, visible]))
        XCTAssertThrowsError(try registry.setVisibility([.init(connectionId: "unknown", desktopId: "shared-id")]))
        try registry.setVisibility([]); XCTAssertEqual(registry.visibility, [])
        let encoded = String(decoding: try JSONEncoder().encode(registry), as: UTF8.self)
        XCTAssertFalse(encoded.contains("wa_device")); XCTAssertFalse(encoded.contains("token"))
    }
    func testPersistedMetadataCannotIntroduceCredentialsOrAnUntrustedOrigin() throws {
        let data = try JSONSerialization.data(withJSONObject: ["version": 1, "connections": [["id": "safe", "name": "本地", "kind": "local", "origin": "https://user:secret@owner.example/", "ownerDeviceId": deviceId, "instanceId": "owner"]]])
        let value = try JSONDecoder().decode(OwnerConnectionRegistry.self, from: data)
        XCTAssertThrowsError(try value.validated(allowsLoopbackHTTP: false))
    }
}
