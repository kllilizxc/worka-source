import SwiftUI
import WorkaMobileCore

@MainActor
final class NativePairingSession: ObservableObject {
    @Published var message = "尚未申请远程配对"
    @Published var busy = false
    @Published var approved = false
    @Published private(set) var needsNewInvitation = false
    @Published private(set) var hasError = false
    @Published var targets: [BindingTarget] = []
    @Published var binding: NativeBinding?
    @Published var bindingMessage: String?
    private var client: OwnerClient?
    private var profile: Profile?
    private var profiles: [Profile] = []
    private var approval: OwnerApproval?
    private var pendingClaim: Task<OwnerPairResult, Error>?
    private var claimAttempt: UUID?
    private var revision = UUID()
    var origin: String? { profile?.origin }
    var hasPairing: Bool { profile != nil }
    /// Keep the comparison code independent of polling messages. This is the
    /// public device identifier shown by the owner, never a pairing credential.
    var verificationCode: String? { profile.map { String($0.ownerDeviceId.prefix(8)).uppercased() } }
    var connectionKind: OwnerConnectionKind { profile?.connectionKind ?? .local }
    var connectionName: String { profile?.connectionName ?? "我的电脑" }
    var desktopId: String? { profile?.desktopId }
    private struct Profile: Codable {
        let origin: String; let ownerDeviceId: String
        var connectionKind: OwnerConnectionKind?; var connectionName: String?; var desktopId: String?
        var requestId: String?; var bindingId: String?; var noteId: String?; var label: String?; var mode: AdapterMode?
    }
    private struct SavedPairs: Codable { let version: Int; let focused: String; let profiles: [Profile] }
    private func identity(_ value: Profile) -> String { value.origin + "|" + value.ownerDeviceId }
    private var pairsURL: URL { get throws { try profileURL.deletingLastPathComponent().appendingPathComponent("owner-pairings.json") } }
    private var profileURL: URL {
        get throws { try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true).appendingPathComponent("owner-pairing.json") }
    }
    private func policy(_ address: String) throws -> ConnectionPolicy {
        #if DEBUG
        let loopback = true
        #else
        let loopback = false
        #endif
        return try ConnectionPolicy(address: address, allowsLoopbackHTTP: loopback)
    }
    func restore(checkApproval: Bool = true) async {
        do {
            let saved: Profile
            if FileManager.default.fileExists(atPath: try pairsURL.path) {
                let data = try Data(contentsOf: pairsURL)
                guard data.count <= 131072 else { throw MobileClientError.invalidResponse }
                let pairs = try JSONDecoder().decode(SavedPairs.self, from: data)
                guard pairs.version == 1, pairs.profiles.count <= 32, Set(pairs.profiles.map(identity)).count == pairs.profiles.count,
                      let focused = pairs.profiles.first(where: { identity($0) == pairs.focused }) else { throw MobileClientError.invalidResponse }
                profiles = pairs.profiles; saved = focused
            } else {
                guard FileManager.default.fileExists(atPath: try profileURL.path) else { return }
                saved = try JSONDecoder().decode(Profile.self, from: Data(contentsOf: profileURL))
                profiles = [saved]
            }
            try focus(saved)
            message = "已读取保存的连接。"
            if checkApproval { await self.checkApproval() }
        } catch { message = "配对尚未恢复，请重新申请" }
    }
    func focusConnection(_ connection: OwnerConnection, clearApproval: Bool = false) throws {
        guard let ownerDeviceId = connection.ownerDeviceId, connection.cloudSource == nil else { return }
        guard !busy else { throw OwnerShellFailure("busy", "请等当前配对检查结束。") }
        if !clearApproval, profile?.origin == connection.origin, profile?.ownerDeviceId == connection.ownerDeviceId { return }
        let saved = profiles.first(where: { $0.origin == connection.origin && $0.ownerDeviceId == connection.ownerDeviceId })
            ?? Profile(origin: connection.origin, ownerDeviceId: ownerDeviceId, connectionKind: connection.kind, connectionName: connection.name)
        try focus(saved)
        try writeProfile(saved)
        message = "请检查主人批准，或使用这个 Worka 的新配对邀请。"
    }
    private func focus(_ saved: Profile) throws {
        revision = UUID()
        let policy = try policy(saved.origin)
        let key = DeviceCredential(origin: policy.baseURL, instanceId: saved.ownerDeviceId, namespace: .owner)
        _ = try key.load(); profile = saved; client = OwnerClient(policy: policy, credential: { try key.load() })
        approved = false; needsNewInvitation = false; hasError = false; approval = nil; targets = []; binding = nil; bindingMessage = nil
    }
    func beginNewConnection() {
        guard !busy else { return }
        revision = UUID(); profile = nil; client = nil; approval = nil
        approved = false; needsNewInvitation = false; hasError = false; targets = []; binding = nil; bindingMessage = nil
        message = "扫描电脑上的二维码，或粘贴配对邀请链接。"
    }
    func ownerAdmission() throws -> (ConnectionPolicy, OwnerApproval) {
        guard approved, let profile, let client, let approval, approval.device.id == profile.ownerDeviceId else { throw OwnerShellFailure.authRequired }
        return (client.policy, approval)
    }
    @discardableResult
    func begin(link: String, label: String, devices: DeviceSession, kind: OwnerConnectionKind = .local, name: String = "我的电脑", expectedOrigin: URL? = nil) async -> Bool {
        guard !busy, !devices.connecting else { return false }
        let attempt = UUID()
        claimAttempt = attempt; busy = true; hasError = false
        defer { pendingClaim = nil; claimAttempt = nil; busy = false }
        let invitation: PairingInvitation
        do {
            #if DEBUG
            let local = true
            #else
            let local = false
            #endif
            let displayName = name.trimmingCharacters(in: .whitespacesAndNewlines)
            guard displayName.utf16.count <= 120 else { throw MobileClientError.invalidResponse }
            invitation = try PairingInvitation(link: link.trimmingCharacters(in: .whitespacesAndNewlines), allowsLoopbackHTTP: local)
            guard expectedOrigin == nil || expectedOrigin == invitation.policy.baseURL else { throw OwnerShellFailure.identityChanged }
        } catch let error as OwnerShellFailure where error.code == "identity-changed" {
            if claimAttempt == attempt { hasError = true; message = error.message }
            return false
        } catch {
            if claimAttempt == attempt { hasError = true; message = "配对链接格式不正确，请粘贴完整的邀请链接" }
            return false
        }
        do {
            let unpaired = OwnerClient(policy: invitation.policy, credential: { throw MobileClientError.invalidResponse })
            let waiting = Task { try await unpaired.claim(invitation: invitation, label: label) }
            pendingClaim = waiting
            let result = try await waiting.value
            guard claimAttempt == attempt, !waiting.isCancelled else { throw CancellationError() }
            pendingClaim = nil
            // Claiming another source must not stop the foreground source's
            // device activity. The actual committed owner handoff stops it.
            let key = DeviceCredential(origin: invitation.policy.baseURL, instanceId: result.device.id, namespace: .owner)
            try key.save(result.token)
            let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
            let saved = Profile(origin: invitation.policy.baseURL.absoluteString, ownerDeviceId: result.device.id,
                                connectionKind: kind, connectionName: name.isEmpty ? "我的电脑" : name, desktopId: invitation.desktopId)
            try writeProfile(saved)
            revision = UUID(); profile = saved
            client = OwnerClient(policy: invitation.policy, credential: { try key.load() }); approved = false; needsNewInvitation = false; hasError = false; approval = nil; targets = []; binding = nil; bindingMessage = nil
            message = "请在电脑上批准连接，核对码 \(result.device.id.prefix(8).uppercased())"
            return true
        } catch {
            if claimAttempt == attempt { hasError = true; message = "配对未完成，请重新生成邀请并重试" }
            return false
        }
    }
    func cancelPendingClaim() {
        guard let pendingClaim else { return }
        claimAttempt = nil; pendingClaim.cancel()
        // Stopping the local wait does not assert that the server rolled back
        // its claim. Never retry a potentially consumed invitation silently.
        message = "配对等待已取消，请在主人 Worka 核对是否收到申请。"
    }
    func clearError() { hasError = false }
    func checkApproval() async {
        guard !busy, let client, let profile else { return }
        let current = revision
        busy = true; defer { busy = false }
        do {
            let approval = try await client.approval()
            try Task.checkCancellation()
            guard revision == current else { return }
            guard approval.device.id == profile.ownerDeviceId else { throw MobileClientError.invalidResponse }
            self.approval = approval
            approved = approval.approved; needsNewInvitation = false
            if approved { hasError = false; message = "访问已批准。"; return }
            if !hasError { message = "等待电脑批准连接" }
        } catch {
            guard !Task.isCancelled, revision == current else { return }
            approved = false; self.approval = nil
            if case MobileClientError.http(let status) = error, [401, 403, 410].contains(status) {
                needsNewInvitation = true
                message = "连接授权已失效，请在电脑上生成新的配对邀请。"
            } else { message = "暂时无法核对连接，将在网络恢复后继续。" }
        }
    }
    /// Optional capability discovery is deliberately outside desktop admission.
    func refreshBindingTargets() async {
        guard !busy, approved, let client, let profile else { return }
        let current = revision
        busy = true; defer { busy = false }
        do {
            let targets = try await client.targets()
            try Task.checkCancellation()
            guard revision == current else { return }
            self.targets = targets
            bindingMessage = targets.isEmpty ? "创建生活助理便笺后，可在这里关联。" : "选择需要使用日历或提醒的便笺。"
            if let id = profile.bindingId {
                let binding = try await client.bindingStatus(id)
                try Task.checkCancellation()
                guard revision == current else { return }
                self.binding = binding
            }
        } catch MobileClientError.http(410) { resetExpiredRequest(); bindingMessage = "关联申请已过期，请重新申请。" }
        catch {
            guard !Task.isCancelled, revision == current else { return }
            targets = []; binding = nil; bindingMessage = "暂时无法读取便笺关联，可继续使用桌面。"
        }
    }
    func requestBinding(noteId: String, label: String, mode: AdapterMode) async {
        guard !busy, approved, let client, var saved = profile else { return }
        #if !DEBUG
        guard mode == .eventkit else { return }
        #endif
        busy = true; defer { busy = false }
        do {
            guard targets.contains(where: { $0.noteId == noteId }) else { throw MobileClientError.invalidResponse }
            if saved.requestId == nil {
                saved.requestId = UUID().uuidString.lowercased(); saved.noteId = noteId; saved.label = label; saved.mode = mode
                try DeviceCredential(origin: client.policy.baseURL, instanceId: "pending:" + saved.requestId!).save(OwnerClient.makeMobileCredential())
                profile = saved; try persist()
            }
            guard saved.noteId == noteId, saved.label == label, saved.mode == mode, let requestId = saved.requestId else { throw MobileClientError.invalidResponse }
            let secret = try DeviceCredential(origin: client.policy.baseURL, instanceId: "pending:" + requestId).load()
            let requested = try await client.requestBinding(requestId: requestId, noteId: noteId, label: label, mobileCredential: secret, mode: mode)
            guard requested.ownerDeviceId == saved.ownerDeviceId, requested.noteId == noteId else { throw MobileClientError.invalidResponse }
            saved.bindingId = requested.bindingId; profile = saved; binding = requested; try persist()
            message = "请在主人 Worka 批准与所选便笺的关联；手机权限和共享范围另行选择"
        } catch MobileClientError.http(410) { resetExpiredRequest(); message = "关联申请已过期，请重新选择便笺并申请" }
        catch { message = "关联申请未完成；使用相同设置重试会恢复同一申请" }
    }
    func checkBinding(store: EventKitReminderStore, devices: DeviceSession) async {
        guard !busy, !devices.connecting, let client, let saved = profile, let id = saved.bindingId, let requestId = saved.requestId else { return }
        busy = true
        do {
            let approved = try await client.bindingStatus(id)
            guard approved.ownerDeviceId == saved.ownerDeviceId, approved.noteId == saved.noteId else { throw MobileClientError.invalidResponse }
            binding = approved
            guard approved.status == "approved", let deviceId = approved.mobileDeviceId else { busy = false; message = "等待主人批准便笺关联"; return }
            let secret = try DeviceCredential(origin: client.policy.baseURL, instanceId: "pending:" + requestId).load()
            busy = false
            await devices.connect(address: saved.origin, token: secret, store: store, expected: (approved.mobileInstanceId, deviceId), transport: .owner, bindingRevision: approved.bindingRevision, bindingId: id)
            message = "关联已批准；请选择提醒列表及需要共享的日历"
        } catch MobileClientError.http(410) { busy = false; resetExpiredRequest(); message = "关联申请已过期，请重新选择便笺并申请" }
        catch { busy = false; message = "关联未恢复，请核对批准状态并重试" }
    }
    func bootstrap(for policy: ConnectionPolicy) async throws -> URLRequest? {
        guard let client else { return nil }
        guard client.policy.baseURL == policy.baseURL else { return nil }
        guard approved else { throw MobileClientError.invalidResponse }
        return try await client.bootstrapRequest()
    }
    private func persist() throws {
        guard let profile else { return }
        try writeProfile(profile)
    }
    private func writeProfile(_ value: Profile) throws {
        var next = profiles.filter { identity($0) != identity(value) }
        next.append(value)
        guard next.count <= 32 else { throw MobileClientError.invalidResponse }
        try JSONEncoder().encode(SavedPairs(version: 1, focused: identity(value), profiles: next)).write(to: pairsURL, options: [.atomic,.completeFileProtection])
        profiles = next
    }
    private func resetExpiredRequest() {
        guard var saved = profile else { return }
        if let requestId = saved.requestId, let client {
            try? DeviceCredential(origin: client.policy.baseURL, instanceId: "pending:" + requestId).remove()
        }
        saved.requestId = nil; saved.bindingId = nil; saved.noteId = nil; saved.label = nil; saved.mode = nil
        profile = saved; binding = nil; try? persist()
    }
}
