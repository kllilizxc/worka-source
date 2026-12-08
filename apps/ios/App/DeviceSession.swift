import SwiftUI
import WorkaMobileCore

@MainActor
final class DeviceSession: ObservableObject {
    private let dataDirectory: URL?
    init(dataDirectory: URL? = nil) { self.dataDirectory = dataDirectory }
    @Published var adapterMode: AdapterMode = .eventkit
    @Published var fakeFailure = "none" {
        didSet { fakeStore?.failurePoint = fakeFailure == "before" ? .beforeSave : fakeFailure == "after" ? .afterSave : .none }
    }
    private var fakeStore: PersistentFakeReminderStore?
    @Published var message = "设备尚未连接"
    @Published var actions: [RemoteAction] = []
    @Published private var history: [String: RemoteAction] = [:]
    @Published private var historyCursor: String?
    @Published private(set) var loadingHistory = false
    private var historyLoaded = false
    var hasMoreHistory: Bool { historyCursor != nil }
    var visibleActions: [RemoteAction] {
        var combined = history
        for action in actions { combined[action.envelope.requestId] = action }
        return combined.values.sorted { $0.envelope.createdAt == $1.envelope.createdAt ? $0.envelope.requestId < $1.envelope.requestId : $0.envelope.createdAt > $1.envelope.createdAt }
    }
    private func clearHistory() { history = [:]; historyCursor = nil; historyLoaded = false; loadingHistory = false }
    func loadHistory() async {
        guard !connecting, !loadingHistory, let client, let cursor = historyCursor else { return }
        loadingHistory = true
        defer { if self.client === client { loadingHistory = false } }
        do {
            let page = try await client.actionPage(before: cursor)
            guard self.client === client else { return }
            for action in actions { history[action.envelope.requestId] = action }
            for action in page.actions { history[action.envelope.requestId] = action }
            historyCursor = page.nextCursor; historyLoaded = true
        } catch { if self.client === client { taskFeedback = "历史任务加载失败，请重试" } }
    }
    @Published var local: [String: ExecutionRecord] = [:]
    @Published var connecting = false
    @Published var selectedList = ""
    @Published var calendarMessage = "尚未提供日程"
    @Published var calendarBusy = false
    @Published var cancelling: Set<String> = []
    @Published var focusedRequestId: String?
    @Published var taskFeedback: String?
    private var client: MobileClient?
    private var executor: ReminderExecutor?
    private var poller: ForegroundPoller?
    private var ledger: ExecutionLedger?
    private var store: EventKitReminderStore?
    private var foreground = false
    private var requestedForeground = false
    private var ownerHandoff: Task<Void, Never>?
    private var ownerGeneration = UUID()
    private var info: MobileInfo?
    private var connectionURL: URL?
    private var directory: URL {
        get throws {
            if let dataDirectory { return dataDirectory }
            return try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        }
    }
    private struct BindingRecord: Codable { let origin: String; let instanceId: String; let deviceId: String; let listRef: String; var transport: MobileTransport?; var bindingRevision: Int?; var bindingId: String?; var lastVerifiedInfo: MobileInfo? }
    private var mobileTransport: MobileTransport = .loopback
    private var mobileBindingId: String?

