import SwiftUI
import WebKit
import WorkaMobileCore

// Includes actual App/NativePairingSession, DeviceSession and Coordinator.
// The driver handles only owner approvals and deliberate process termination.
@main private struct PairingProbe: App {
    var body: some Scene { WindowGroup { PairingProbeView() } }
}
private struct PairingProbeFixture: Decodable {
    let url: String; let phase: String; let noteId: String; let invitation: String?
}
private struct PairingProbeProfile: Decodable {
    let origin: String; let ownerDeviceId: String; let requestId: String?; let bindingId: String?
}
private enum PairingProbeError: Error { case invalidFixture, timeout, unexpectedState }
private struct PairingProbeWebView: UIViewRepresentable {
    let view: WKWebView
    func makeUIView(context: Context) -> WKWebView { view }
    func updateUIView(_ view: WKWebView, context: Context) {}
}
private struct PairingProbeView: View {
    @State private var message = "实际原生配对：专用模拟器 / Fake"
    @State private var view: WKWebView?
    @State private var loading = false
    @State private var pageError: String?
    var body: some View {
        VStack { Text(message).padding(); if let view { PairingProbeWebView(view: view) } }
            .task { await run() }
    }
    @MainActor private func run() async {
        #if !targetEnvironment(simulator)
        message = "拒绝在真机执行配对探针"
        #else
        guard let documents = try? FileManager.default.url(for: .documentDirectory, in: .userDomainMask, appropriateFor: nil, create: true),
              let support = try? FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true) else { return }
        let configURL = documents.appendingPathComponent("pairing-fixture.json")
        let profileURL = support.appendingPathComponent("owner-pairing.json")
        let devices = DeviceSession(dataDirectory: documents.appendingPathComponent("devices"))
        let pairing = NativePairingSession()
        var mounted: (WKWebView, WorkbenchView.Coordinator)?
        var checks: [String: Bool] = [:]
        var result: [String: Any] = ["passed":false,"ordinaryAppButtons":false]
        var connectedInstance: String?
        do {
            let fixture = try JSONDecoder().decode(PairingProbeFixture.self, from: Data(contentsOf: configURL))
            let policy = try ConnectionPolicy(address: fixture.url, allowsLoopbackHTTP: true)
            guard policy.baseURL.scheme == "http", policy.baseURL.host == "127.0.0.1",
                  UUID(uuidString: fixture.noteId)?.uuidString.lowercased() == fixture.noteId,
                  ["begin","restore","cleanup"].contains(fixture.phase) else { throw PairingProbeError.invalidFixture }
            func saved() throws -> PairingProbeProfile {
                let value = try JSONDecoder().decode(PairingProbeProfile.self, from: Data(contentsOf: profileURL))
                guard value.origin == policy.baseURL.absoluteString else { throw PairingProbeError.invalidFixture }
                return value
            }
            let store = try EventKitReminderStore(mappingURL: documents.appendingPathComponent("lists.json"))
            if fixture.phase == "begin" {
                guard !FileManager.default.fileExists(atPath: profileURL.path), let invitation = fixture.invitation,
                      try PairingInvitation(link: invitation, allowsLoopbackHTTP: true).policy.baseURL == policy.baseURL else { throw PairingProbeError.invalidFixture }
                await pairing.begin(link: invitation, label: "Synthetic simulator pairing", devices: devices)
                guard pairing.hasPairing, !pairing.approved else { throw PairingProbeError.unexpectedState }
                let owner = try saved()
                checks["ownerRequestPersisted"] = true
                try checkpoint("owner-requested", owner: owner, checks: checks, at: documents)
                try await signal("owner-approved", at: documents)
                await pairing.checkApproval()
                guard pairing.approved, pairing.targets.contains(where: { $0.noteId == fixture.noteId }) else { throw PairingProbeError.unexpectedState }
                checks["ownerApprovedTargets"] = true
                await pairing.requestBinding(noteId: fixture.noteId, label: "Synthetic simulator pairing", mode: .fake)
                guard let first = pairing.binding, first.status == "pending", first.noteId == fixture.noteId,
                      first.adapterMode == .fake else { throw PairingProbeError.unexpectedState }
                await pairing.requestBinding(noteId: fixture.noteId, label: "Synthetic simulator pairing", mode: .fake)
                guard pairing.binding?.bindingId == first.bindingId else { throw PairingProbeError.unexpectedState }
                checks["bindingRetrySameRequest"] = true
                let pending = try saved()
                guard pending.requestId != nil, pending.bindingId == first.bindingId else { throw PairingProbeError.unexpectedState }
                checks["pendingBindingPersisted"] = true
                try checkpoint("binding-requested", owner: pending, checks: checks, at: documents)
                message = "关联申请已持久化，等待驱动终止进程"
                return
            }
            if fixture.phase == "restore" {
                let prior = try saved()
                await pairing.restore()
                guard pairing.approved, let binding = pairing.binding, binding.status == "approved",
                      binding.bindingId == prior.bindingId, binding.noteId == fixture.noteId, binding.adapterMode == .fake,
                      binding.mobileDeviceId != nil else { throw PairingProbeError.unexpectedState }
                checks["ownerAndBindingRestored"] = true
                await pairing.checkBinding(store: store, devices: devices)
                guard devices.adapterMode == .fake, devices.message == "设备已连接" else { throw PairingProbeError.unexpectedState }
                connectedInstance = binding.mobileInstanceId
                checks["actualDeviceSessionConnected"] = true
                let request = try await pairing.bootstrap(for: policy)
                guard let request, request.httpMethod == "POST", request.url?.path == "/remote/v1/native/web-session",
                      request.url?.query == nil, request.url?.fragment == nil, request.value(forHTTPHeaderField: "Authorization") == nil else { throw PairingProbeError.unexpectedState }
                checks["nativeBootstrapPostBody"] = true
                let parent = WorkbenchView(policy: policy, loading: $loading, error: $pageError,
                    bootstrap: { try await pairing.bootstrap(for: policy) },
                    clientInfo: { ["protocolVersion":1,"adapterMode":devices.adapterMode.rawValue] },
                    openSettings: {}, loadAction: { id in try await devices.fetchActionForDisplay(id) }, showTasks: {})
                let coordinator = WorkbenchView.Coordinator(parent)
                let configuration = WKWebViewConfiguration(); configuration.websiteDataStore = .nonPersistent()
                configuration.userContentController.addScriptMessageHandler(coordinator, contentWorld: .page, name: "workaMobile")
                let webView = WKWebView(frame: .zero, configuration: configuration)
                webView.navigationDelegate = coordinator; view = webView; mounted = (webView, coordinator)
                webView.load(request)
                try await eventually { !webView.isLoading && webView.url?.absoluteString == policy.workbenchURL.absoluteString }
                let response = try await script(webView, """
                    try{const result=await window.webkit.messageHandlers.workaMobile.postMessage({method:'getClientInfo'});
                        return JSON.stringify({trusted:result.protocolVersion===1&&result.adapterMode==='fake',path:location.pathname,query:location.search,hash:location.hash})}
                    catch{return JSON.stringify({trusted:false})}
                    """)
                guard response["trusted"] as? Bool == true, response["path"] as? String == "/workbench/",
                      response["query"] as? String == "", response["hash"] as? String == "" else { throw PairingProbeError.unexpectedState }
                checks["realWKOwnerBootstrapAndBridge"] = true
                try checkpoint("connected", owner: prior, checks: checks, at: documents)
                try await signal("owner-revoked", at: documents)
                await pairing.checkApproval()
                guard !pairing.approved else { throw PairingProbeError.unexpectedState }
                do { _ = try await pairing.bootstrap(for: policy); throw PairingProbeError.unexpectedState }
                catch is MobileClientError { checks["revokedOwnerBootstrapRejected"] = true }
                let deviceKey = DeviceCredential(origin: policy.baseURL, instanceId: binding.mobileInstanceId)
                let mobile = MobileClient(policy: policy, credential: { try deviceKey.load() }, transport: .owner, bindingRevision: binding.bindingRevision)
                do { _ = try await mobile.info(); throw PairingProbeError.unexpectedState }
                catch MobileClientError.http(401) { checks["revokedMobileInfoRejected"] = true }
                let folder = documents.appendingPathComponent("devices/" + binding.mobileInstanceId + "/" + binding.mobileDeviceId!)
                guard try PersistentFakeReminderStore(path: folder.appendingPathComponent("fake-objects.sqlite").path).objectCount() == 0 else { throw PairingProbeError.unexpectedState }
                checks["noReminderExecuted"] = true
            }
            result = ["passed":true,"phase":fixture.phase,"checks":checks,"actualNativePairingSession":true,"actualDeviceSession":true,
                "ordinaryAppButtons":false,"modelConfigured":false,"realEventKit":false,"fakeObjectCount":0]
        } catch {
            result = ["passed":false,"checks":checks,"error":String(describing:error),"ordinaryAppButtons":false]
            if let mounted { result["webDiagnostic"] = ["path":mounted.0.url?.path ?? "","loading":mounted.0.isLoading,"navigationError":pageError ?? ""] }
        }
        if let mounted { WorkbenchView.dismantleUIView(mounted.0, coordinator: mounted.1) }
        var cleanup = true
        if connectedInstance == nil, let data = try? Data(contentsOf: documents.appendingPathComponent("devices/device-binding.json")),
           let record = try? JSONSerialization.jsonObject(with: data) as? [String: Any] { connectedInstance = record["instanceId"] as? String }
        do { try await devices.preparePageChange(URL(string: "http://127.0.0.1/")!, force: true) } catch { cleanup = false }
        // Read metadata from this probe's own container only. Values are never
        // posted to WebKit or returned in public output.
        if let saved = try? JSONDecoder().decode(PairingProbeProfile.self, from: Data(contentsOf: profileURL)),
           let policy = try? ConnectionPolicy(address: saved.origin, allowsLoopbackHTTP: true), policy.baseURL.host == "127.0.0.1" {
            do { try DeviceCredential(origin: policy.baseURL, instanceId: saved.ownerDeviceId, namespace: .owner).remove() } catch { cleanup = false }
            if let id = saved.requestId { do { try DeviceCredential(origin: policy.baseURL, instanceId: "pending:" + id).remove() } catch { cleanup = false } }
            if let id = connectedInstance { do { try DeviceCredential(origin: policy.baseURL, instanceId: id).remove() } catch { cleanup = false } }
        }
        for file in [profileURL, configURL] where FileManager.default.fileExists(atPath: file.path) {
            do { try FileManager.default.removeItem(at: file) } catch { cleanup = false }
        }
        result["cleanupComplete"] = cleanup
        if !cleanup { result["passed"] = false }
        if let data = try? JSONSerialization.data(withJSONObject: result, options: [.prettyPrinted,.sortedKeys]) {
            try? data.write(to: documents.appendingPathComponent("pairing-result.json"), options: [.atomic,.completeFileProtection])
        }
        message = result["passed"] as? Bool == true ? "原生配对状态验证通过；普通按钮待验" : "配对探针失败，请检查私有结果"
        #endif
    }
    private func checkpoint(_ stage: String, owner: PairingProbeProfile, checks: [String: Bool], at directory: URL) throws {
        var value: [String: Any] = ["stage":stage,"ownerDeviceId":owner.ownerDeviceId,"checks":checks]
        if let id = owner.bindingId { value["bindingId"] = id }
        try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
            .write(to: directory.appendingPathComponent("pairing-checkpoint.json"), options: [.atomic,.completeFileProtection])
    }
    @MainActor private func signal(_ name: String, at directory: URL) async throws {
        try await eventually { FileManager.default.fileExists(atPath: directory.appendingPathComponent(name).path) }
    }
    @MainActor private func eventually(_ condition: () -> Bool) async throws {
        let deadline = Date().addingTimeInterval(45)
        while !condition() { guard Date() < deadline else { throw PairingProbeError.timeout }; try await Task.sleep(for: .milliseconds(50)) }
    }
    @MainActor private func script(_ view: WKWebView, _ source: String) async throws -> [String: Any] {
        let text: String = try await withCheckedThrowingContinuation { continuation in
            view.callAsyncJavaScript(source, arguments: [:], in: nil, in: .page) { result in
                switch result {
                case .success(let value):
                    guard let text = value as? String else { continuation.resume(throwing: PairingProbeError.unexpectedState); return }
                    continuation.resume(returning: text)
                case .failure(let error): continuation.resume(throwing: error)
                }
            }
        }
        guard let result = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any] else { throw PairingProbeError.unexpectedState }
        return result
    }
}
