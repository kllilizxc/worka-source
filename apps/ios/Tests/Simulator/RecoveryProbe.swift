import SwiftUI
import WorkaMobileCore

// This separate app uses the production executor/ledger/client/Fake adapter.
// The driver terminates it only after a durable, credential-free checkpoint.
// It refuses physical devices and any non-loopback or non-Fake host.
private struct RecoveryConfig: Decodable, Sendable {
    let url: String; let instanceId: String; let deviceId: String
    let requestId: String; let mode: String; let phase: String; let token: String?
}
private struct Checkpoint: Sendable {
    let config: RecoveryConfig; let directory: URL
    func pause(_ name: String) async throws {
        guard config.phase == "begin", config.mode == name else { return }
        let data = try JSONSerialization.data(withJSONObject: ["checkpoint":name,"requestId":config.requestId])
        try data.write(to: directory.appendingPathComponent("checkpoint.json"), options: [.atomic, .completeFileProtection])
        // No cancellation or side effect can run beyond the selected checkpoint.
        while true { try await Task.sleep(for: .seconds(60)) }
    }
}
private struct PausedTransport: ReminderTransport {
    let client: MobileClient; let checkpoint: Checkpoint
    func start(_ envelope: ReminderEnvelope) async throws -> ExecutionPermit {
        try await checkpoint.pause("before-start")
        let permit = try await client.start(envelope)
        try await checkpoint.pause("after-start")
        return permit
    }
    func sendReceipt(_ record: ExecutionRecord) async throws {
        try await client.sendReceipt(record)
        try await checkpoint.pause("after-receipt")
    }
}
private struct PausedStore: ReminderStore {
    let adapterMode: AdapterMode = .fake
    let store: PersistentFakeReminderStore; let checkpoint: Checkpoint
    func save(_ envelope: ReminderEnvelope) async throws -> ReminderSaveResult {
        try await checkpoint.pause("before-save")
        let result = try await store.save(envelope)
        try await checkpoint.pause("after-save")
        return result
    }
    func reconcile(_ envelope: ReminderEnvelope, record: ExecutionRecord) async throws -> ReminderSaveResult {
        try await store.reconcile(envelope, record: record)
    }
}
@main
private struct RecoveryProbe: App {
    var body: some Scene { WindowGroup { RecoveryProbeView() } }
}
private struct RecoveryProbeView: View {
    @State private var message = "模拟器进程恢复探针：只使用 Fake 合成对象"
    var body: some View { Text(message).padding().task { await run() } }
    @MainActor private func run() async {
        #if !targetEnvironment(simulator)
        message = "拒绝在真机执行恢复探针"
        #else
        let directory: URL
        do { directory = try FileManager.default.url(for: .documentDirectory, in: .userDomainMask, appropriateFor: nil, create: true) }
        catch { message = "无法打开探针数据目录"; return }
        do {
            let config = try JSONDecoder().decode(RecoveryConfig.self, from: Data(contentsOf: directory.appendingPathComponent("recovery-fixture.json")))
            let policy = try ConnectionPolicy(address: config.url, allowsLoopbackHTTP: true)
            guard policy.baseURL.scheme == "http", policy.baseURL.host == "127.0.0.1",
                  ["begin", "resume"].contains(config.phase), UUID(uuidString: config.requestId) != nil else { throw MobileClientError.invalidResponse }
            let key = DeviceCredential(origin: policy.baseURL, instanceId: config.instanceId)
            if let token = config.token { try key.save(token) }
            let client = MobileClient(policy: policy, credential: { try key.load() })
            let info = try await client.info()
            guard info.instanceId == config.instanceId, info.deviceId == config.deviceId,
                  info.adapterMode == .fake, info.listRef == "fake-list" else { throw MobileClientError.invalidResponse }
            let folder = directory.appendingPathComponent(config.requestId)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let ledger = try ExecutionLedger(path: folder.appendingPathComponent("execution.sqlite").path)
            let store = try PersistentFakeReminderStore(path: folder.appendingPathComponent("objects.sqlite").path)
            store.setActive(true)
            let checkpoint = Checkpoint(config: config, directory: directory)
            let executor = ReminderExecutor(ledger: ledger, transport: PausedTransport(client: client, checkpoint: checkpoint),
                store: PausedStore(store: store, checkpoint: checkpoint), scope: info.scope)
            await executor.setActive(true)
            let action = try await client.action(requestId: config.requestId)
            if action.status == .pending { _ = try await executor.execute(JSONEncoder().encode(action.envelope)) }
            else if action.status == .executing || action.status == .unknown { _ = try await executor.recover(action) }
            try await executor.flushReceipts()
            let record = try await ledger.record(config.requestId), remote = try await client.action(requestId: config.requestId)
            let count = try store.objectCount(), expected: ActionStatus = config.mode == "before-save" ? .unknown : .succeeded
            let passed = record?.state == expected && record?.acknowledged == true && remote.status == expected
                && record?.attemptId == remote.attemptId && count == (config.mode == "before-save" ? 0 : 1)
            let result: [String: Any] = ["passed":passed,"mode":config.mode,"requestId":config.requestId,
                "attemptId":record?.attemptId ?? "","state":expected.rawValue,"fakeObjectCount":count,
                "simulatorOnly":true,"realEventKit":false,"modelConfigured":false]
            try JSONSerialization.data(withJSONObject: result, options: [.prettyPrinted, .sortedKeys])
                .write(to: directory.appendingPathComponent("recovery-result.json"), options: [.atomic, .completeFileProtection])
            try key.remove()
            message = passed ? "进程恢复通过，原 attempt 未重放（Fake）" : "进程恢复尚未通过"
        } catch {
            let data = try? JSONSerialization.data(withJSONObject: ["passed":false,"error":String(describing:error)])
            try? data?.write(to: directory.appendingPathComponent("recovery-result.json"), options: [.atomic, .completeFileProtection])
            message = "探针失败，请检查本机私有结果"
        }
        #endif
    }
}