    func setForeground(_ value: Bool) {
        requestedForeground = value
        foreground = value && ownerHandoff == nil
        store?.setActive(foreground); fakeStore?.setActive(foreground)
        Task {
            if foreground { try? await purgeArchivedLedgers() }
            await executor?.setActive(foreground)
            await poller?.setActive(foreground)
        }
    }
    /// Immediately suspends old-source capabilities at a committed handoff.
    /// An already-started upload may finish, but cannot reactivate the old poller.
    func committedPageChange(_ origin: URL) {
        ownerGeneration = UUID()
        ownerHandoff?.cancel()
        foreground = false; store?.setActive(false); fakeStore?.setActive(false)
        ownerHandoff = Task { @MainActor in
            await executor?.setActive(false)
            await poller?.setActive(false)
            while connecting || calendarBusy {
                do { try await Task.sleep(for: .milliseconds(50)) } catch { return }
            }
            guard !Task.isCancelled else { return }
            do { try await preparePageChange(origin) }
            catch { message = "设备关联清理未完成，请重新连接设备。" }
            guard !Task.isCancelled else { return }
            ownerHandoff = nil; setForeground(requestedForeground)
        }
    }
    func preparePageChange(_ origin: URL, force: Bool = false) async throws {
        guard !connecting, !calendarBusy else { throw ExecutorError.busy }
        guard let previous = connectionURL, force || previous != origin else { return }
        connecting = true; defer { connecting = false }
        store?.setActive(false); fakeStore?.setActive(false)
        await executor?.setActive(false)
        await poller?.shutdown()
        client = nil; executor = nil; poller = nil; ledger = nil; fakeStore = nil; info = nil; connectionURL = nil
        actions = []; clearHistory(); local = [:]; selectedList = ""; taskFeedback = nil
        let file = try directory.appendingPathComponent("device-binding.json")
        if FileManager.default.fileExists(atPath: file.path) { try FileManager.default.removeItem(at: file) }
        message = "实例已切换，请重新连接原生设备并选择范围"
    }
    func fetchActionForDisplay(_ requestId: String, from origin: URL) async throws {
        guard !connecting, connectionURL == origin, let client, let info else { throw MobileClientError.invalidResponse }
        let action = try await client.action(requestId: requestId)
        let payload = action.envelope.payload
        guard self.client === client, connectionURL == origin, action.envelope.requestId == requestId,
              payload.instanceId == info.instanceId, payload.deviceId == info.deviceId, payload.noteId == info.noteId,
              action.envelope.payloadHash == payload.payloadHash else { throw MobileClientError.invalidResponse }
        actions.removeAll { $0.envelope.requestId == requestId }; actions.insert(action, at: 0)
        focusedRequestId = requestId
    }
    func refresh() { Task { await poller?.refresh() } }
    func cancel(_ action: RemoteAction) async {
        let id = action.envelope.requestId
        guard let client, !connecting, action.status == .pending, !cancelling.contains(id) else { return }
        cancelling.insert(id); defer { cancelling.remove(id) }
        do {
            try await client.cancel(requestId: id)
            guard self.client === client else { return }
            taskFeedback = "已取消待执行任务"
            await poller?.refresh()
        } catch MobileClientError.http(409) {
            guard self.client === client else { return }
            taskFeedback = "任务已开始或状态已变化，未取消。请刷新核对结果。"
            await poller?.refresh()
        } catch {
            guard self.client === client else { return }
            taskFeedback = "取消结果未确认，请刷新核对；不要据此重新创建提醒。"
        }
    }
    func restore(store: EventKitReminderStore, expectedOrigin: URL? = nil) async {
        guard client == nil, !connecting else { return }
        let generation = ownerGeneration
        try? await purgeArchivedLedgers()
        do {
            let file = try directory.appendingPathComponent("device-binding.json")
            guard FileManager.default.fileExists(atPath: file.path) else { return }
            let binding = try JSONDecoder().decode(BindingRecord.self, from: Data(contentsOf: file))
            guard generation == ownerGeneration else { return }
            guard expectedOrigin == nil || binding.origin == expectedOrigin?.absoluteString else { message = "当前桌面尚未关联设备能力"; return }
            let policy = try makePolicy(binding.origin)
            let token = try DeviceCredential(origin: policy.baseURL, instanceId: binding.instanceId).load()
            await connect(address: binding.origin, token: token, store: store, expected: (binding.instanceId, binding.deviceId), restoredList: binding.listRef, transport: binding.transport ?? .loopback, bindingRevision: binding.bindingRevision, bindingId: binding.bindingId, restoredInfo: binding.lastVerifiedInfo, expectedOwnerGeneration: generation)
        } catch { message = "设备连接未恢复，请重新填写凭据" }
    }
    func connect(address: String, token: String, store: EventKitReminderStore,
                 expected: (String, String)? = nil, restoredList: String = "", transport: MobileTransport = .loopback,
                 bindingRevision: Int? = nil, bindingId: String? = nil, restoredInfo: MobileInfo? = nil, expectedOwnerGeneration: UUID? = nil) async {
        guard expectedOwnerGeneration == nil || expectedOwnerGeneration == ownerGeneration else { return }
        guard !connecting, !calendarBusy else { return }
        connecting = true; defer { connecting = false }
        self.store?.setActive(false); fakeStore?.setActive(false)
        await executor?.setActive(false)
        await poller?.shutdown()
        poller = nil; client = nil; executor = nil; ledger = nil; fakeStore = nil; actions = []; clearHistory(); local = [:]; taskFeedback = nil
        message = "正在验证设备连接…"
        do {
            let policy = try makePolicy(address)
            let info: MobileInfo
            if let restoredInfo {
                // Historical metadata enables only reconciliation. Polling must
                // obtain live authorization before any new execution.
                guard restoredInfo.protocolVersion == 1,
                      UUID(uuidString: restoredInfo.instanceId)?.uuidString.lowercased() == restoredInfo.instanceId,
                      UUID(uuidString: restoredInfo.deviceId)?.uuidString.lowercased() == restoredInfo.deviceId,
                      transport != .owner || (restoredInfo.mobileTransportVersion == 1 && restoredInfo.bindingRevision == bindingRevision && (bindingRevision ?? 0) > 0)
                else { throw MobileClientError.invalidResponse }
                info = restoredInfo
            } else {
                let handshake = MobileClient(policy: policy, credential: { token }, transport: transport, bindingRevision: bindingRevision)
                info = try await handshake.info()
            }
            if let expected, expected.0 != info.instanceId || expected.1 != info.deviceId { throw MobileClientError.invalidResponse }
            #if !DEBUG
            guard (info.adapterMode ?? .eventkit) == .eventkit else { throw ExecutorError.wrongAdapter }
            #endif
            let credential = DeviceCredential(origin: policy.baseURL, instanceId: info.instanceId)
            try credential.save(token)
            let client = MobileClient(policy: policy, credential: { try credential.load() }, transport: transport, bindingRevision: info.bindingRevision,
                saveCleanup: { id, value in
                    var stored = value; stored.bindingId = bindingId
                    let key = DeviceCredential(origin: policy.baseURL, instanceId: info.instanceId + ":" + id, namespace: .cleanup)
                    try key.save(String(decoding: JSONEncoder().encode(stored), as: UTF8.self))
                }, loadCleanup: { id in
                    let key = DeviceCredential(origin: policy.baseURL, instanceId: info.instanceId + ":" + id, namespace: .cleanup)
                    let data: String
                    do { data = try key.load() } catch let error as CredentialError where error.status == -25300 { return nil }
                    let value = try JSONDecoder().decode(CleanupAuthorization.self, from: Data(data.utf8))
                    return value.bindingId == bindingId ? value : nil
                })
            let folder = try directory.appendingPathComponent(info.instanceId + "/" + info.deviceId)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let ledger = try ExecutionLedger(path: folder.appendingPathComponent("execution.sqlite").path)
            self.client = client; self.info = info; self.connectionURL = policy.baseURL
            mobileTransport = transport; mobileBindingId = bindingId
            self.ledger = ledger; self.store = store; adapterMode = info.adapterMode ?? .eventkit
            #if DEBUG
            if adapterMode == .fake { fakeStore = try PersistentFakeReminderStore(path: folder.appendingPathComponent("fake-objects.sqlite").path); fakeFailure = "none" }
            #endif
            selectedList = restoredList == info.listRef ? restoredList : ""
            calendarMessage = (info.calendarRefs ?? []).isEmpty ? "尚未提供日程" : "服务器保留已选日历范围；重新选择并同步可更新快照，也可停止共享"
            try await retireLocalDetails(ledger)
            for record in try await ledger.records() {
                guard let data = try await ledger.preparedEnvelope(record.requestId) else { continue }
                let envelope = try JSONDecoder().decode(ReminderEnvelope.self, from: data)
                guard envelope.payload.instanceId == info.instanceId, envelope.payload.deviceId == info.deviceId,
                      envelope.payload.noteId == info.noteId, envelope.requestId == record.requestId,
                      envelope.payloadHash == record.payloadHash, envelope.payload.payloadHash == record.payloadHash else { throw LedgerError.conflict }
                local[record.requestId] = record
                actions.append(RemoteAction(envelope: envelope, adapterMode: record.adapterMode, status: record.state, attemptId: record.attemptId))
            }
            try persistBinding()
            await startPolling()
        } catch MobileClientError.protocolMismatch { message = "宿主机与 App 的手机协议版本不一致，请更新后重新连接" }
        catch { message = "设备连接失败，请核对地址与专用设备凭据" }
    }
    func chooseList(_ reference: String) async {
        guard !connecting, !calendarBusy, let client, let store, adapterMode == .fake || store.hasReminderAccess else { message = "请先连接设备并开启提醒权限"; return }
        connecting = true; defer { connecting = false }
        store.setActive(false); fakeStore?.setActive(false)
        await executor?.setActive(false); await poller?.shutdown(); poller = nil
        do {
            if adapterMode == .fake {
                guard reference == "fake-list" else { throw EventStoreError.invalidList }
            } else {
                guard try store.writableLists().contains(where: { $0.id == reference }) else { throw EventStoreError.invalidList }
            }
            try await client.setList(reference)
            let current = try await client.info()
            guard current.instanceId == info?.instanceId, current.deviceId == info?.deviceId else { throw MobileClientError.invalidResponse }
            info = current; selectedList = reference
            try persistBinding()
            await startPolling()
        } catch { message = "列表同步失败，已停止自动执行，请重试选择列表" }
    }
    func shareCalendars(_ references: Set<String>, includeLocation: Bool) async {
        guard !calendarBusy, !connecting, foreground, let client, let store else { calendarMessage = "请先连接设备，并保持 App 在前台"; return }
        guard adapterMode == .eventkit else { calendarMessage = "Fake 设备不读取系统日历"; return }
        calendarBusy = true; defer { calendarBusy = false }
        do {
            if !references.isEmpty { guard store.hasCalendarAccess else { throw EventStoreError.permissionDenied } }
            // Scope is committed before capture. A failed read never replaces an
            // old snapshot with a misleading successful empty result.
            try await client.setCalendarScope(references, includeLocation: includeLocation)
            let current = try await client.info()
            guard current.instanceId == info?.instanceId, current.deviceId == info?.deviceId else { throw MobileClientError.invalidResponse }
            info = current; await executor?.setScope(current.scope)
            if references.isEmpty { calendarMessage = "已停止共享日历，服务器快照已清除"; return }
            guard foreground else { calendarMessage = "范围已更新，请回到前台重新同步"; return }
            let now = Date()
            let snapshot = try store.captureCalendars(references: references, rangeStart: now, rangeEnd: now.addingTimeInterval(7 * 86400), timeZone: TimeZone.current.identifier, scopeRevision: current.scopeRevision, includeLocation: includeLocation)
            try await client.sendSnapshot(snapshot)
            calendarMessage = snapshot.events.isEmpty ? "同步成功：所选日历未来 7 天为空" : "已同步未来 7 天的 \(snapshot.events.count) 项日程"
        } catch SnapshotError.tooManyEvents { calendarMessage = "超过 200 项，请减少选中的日历后重试" }
        catch SnapshotError.tooLarge { calendarMessage = "日程内容过多，请减少选中的日历后重试" }
        catch EventStoreError.permissionDenied { calendarMessage = "日历权限未开启，未上传日程" }
        catch { calendarMessage = "日历同步失败，请检查连接、权限与所选日历后重试" }
    }
    #if DEBUG
    func shareSyntheticCalendar() async {
        guard adapterMode == .fake, !connecting, !calendarBusy, foreground, let client else { return }
        calendarBusy = true; defer { calendarBusy = false }
        do {
            try await client.setCalendarScope(["fake-calendar"], includeLocation: false)
            let current = try await client.info()
            guard current.instanceId == info?.instanceId, current.deviceId == info?.deviceId, current.adapterMode == .fake else { throw MobileClientError.invalidResponse }
            info = current; await executor?.setScope(current.scope)
            let now = Date(), formatter = ISO8601DateFormatter()
            let event = CalendarSnapshot.Event(itemRef: "fake-event", title: "合成日程：模拟器验证会议", start: formatter.string(from: now.addingTimeInterval(3600)), end: formatter.string(from: now.addingTimeInterval(7200)), timeZone: "UTC", allDay: false, calendarName: "Fake 合成日历")
            let snapshot = try CalendarSnapshot(capturedAt: now, rangeStart: now, rangeEnd: now.addingTimeInterval(7 * 86400), timeZone: "UTC", scopeRevision: current.scopeRevision, events: [event])
            try await client.sendSnapshot(snapshot)
            calendarMessage = "已上传 1 项合成日程（Fake，未读取系统日历）"
        } catch { calendarMessage = "合成日历同步失败，请检查连接后重试" }
    }
    #endif
    private func persistBinding() throws {
        guard let info, let origin = connectionURL else { return }
        let record = BindingRecord(origin: origin.absoluteString, instanceId: info.instanceId, deviceId: info.deviceId, listRef: selectedList, transport: mobileTransport, bindingRevision: info.bindingRevision, bindingId: mobileBindingId, lastVerifiedInfo: info)
        try JSONEncoder().encode(record).write(to: directory.appendingPathComponent("device-binding.json"), options: [.atomic, .completeFileProtection])
    }
    private func startPolling() async {
        guard let client, let ledger, let store, let info else { return }
        let executionStore: any ReminderStore
        if let fakeStore { executionStore = fakeStore; fakeStore.setActive(foreground) }
        else { executionStore = store }
        let executor = ReminderExecutor(ledger: ledger, transport: client, store: executionStore, scope: info.scope)
        await executor.setExecutionAuthorized(false)
        self.executor = executor
        store.setActive(foreground); await executor.setActive(foreground)
        let poller = ForegroundPoller { [weak self] in try await self?.poll() }
        self.poller = poller; await poller.setActive(foreground)
        message = "设备已连接"
    }
    private func poll() async throws {
        guard foreground, let client, let ledger, let executor, let store else { return }
        do {
            try await retireLocalDetails(ledger)
            for record in try await ledger.recoveryRecords() {
                guard foreground else { return }
                local[record.requestId] = try await executor.reconcile(record.requestId)
            }
            try await executor.flushReceipts()
            for record in try await ledger.records() { local[record.requestId] = record }
            guard foreground else { return }
            let current = try await client.info()
            guard self.client === client, current.instanceId == info?.instanceId, current.deviceId == info?.deviceId,
                  current.noteId == info?.noteId, current.adapterMode == info?.adapterMode else { throw MobileClientError.invalidResponse }
            await executor.setExecutionAuthorized(true)
            if adapterMode == .eventkit && !store.hasCalendarAccess && !(current.calendarRefs ?? []).isEmpty && !calendarBusy {
                try await client.setCalendarScope([], includeLocation: false)
                calendarMessage = "日历权限已关闭，服务器快照已清除"
                info = try await client.info()
                await executor.setScope(info!.scope)
                return
            }
            info = current; await executor.setScope(current.scope)
            try persistBinding()
            let batch = try await client.pollActions(previous: visibleActions)
            let remote = batch.actions
            guard foreground else { return }
            guard self.client === client else { return }
            for action in remote where history[action.envelope.requestId] != nil { history[action.envelope.requestId] = action }
            if !historyLoaded { historyCursor = batch.nextCursor }
            actions = remote
            let canExecute = (adapterMode == .fake || store.hasReminderAccess) && !selectedList.isEmpty && selectedList == current.listRef
            message = canExecute ? "设备已连接，正在同步任务" : "设备已连接，等待提醒权限或列表设置"
            if !canExecute, let origin = connectionURL, let blocked = remote.first(where: { $0.status == .pending }) {
                await NativeNotificationManager.shared.deliverBlockedDeviceAction(
                    origin: origin,
                    requestId: blocked.envelope.requestId,
                    title: blocked.envelope.payload.params.title
                )
            }
            for action in remote {
                guard foreground else { break }
                let id = action.envelope.requestId
                if canExecute {
                    if action.status == .pending {
                        do { local[id] = try await executor.execute(JSONEncoder().encode(action.envelope)) }
                        catch { message = "有任务未执行：许可、范围或有效期需要核对" }
                    } else if action.status == .executing || action.status == .unknown {
                        do { if let recovered = try await executor.recover(action) { local[id] = recovered } }
                        catch { message = "有任务恢复未完成，保留原记录并稍后核对" }
                    }
                }
                if let record = try await ledger.record(id) { local[id] = record }
            }
            try await executor.flushReceipts()
            for action in remote {
                if let record = try await ledger.record(action.envelope.requestId) { local[action.envelope.requestId] = record }
            }
        } catch {
            await executor.setExecutionAuthorized(false)
            if case MobileClientError.http(let status) = error, status == 401 || status == 403 {
                message = "设备授权已失效；停止新任务，保留原动作结果与有限收尾"
            } else if case MobileClientError.protocolMismatch = error {
                message = "手机协议版本不一致；停止新任务，请更新宿主机与 App"
            } else { message = "设备同步失败，保留本机结果并稍后重试" }
            throw error
        }
    }
    private func retireLocalDetails(_ ledger: ExecutionLedger) async throws {
        let retired = Set(try await ledger.purgeTerminalDetails())
        actions.removeAll { retired.contains($0.envelope.requestId) }
        history = history.filter { !retired.contains($0.key) }
        if let origin = connectionURL, let instanceId = info?.instanceId {
            for id in retired { try? DeviceCredential(origin: origin, instanceId: instanceId + ":" + id, namespace: .cleanup).remove() }
        }
    }
    // Old instance folders also get maintenance when the App returns, even if
    // the user now connects to a different host. Never traverse symlinks or
    // arbitrary Application Support entries. Current state is handled by poll.
    func purgeArchivedLedgers(now: Date = Date()) async throws {
        let keys: Set<URLResourceKey> = [.isDirectoryKey, .isSymbolicLinkKey]
        let root = try directory
        for instance in try FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: Array(keys)) {
            guard UUID(uuidString: instance.lastPathComponent) != nil else { continue }
            let instanceKind = try instance.resourceValues(forKeys: keys)
            guard instanceKind.isDirectory == true, instanceKind.isSymbolicLink != true else { continue }
            for device in try FileManager.default.contentsOfDirectory(at: instance, includingPropertiesForKeys: Array(keys)) {
                guard UUID(uuidString: device.lastPathComponent) != nil,
                      !(ledger != nil && info?.instanceId == instance.lastPathComponent && info?.deviceId == device.lastPathComponent) else { continue }
                let deviceKind = try device.resourceValues(forKeys: keys)
                guard deviceKind.isDirectory == true, deviceKind.isSymbolicLink != true else { continue }
                let file = device.appendingPathComponent("execution.sqlite")
                guard FileManager.default.fileExists(atPath: file.path),
                      try file.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey]).isRegularFile == true,
                      try file.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink != true else { continue }
                let archived = try ExecutionLedger(path: file.path)
                try await archived.purgeTerminalDetails(now: now)
            }
        }
    }
    func status(_ action: RemoteAction) -> String {
        let record = local[action.envelope.requestId]
        let fake = (record?.adapterMode ?? action.adapterMode ?? .eventkit) == .fake
        if record?.state == .succeeded && record?.acknowledged == false { return fake ? "合成对象已保存，等待回传（Fake）" : "已创建，等待回传" }
        switch record?.state ?? action.status {
        case .draft: return "建议待同意"
        case .pending: return "待执行"
        case .executing: return "执行中，等待结果"
        case .succeeded: return fake ? "合成创建成功（Fake，未写系统提醒）" : "已创建"
        case .rejected: return "已拒绝"
        case .failed: return "未创建"
        case .cancelled: return "已取消"
        case .expired: return "已过期，未执行"
        case .unknown: return "结果不明，待核对"
        }
    }
    private func makePolicy(_ address: String) throws -> ConnectionPolicy {
        #if DEBUG
        let local = true
        #else
        let local = false
        #endif
        return try ConnectionPolicy(address: address, allowsLoopbackHTTP: local)
    }
}
