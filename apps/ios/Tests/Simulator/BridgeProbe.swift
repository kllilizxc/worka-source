import SwiftUI
import WebKit
import WorkaMobileCore

// The generated target includes the actual App source without its @main marker.
// This fixture wires its unmodified WorkbenchView.Coordinator into a real WK view;
// it tests message dispatch, origins and dismantling, not ordinary App buttons.
@main
private struct BridgeProbe: App {
    var body: some Scene { WindowGroup { BridgeProbeView() } }
}
private struct BridgeFixture: Decodable, Sendable {
    let url: String; let token: String; let instanceId: String
    let deviceId: String; let noteId: String; let requestId: String
}
private struct AttachedBridgeView: UIViewRepresentable {
    let view: WKWebView
    func makeUIView(context: Context) -> WKWebView { view }
    func updateUIView(_ view: WKWebView, context: Context) {}
}
private enum BridgeProbeFailure: Error { case invalidFixture, timeout, invalidReply }
@MainActor
private final class ChildBridgeReporter: NSObject, WKScriptMessageHandler {
    let path: String
    var result: (handlerPresent: Bool, rejected: Bool)?
    init(url: URL) { path = url.standardized.path }
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard !message.frameInfo.isMainFrame, message.frameInfo.request.url?.standardized.path == path,
              let value = message.body as? [String: Any], let present = value["handlerPresent"] as? Bool,
              let rejected = value["rejected"] as? Bool else { return }
        result = (present, rejected)
    }
}
private struct BridgeProbeView: View {
    @State private var message = "真实 WK 桥探针：仅隔离宿主 / Fake"
    @State private var view: WKWebView?
    @State private var loading = false
    @State private var navigationError: String?
    @State private var settingsCalls = 0
    @State private var tasksCalls = 0
    @State private var holdAction = false
    @State private var actionRead = false
    var body: some View {
        VStack { Text(message).padding(); if let view { AttachedBridgeView(view: view).id(ObjectIdentifier(view)) } }
            .task { await run() }
    }
    @MainActor private func run() async {
        #if !targetEnvironment(simulator)
        message = "拒绝在真机执行消息桥探针"
        #else
        guard let directory = try? FileManager.default.url(for: .documentDirectory, in: .userDomainMask, appropriateFor: nil, create: true) else { return }
        var active: (WKWebView, WorkbenchView.Coordinator)?
        var deviceKey: DeviceCredential?
        var devices: DeviceSession?
        var checks: [String: Bool] = [:]
        var outcome: [String: Any] = ["passed":false,"ordinaryAppButtons":false]
        do {
            let fixture = try JSONDecoder().decode(BridgeFixture.self, from: Data(contentsOf: directory.appendingPathComponent("bridge-fixture.json")))
            let policy = try ConnectionPolicy(address: fixture.url, allowsLoopbackHTTP: true)
            guard policy.baseURL.scheme == "http", policy.baseURL.host == "127.0.0.1",
                  [fixture.instanceId, fixture.deviceId, fixture.noteId, fixture.requestId].allSatisfy({ UUID(uuidString: $0)?.uuidString.lowercased() == $0 }) else { throw BridgeProbeFailure.invalidFixture }
            let client = MobileClient(policy: policy, credential: { fixture.token })
            let info = try await client.info()
            guard info.instanceId == fixture.instanceId, info.deviceId == fixture.deviceId,
                  info.noteId == fixture.noteId, info.adapterMode == .fake else { throw BridgeProbeFailure.invalidFixture }
            let session = DeviceSession(dataDirectory: directory.appendingPathComponent("session"))
            devices = session
            let store = try EventKitReminderStore(mappingURL: directory.appendingPathComponent("lists.json"))
            await session.connect(address: fixture.url, token: fixture.token, store: store, expected: (fixture.instanceId, fixture.deviceId))
            guard session.adapterMode == .fake else { throw BridgeProbeFailure.invalidFixture }
            deviceKey = DeviceCredential(origin: policy.baseURL, instanceId: fixture.instanceId)
            let parent = WorkbenchView(policy: policy, loading: $loading, error: $navigationError,
                bootstrap: { nil }, clientInfo: { ["protocolVersion":1, "adapterMode":session.adapterMode.rawValue,
                    "remindersAuthorized":false, "calendarsAuthorized":false, "fixture":"synthetic-bridge"] },
                openSettings: { settingsCalls += 1 }, loadAction: { id in
                    try await session.fetchActionForDisplay(id)
                    actionRead = true
                    while holdAction { try await Task.sleep(for: .milliseconds(20)) }
                }, showTasks: { tasksCalls += 1 })
            let noteURL = policy.baseURL.appendingPathComponent("workbench/notes/" + fixture.noteId + "/view/")
            let reporter = ChildBridgeReporter(url: noteURL)
            let notePath = String(decoding: try JSONSerialization.data(withJSONObject: [noteURL.path]), as: UTF8.self)

            func mount() -> (WKWebView, WorkbenchView.Coordinator) {
                let coordinator = WorkbenchView.Coordinator(parent)
                let configuration = WKWebViewConfiguration()
                configuration.websiteDataStore = .nonPersistent()
                configuration.userContentController.addScriptMessageHandler(coordinator, contentWorld: .page, name: "workaMobile")
                configuration.userContentController.add(reporter, contentWorld: .page, name: "bridgeProbeReport")
                // Fixed test-only code for this owned note document. It exposes
                // no credentials, and cannot perform system operations itself.
                configuration.userContentController.addUserScript(WKUserScript(source: """
                    if(window.top!==window&&location.pathname.replace(/[/]$/,'')===\(notePath)[0]){
                      (async()=>{const handler=window.webkit?.messageHandlers?.workaMobile;
                        let rejected=false;try{await handler.postMessage({method:'getClientInfo'})}catch{rejected=true}
                        window.webkit.messageHandlers.bridgeProbeReport.postMessage({handlerPresent:!!handler,rejected});})();
                    }
                    """, injectionTime: .atDocumentEnd, forMainFrameOnly: false))
                let next = WKWebView(frame: .zero, configuration: configuration)
                next.navigationDelegate = coordinator
                view = next
                return (next, coordinator)
            }
            active = mount()
            let current = active!.0
            current.load(URLRequest(url: policy.workbenchURL))
            try await loaded(current)
            let first = try await request(["method":"getClientInfo"], on: current)
            checks["mainFrameReply"] = first["resolved"] as? Bool == true
                && (first["value"] as? [String: Any])?["fixture"] as? String == "synthetic-bridge"
            let settings = try await request(["method":"openSettings"], on: current)
            checks["settingsDispatch"] = settings["resolved"] as? Bool == true && settingsCalls == 1
            let action = try await request(["method":"openPendingAction", "requestId":fixture.requestId], on: current)
            checks["deviceActionRead"] = action["resolved"] as? Bool == true && tasksCalls == 1 && session.focusedRequestId == fixture.requestId
            let missing = try await request(["method":"openPendingAction", "requestId":UUID().uuidString.lowercased()], on: current)
            checks["missingActionRejected"] = missing["resolved"] as? Bool == false && tasksCalls == 1
            let extra = try await request(["method":"getClientInfo", "extra":true], on: current)
            let unknown = try await request(["method":"execute"], on: current)
            checks["invalidRequestsRejected"] = extra["resolved"] as? Bool == false && unknown["resolved"] as? Bool == false
            let blocked = try decode(await script(current, """
                const frame=document.createElement('iframe');frame.srcdoc='<p>synthetic blocked frame</p>';
                document.body.append(frame);await new Promise(resolve=>setTimeout(resolve,200));frame.remove();
                try{return JSON.stringify({mainStillTrusted:!!await window.webkit.messageHandlers.workaMobile.postMessage({method:'getClientInfo'})})}
                catch{return JSON.stringify({mainStillTrusted:false})}
                """))
            checks["rejectedSubframeKeepsMainBridge"] = blocked["mainStillTrusted"] as? Bool == true
            reporter.result = nil
            _ = try await script(current, "const frame=document.createElement('iframe');frame.id='bridge-probe-note';frame.src=url;document.body.append(frame);return JSON.stringify({started:true})", arguments:["url":noteURL.absoluteString])
            try await eventually { reporter.result != nil }
            checks["iframeRejected"] = reporter.result?.handlerPresent == true && reporter.result?.rejected == true
            _ = try await script(current, "document.getElementById('bridge-probe-note')?.remove();return JSON.stringify({removed:true})")
            // Observe static load state only: never read inputs, tokens, messages
            // or arbitrary page contents. This is separate from bridge acceptance.
            let native = try await script(current, """
                const deadline=Date.now()+18000;
                while(Date.now()<deadline){
                  const frame=document.querySelector('.native-conversation-frame');
                  const doc=frame?.contentDocument;
                  const error=document.querySelector('.native-conversation-error');
                  if(error||doc?.querySelector('[data-composer-input]'))break;
                  await new Promise(resolve=>setTimeout(resolve,100));
                }
                const frame=document.querySelector('.native-conversation-frame');
                let doc;try{doc=frame?.contentDocument}catch{}
                const buttons=Array.from(doc?.querySelectorAll('button')??[]);
                return JSON.stringify({
                  frameExists:!!frame,frameReadable:!!doc,frameReadyState:doc?.readyState??null,
                  editorCount:doc?.querySelectorAll('[data-composer-input]').length??0,
                  onboardingContinue:buttons.some(b=>b.textContent?.trim()==='继续'),
                  onboardingSkipSetup:buttons.some(b=>b.textContent?.trim()==='稍后配置'),
                  outerError:document.querySelector('.native-conversation-error p')?.textContent??null,
                  nativeSystemFont:doc?getComputedStyle(doc.documentElement).getPropertyValue('--dsw-font-family'):null,
                  nativeCJKFace:!!doc?.querySelector('style[data-worka-system-fonts]')
                });
                """)
            try Data(native.utf8).write(to: directory.appendingPathComponent("bridge-native-load.json"), options: [.atomic, .completeFileProtection])

            // A completed device read cannot open a task sheet after dismantling.
            holdAction = true; actionRead = false
            let bytes = try JSONSerialization.data(withJSONObject: ["method":"openPendingAction", "requestId":fixture.requestId])
            let payload = String(decoding: bytes, as: UTF8.self)
            let late = Task { @MainActor in try await rawRequest(payload, on: current) }
            try await eventually { actionRead }
            WorkbenchView.dismantleUIView(current, coordinator: active!.1)
            holdAction = false
            let lateReply = try decode(await late.value)
            checks["lateReplyRejected"] = lateReply["resolved"] as? Bool == false && tasksCalls == 1
            let removed = try decode(await script(current, "return JSON.stringify({removed:!window.webkit?.messageHandlers?.workaMobile})"))
            checks["handlerRemoved"] = removed["removed"] as? Bool == true
            active = nil

            active = mount()
            let noteView = active!.0
            noteView.load(URLRequest(url: policy.workbenchURL))
            try await loaded(noteView)
            noteView.load(URLRequest(url: noteURL))
            try await loaded(noteView)
            let noteReply = try await request(["method":"getClientInfo"], on: noteView)
            checks["nonWorkbenchDocumentRejected"] = noteReply["resolved"] as? Bool == false
            WorkbenchView.dismantleUIView(noteView, coordinator: active!.1)
            active = nil
            active = mount()
            let originView = active!.0
            originView.load(URLRequest(url: policy.workbenchURL))
            try await loaded(originView)
            var other = URLComponents(url: policy.workbenchURL, resolvingAgainstBaseURL: false)!
            other.host = "localhost"
            originView.load(URLRequest(url: other.url!))
            try await loaded(originView)
            let originReply = try await request(["method":"getClientInfo"], on: originView)
            checks["otherOriginNavigationRejected"] = originReply["resolved"] as? Bool == false && originView.url?.host == "127.0.0.1"
            WorkbenchView.dismantleUIView(originView, coordinator: active!.1)
            active = nil
            let passed = checks.count == 11 && checks.values.allSatisfy { $0 }
            outcome = ["passed":passed, "checks":checks, "productionCoordinator":true,
                "actualDeviceSession":true, "realWKWebView":true, "simulatorOnly":true,
                "realEventKit":false, "modelConfigured":false, "ordinaryAppButtons":false]
        } catch {
            outcome = ["passed":false,"checks":checks,"error":String(describing:error),"ordinaryAppButtons":false]
        }
        holdAction = false
        if let active { WorkbenchView.dismantleUIView(active.0, coordinator: active.1) }
        var cleanupComplete = true
        do { try await devices?.preparePageChange(URL(string: "http://127.0.0.1/")!, force: true) } catch { cleanupComplete = false }
        do { try deviceKey?.remove() } catch { cleanupComplete = false }
        let fixtureURL = directory.appendingPathComponent("bridge-fixture.json")
        if FileManager.default.fileExists(atPath: fixtureURL.path) {
            do { try FileManager.default.removeItem(at: fixtureURL) } catch { cleanupComplete = false }
        }
        outcome["cleanupComplete"] = cleanupComplete
        if !cleanupComplete { outcome["passed"] = false }
        // Publish completion only after native shutdown and credential removal,
        // so the driver cannot terminate the probe during cleanup.
        if let data = try? JSONSerialization.data(withJSONObject: outcome, options: [.prettyPrinted, .sortedKeys]) {
            try? data.write(to: directory.appendingPathComponent("bridge-result.json"), options: [.atomic, .completeFileProtection])
        }
        message = outcome["passed"] as? Bool == true ? "真实 WK 消息桥验证通过；普通 App 按钮待验" : "消息桥探针失败，请检查私有结果"
        #endif
    }
    @MainActor private func eventually(_ condition: () -> Bool) async throws {
        let deadline = Date().addingTimeInterval(20)
        while !condition() { guard Date() < deadline else { throw BridgeProbeFailure.timeout }; try await Task.sleep(for: .milliseconds(50)) }
    }
    @MainActor private func loaded(_ view: WKWebView) async throws {
        try await Task.sleep(for: .milliseconds(100))
        try await eventually { !view.isLoading && view.url != nil }
    }
    @MainActor private func request(_ payload: [String: Any], on view: WKWebView) async throws -> [String: Any] {
        let bytes = try JSONSerialization.data(withJSONObject: payload)
        return try decode(await rawRequest(String(decoding: bytes, as: UTF8.self), on: view))
    }
    @MainActor private func rawRequest(_ payload: String, on view: WKWebView) async throws -> String {
        try await script(view, "try{return JSON.stringify({resolved:true,value:await window.webkit.messageHandlers.workaMobile.postMessage(JSON.parse(payload))})}catch{return JSON.stringify({resolved:false})}", arguments: ["payload":payload])
    }
    @MainActor private func script(_ view: WKWebView, _ source: String, arguments: [String: Any] = [:]) async throws -> String {
        try await withCheckedThrowingContinuation { continuation in
            view.callAsyncJavaScript(source, arguments: arguments, in: nil, in: .page) { result in
                switch result {
                case .success(let value):
                    guard let text = value as? String else { continuation.resume(throwing: BridgeProbeFailure.invalidReply); return }
                    continuation.resume(returning: text)
                case .failure(let error): continuation.resume(throwing: error)
                }
            }
        }
    }
    private func decode(_ text: String) throws -> [String: Any] {
        guard let object = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any] else { throw BridgeProbeFailure.invalidReply }
        return object
    }
}
