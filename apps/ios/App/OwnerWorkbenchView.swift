import SwiftUI
import WebKit
import Network
import OSLog
import WorkaMobileCore

private let ownerSwitchLog = Logger(subsystem: "dev.worka.mobile", category: "owner-switch")

private final class WorkbenchWebView: WKWebView {
    override var inputAccessoryView: UIView? { nil }
}

struct WorkbenchView: UIViewRepresentable {
    let policy: ConnectionPolicy
    let foreground: Bool
    @Binding var loading: Bool
    @Binding var error: String?
    @Binding var pageReady: Bool
    @ObservedObject var owners: NativeOwnerDirectory
    let initialOpen: OwnerOpenRequest?
    let didConsumeInitialOpen: @MainActor () -> Void
    let pendingLiveOpen: NotificationOpenTarget?
    let didDispatchLiveOpen: @MainActor () -> Void
    let pendingMiniWindowRestore: NativeMiniWindowSnapshot?
    let didDispatchMiniWindowRestore: @MainActor () -> Void
    let pendingWidgetOpen: WidgetDeepLink?
    let didDispatchWidgetOpen: @MainActor () -> Void
    let miniWindowRevision: UInt64
    let bootstrap: @MainActor (String?) async throws -> URLRequest?
    let clientInfo: @MainActor () -> [String: Any]
    let openSettings: @MainActor () -> Void
    let presentConnection: @MainActor (OwnerConnection?) -> Void
    let openAccount: @MainActor () -> Void
    let setAppearance: @MainActor (NativeAppearance) -> Void
    let toggleMiniWindow: @MainActor () -> [String: Any]
    let setMiniWindowMode: @MainActor (MiniWindowMode) -> [String: Any]
    let syncMiniWindow: @MainActor (NativeMiniWindowSnapshot, String?) -> Void
    let deliverNotification: @MainActor (NativeNotificationPayload, String?) -> Void
    let seedNotifications: @MainActor ([NativeNotificationSeed], String?) -> Void
    let clearNotifications: @MainActor ([String], String?) -> Void
    let loadAction: @MainActor (String, URL) async throws -> Void
    let showTasks: @MainActor () -> Void
    let didCommitOwner: @MainActor (ConnectionPolicy) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }
    func makeUIView(context: Context) -> UIView {
        let container = UIView()
        container.backgroundColor = WorkaNativePalette.uiSurfaceColor
        context.coordinator.start(in: container)
        return container
    }
    func updateUIView(_ view: UIView, context: Context) {
        context.coordinator.parent = self
        context.coordinator.setForeground(foreground)
        context.coordinator.notifyDirectory()
        context.coordinator.notifyMiniWindow()
        context.coordinator.dispatchPendingNotificationIfReady()
        context.coordinator.dispatchPendingMiniWindowRestoreIfReady()
        context.coordinator.dispatchPendingWidgetOpenIfReady()
    }
    static func dismantleUIView(_ view: UIView, coordinator: Coordinator) { coordinator.close() }

    @MainActor
    final class Coordinator {
        var parent: WorkbenchView
        weak var container: UIView?
        var current: Page?
        private var bootstrapTask: Task<Void, Never>?
        private var bootstrapGeneration = UUID()
        private var retryTask: Task<Void, Never>?
        private var recovery = WorkbenchRecoveryPolicy()
        private var foreground = true
        private var recoveryBlocked = false
        private var networkMonitor: NWPathMonitor?
        private var closed = false
        private var notifiedRevision: UInt64?
        private var notifiedMiniWindowRevision: UInt64?
        private var dispatchedWidgetLink: WidgetDeepLink?
        fileprivate var transientDataStore = WKWebsiteDataStore.nonPersistent()
        fileprivate func resetTransientDataStore() {
            transientDataStore = WKWebsiteDataStore.nonPersistent()
        }
        private struct Transition {
            let id: UUID
            let page: Page
            let connection: OwnerConnection
            let continuation: CheckedContinuation<Void, Error>
            let timeout: Task<Void, Never>
        }
        private var pending: Transition?
        init(_ parent: WorkbenchView) { self.parent = parent }
        func notifyDirectory() {
            guard notifiedRevision != parent.owners.revision, current?.notifyDirectory() == true else { return }
            notifiedRevision = parent.owners.revision
        }
        func notifyMiniWindow() {
            guard notifiedMiniWindowRevision != parent.miniWindowRevision,
                  current?.notifyMiniWindowState(parent.clientInfo()) == true else { return }
            notifiedMiniWindowRevision = parent.miniWindowRevision
        }
        func start(in container: UIView) {
            self.container = container
            foreground = parent.foreground
            let monitor = NWPathMonitor(); networkMonitor = monitor
            monitor.pathUpdateHandler = { [weak self] path in
                guard path.status == .satisfied else { return }
                Task { @MainActor [weak self] in
                    guard let self, self.current == nil, self.pending == nil, self.bootstrapTask == nil,
                          self.foreground, !self.recoveryBlocked else { return }
                    self.retryTask?.cancel(); self.retryTask = nil
                    self.preparePage()
                }
            }
            monitor.start(queue: DispatchQueue(label: "dev.worka.page-recovery"))
            preparePage()
        }
        func setForeground(_ active: Bool) {
            guard active != foreground else { return }
            foreground = active
            if !active {
                retryTask?.cancel(); retryTask = nil
                // Cancel only native bootstrap work. A live page and its
                // shared Web session remain intact during suspension.
                if current == nil { bootstrapGeneration = UUID(); bootstrapTask?.cancel(); bootstrapTask = nil }
            } else {
                parent.owners.resetClientsOnForeground(cancelStaleChecksFor: current == nil ? parent.policy.baseURL.absoluteString : nil)
                if current == nil && !recoveryBlocked { preparePage() }
                else if current?.hasReadableContent == false { current?.requestReadable() }
            }
        }
        private func preparePage() {
            guard !closed, foreground, !recoveryBlocked, current == nil, pending == nil, bootstrapTask == nil else { return }
            retryTask?.cancel(); retryTask = nil
            let generation = UUID(); bootstrapGeneration = generation
            let policy = parent.policy
            bootstrapTask = Task { @MainActor [weak self] in
                guard let self else { return }
                defer { if self.bootstrapGeneration == generation { self.bootstrapTask = nil } }
                self.parent.loading = true
                self.parent.owners.cloud.recordRecoveryEvent("bootstrap-start")
                let saved = self.parent.owners.savedContext(for: policy)?.1
                let matchedConnection = self.parent.owners.registry.connections.first { $0.origin == policy.baseURL.absoluteString }
                let launchTarget = self.parent.initialOpen.flatMap { $0.connectionId == matchedConnection?.id ? $0 : nil }
                do {
                    let request = try await self.parent.bootstrap(launchTarget?.desktopId) ?? URLRequest(url: policy.workbenchURL(desktopId: launchTarget?.desktopId))
                    let identity = self.parent.owners.identity(for: policy, preferredDesktopId: launchTarget?.desktopId ?? saved?.desktopId)
                    self.parent.owners.cloud.recordRecoveryEvent("bootstrap-completed", fields: ["taskCancelled": Task.isCancelled, "closed": self.closed, "hasIdentity": identity != nil])
                    try Task.checkCancellation()
                    guard !self.closed, self.bootstrapGeneration == generation else { return }
                    let effectiveHash = launchTarget?.launchHash ?? saved?.hash
                    let shouldRestoreRoute = launchTarget?.notificationId == nil
                        && (launchTarget?.launchHash != nil || saved?.desktopId == nil || identity?.desktopId == saved?.desktopId)
                    let page = try Page(host: self, policy: policy, identity: identity, recoveryTarget: saved,
                        restoreRoute: shouldRestoreRoute,
                        launchNotificationId: launchTarget?.notificationId,
                        launchHash: effectiveHash,
                        consumedInitialOpen: launchTarget != nil)
                    self.parent.owners.cloud.recordRecoveryEvent("page-created")
                    self.current = page; self.install(page, hidden: false); page.view.load(request)
                } catch {
                    self.parent.owners.cloud.recordRecoveryEvent("bootstrap-failed", fields: ["taskCancelled": Task.isCancelled, "closed": self.closed, "code": NativeOwnerDirectory.failure(error).code])
                    guard !Task.isCancelled, !self.closed, self.bootstrapGeneration == generation else { return }
                    self.parent.loading = false
                    let failure = NativeOwnerDirectory.failure(error)
                    if ["auth-required", "identity-changed"].contains(failure.code) {
                        self.parent.pageReady = false
                        self.resetTransientDataStore()
                    }
                    self.parent.error = failure.code == "auth-required" && self.parent.owners.usesCloudCookies(for: policy)
                        ? "云端会话已失效，请重新登录后继续。" : failure.message
                    self.scheduleRecovery(failure)
                }
            }
        }
        private func scheduleRecovery(_ failure: OwnerShellFailure) {
            guard !closed, foreground, !recoveryBlocked, current == nil, pending == nil, WorkbenchRecoveryPolicy.retries(failure), retryTask == nil else { return }
            let delay = recovery.nextDelay() * Double.random(in: 0.8...1.2)
            parent.owners.cloud.recordRecoveryEvent("page-recovery-scheduled", fields: ["code": failure.code, "delay": delay])
            retryTask = Task { @MainActor [weak self] in
                do { try await Task.sleep(for: .seconds(delay)) } catch { return }
                guard let self else { return }
                self.retryTask = nil
                self.preparePage()
            }
        }
        private func install(_ page: Page, hidden: Bool) {
            guard let container else { return }
            page.view.translatesAutoresizingMaskIntoConstraints = false
            page.view.isHidden = hidden; container.addSubview(page.view)
            NSLayoutConstraint.activate([
                page.view.topAnchor.constraint(equalTo: container.topAnchor), page.view.bottomAnchor.constraint(equalTo: container.bottomAnchor),
                page.view.leadingAnchor.constraint(equalTo: container.leadingAnchor), page.view.trailingAnchor.constraint(equalTo: container.trailingAnchor)
            ])
        }
        func navigate(_ target: OwnerOpenRequest, connection: OwnerConnection, request: URLRequest, from source: Page) async throws {
            guard !closed, current === source, pending == nil else { throw OwnerShellFailure("busy", "请等当前桌面切换完成，或取消后重试。") }
            let policy = try ConnectionPolicy(address: connection.origin, allowsLoopbackHTTP: NativeOwnerDirectory.allowsLoopback)
            let page = try Page(host: self, policy: policy, identity: .init(connectionId: target.connectionId, desktopId: target.desktopId),
                                restoreRoute: target.launchHash != nil, launchNotificationId: target.notificationId,
                                launchHash: target.launchHash)
            let id = UUID()
            try await withTaskCancellationHandler {
                try Task.checkCancellation()
                try await withCheckedThrowingContinuation { continuation in
                    let timeout = Task { @MainActor [weak self] in
                        for _ in 0..<45 {
                            do { try await Task.sleep(for: .seconds(1)) } catch { return }
                            while self?.foreground == false {
                                do { try await Task.sleep(for: .seconds(1)) } catch { return }
                            }
                        }
                        if self?.pending?.id == id { self?.failTransition(.init("navigation-timeout", "桌面切换超时，当前桌面和草稿已保留。")) }
                    }
                    pending = Transition(id: id, page: page, connection: connection, continuation: continuation, timeout: timeout)
                    install(page, hidden: true); page.view.load(request)
                }
            } onCancel: { Task { @MainActor [weak self] in
                if self?.pending?.id == id { self?.failTransition(.cancelled) }
            } }
        }
        func isPending(_ page: Page) -> Bool { pending?.page === page }
        func pageBecameReadable(_ page: Page) {
            guard !closed, current === page else { return }
            if page.launchNotificationId != nil || page.consumedInitialOpen {
                let clearInitial = parent.didConsumeInitialOpen
                Task { @MainActor in clearInitial() }
            }
            notifiedMiniWindowRevision = nil
            notifyMiniWindow()
            dispatchPendingNotificationIfReady()
            dispatchPendingMiniWindowRestoreIfReady()
            dispatchPendingWidgetOpenIfReady()
        }
        func dispatchPendingNotificationIfReady() {
            guard let target = parent.pendingLiveOpen,
                  case let .workbench(connectionId, desktopId, notificationId, href) = target,
                  let current, current.hasReadableContent,
                  current.dispatchNotificationOpen(connectionId: connectionId, desktopId: desktopId, notificationId: notificationId, href: href) else {
                return
            }
            let clear = parent.didDispatchLiveOpen
            Task { @MainActor in clear() }
        }
        func dispatchPendingMiniWindowRestoreIfReady() {
            guard let restore = parent.pendingMiniWindowRestore,
                  let current, current.hasReadableContent,
                  current.dispatchMiniWindowRestore(restore) else {
                return
            }
            let clear = parent.didDispatchMiniWindowRestore
            Task { @MainActor in clear() }
        }
        func dispatchPendingWidgetOpenIfReady() {
            guard let target = parent.pendingWidgetOpen else {
                dispatchedWidgetLink = nil
                return
            }
            guard dispatchedWidgetLink != target,
                  let current, current.hasReadableContent else {
                return
            }
            let sameConnection = current.identity?.connectionId == target.connectionId
                || (current.identity == nil && target.connectionId == "manual")
            let sameDesktop = current.identity?.desktopId == nil || current.identity?.desktopId == target.desktopId
            let clear = parent.didDispatchWidgetOpen
            if sameConnection && sameDesktop {
                if current.dispatchNoteHashOpen(target.workbenchHash) {
                    dispatchedWidgetLink = target
                    Task { @MainActor in clear() }
                }
                return
            }
            guard pending == nil else { return }
            dispatchedWidgetLink = target
            let sourcePage = current
            Task { @MainActor [weak self] in
                clear()
                guard let self, self.current === sourcePage else { return }
                do {
                    let openReq = OwnerOpenRequest(
                        connectionId: target.connectionId,
                        desktopId: target.desktopId,
                        launchHash: target.workbenchHash
                    )
                    _ = try await self.parent.owners.perform(
                        OwnerShellRequest(method: .open(openReq)),
                        present: self.parent.presentConnection,
                        navigate: { resolved, connection, request in
                            try await self.navigate(resolved, connection: connection, request: request, from: sourcePage)
                        }
                    )
                } catch {
                    let safe = NativeOwnerDirectory.failure(error)
                    if safe.code != "cancelled" {
                        self.parent.error = safe.message
                    }
                }
            }
        }
        func acceptReadable(_ page: Page, identity: OwnerPageIdentity?) -> Bool {
            readable(page, identity: identity)
        }
        func readable(_ page: Page, identity: OwnerPageIdentity?) -> Bool {
            guard !closed, current === page || isPending(page) else { return false }
            if let transition = pending, transition.page === page {
                do {
                    guard let identity else { throw OwnerShellFailure.invalidRequest }
                    let registered = try parent.owners.registry.connection(identity.connectionId)
                    guard registered.instanceId == transition.connection.instanceId, registered.ownerDeviceId == transition.connection.ownerDeviceId,
                          registered.origin == transition.connection.origin else { throw OwnerShellFailure.identityChanged }
                    try parent.owners.commit(identity)
                } catch { failTransition(NativeOwnerDirectory.failure(error)); return false }
                pending = nil
                transition.timeout.cancel()
                notifiedRevision = nil
                let previous = current; current = page; page.view.isHidden = false
                previous?.close(); previous?.view.removeFromSuperview()
                parent.error = nil; parent.loading = false; parent.pageReady = true
                if let identity { page.identity = identity }
                recovery.readable()
                parent.didCommitOwner(page.policy)
                transition.continuation.resume()
            } else if current === page {
                if let identity { page.identity = identity }
                do { if let identity { try parent.owners.commit(identity) } }
                catch { parent.owners.feedback = "当前桌面已打开，但连接选择尚未保存。" }
                parent.error = nil; parent.loading = false; parent.pageReady = true
                page.view.isHidden = false
                recovery.readable()
            }
            parent.owners.cloud.recordRecoveryEvent("workbench-readable")
            return true
        }
        func pageFailed(_ page: Page, failure: OwnerShellFailure) {
            if ["auth-required", "identity-changed"].contains(failure.code) { resetTransientDataStore() }
            if isPending(page) { failTransition(failure); return }
            guard current === page else { return }
            parent.loading = false; parent.error = failure.message
            // Failed navigation in a live document must not destroy its drafts.
            guard !page.hasReadableContent else { return }
            current = nil; page.close(); page.view.removeFromSuperview()
            parent.pageReady = false
            scheduleRecovery(failure)
        }
        func processTerminated(_ page: Page) {
            parent.owners.cloud.recordRecoveryEvent("web-content-process-terminated", fields: ["pending": isPending(page)])
            if isPending(page) { failTransition(.init("content-process-terminated", "目标桌面暂时无法打开，当前桌面和草稿已保留。")); return }
            guard current === page else { return }
            current = nil; page.close(); page.view.removeFromSuperview(); parent.pageReady = false; parent.loading = false
            if !foreground { return }
            recoveryBlocked = !recovery.allowsProcessRecovery(at: ProcessInfo.processInfo.systemUptime)
            let failure = OwnerShellFailure("content-process-terminated", recoveryBlocked
                ? "页面多次被系统关闭，自动恢复已暂停。请稍后重试。"
                : "页面被系统关闭，正在恢复桌面。")
            parent.error = failure.message
            scheduleRecovery(failure)
        }
        func failTransition(_ failure: OwnerShellFailure) {
            guard let transition = pending else { return }
            ownerSwitchLog.error("transition failed code=\(failure.code, privacy: .public) message=\(failure.message, privacy: .public)")
            pending = nil; transition.page.close(); transition.page.view.removeFromSuperview()
            transition.timeout.cancel()
            transition.continuation.resume(throwing: failure)
            if current == nil { scheduleRecovery(.init("content-process-terminated", "正在恢复原桌面。")) }
        }
        func close() {
            parent.owners.cloud.recordRecoveryEvent("coordinator-closed")
            closed = true; bootstrapGeneration = UUID(); bootstrapTask?.cancel(); retryTask?.cancel(); networkMonitor?.cancel(); networkMonitor = nil; failTransition(.cancelled)
            current?.close(); current = nil
            resetTransientDataStore()
        }
    }

    @MainActor
    final class Page: NSObject, WKNavigationDelegate, WKScriptMessageHandlerWithReply {
        weak var host: Coordinator?
        let policy: ConnectionPolicy
        var identity: OwnerPageIdentity?
        let recoveryTarget: WorkbenchRecoveryContext?
        let launchNotificationId: String?
        let consumedInitialOpen: Bool
        private(set) var view: WKWebView!
        private var trust = NativeDocumentTrust()
        private var activeNavigation: WKNavigation?
        private var rejectedHTTPResponse = false
        private var requests: [String: Task<Void, Never>] = [:]
        private var readinessTask: Task<Void, Never>?
        private var scrollObservations: [NSKeyValueObservation] = []
        private var keyboardObservers: [NSObjectProtocol] = []
        private var storageRevoked = false
        private(set) var hasReadableContent = false
        init(host: Coordinator, policy: ConnectionPolicy, identity: OwnerPageIdentity?, recoveryTarget: WorkbenchRecoveryContext? = nil,
             restoreRoute: Bool = true, launchNotificationId: String? = nil, launchHash: String? = nil,
             consumedInitialOpen: Bool = false) throws {
            self.host = host; self.policy = policy; self.identity = identity; self.recoveryTarget = recoveryTarget
            self.launchNotificationId = launchNotificationId; self.consumedInitialOpen = consumedInitialOpen
            super.init()
            let configuration = WKWebViewConfiguration()
            configuration.allowsInlineMediaPlayback = true
            configuration.websiteDataStore = host.parent.owners.usesCloudCookies(for: policy) ? host.parent.owners.cloud.dataStore : host.transientDataStore
            let origin = String(decoding: try JSONEncoder().encode(policy.baseURL.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))), as: UTF8.self)
            configuration.userContentController.addUserScript(WKUserScript(source:
                "if (location.origin === \(origin) && ['/workbench', '/workbench/'].includes(location.pathname)) Object.defineProperty(window, '__WORKA_NATIVE_SHELL__', { value: Object.freeze({ version: 1, personalMenu: 'web', keyboardAvoidance: 'web', keyboardEvents: true, notificationTextReply: true, mascotMiniWindow: true, generation: crypto.randomUUID() }) });",
                injectionTime: .atDocumentStart, forMainFrameOnly: true))
            if let launchScript = try WorkbenchLaunchLocation.userScriptSource(
                policy: policy,
                notificationId: launchNotificationId,
                recoveryHash: launchHash ?? recoveryTarget?.hash,
                restoreRoute: restoreRoute
            ) {
                configuration.userContentController.addUserScript(WKUserScript(
                    source: launchScript,
                    injectionTime: .atDocumentStart,
                    forMainFrameOnly: true
                ))
            }
            configuration.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "workaMobile")
            configuration.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "workaLifecycle")
            configuration.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "workaStorage")
            if let identity {
                configuration.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "workaOwner")
                configuration.userContentController.addUserScript(WKUserScript(source: try OwnerShellScript.source(policy: policy, identity: identity), injectionTime: .atDocumentStart, forMainFrameOnly: true))
            }
            view = WorkbenchWebView(frame: .zero, configuration: configuration)
            view.isOpaque = false
            view.backgroundColor = .clear
            view.underPageBackgroundColor = WorkaNativePalette.uiSurfaceColor
            view.scrollView.backgroundColor = .clear
            view.scrollView.contentInsetAdjustmentBehavior = .never
            view.scrollView.bounces = false
            if #available(iOS 26.0, *) {
                view.scrollView.topEdgeEffect.isHidden = true
                view.scrollView.bottomEdgeEffect.isHidden = true
            }
            #if DEBUG
            view.isInspectable = true
            #endif
            view.navigationDelegate = self
            scrollObservations = [
                view.scrollView.observe(\.contentInset, options: [.new]) { [weak self] scrollView, _ in
                    MainActor.assumeIsolated {
                        guard let self, self.policy.permitsNativeBridge(on: self.view.url ?? self.policy.baseURL), scrollView.contentInset != .zero else { return }
                        scrollView.contentInset = .zero
                    }
                },
                view.scrollView.observe(\.contentOffset, options: [.new]) { [weak self] scrollView, _ in
                    MainActor.assumeIsolated {
                        guard let self, self.policy.permitsNativeBridge(on: self.view.url ?? self.policy.baseURL), scrollView.contentOffset != .zero else { return }
                        scrollView.contentOffset = .zero
                    }
                },
            ]
            let dispatchKeyboard: (Notification, Bool) -> Void = { [weak self] notification, hiding in
                MainActor.assumeIsolated {
                    guard let self, self.host?.current === self,
                          self.trust.permits(frameURL: self.view.url, policy: self.policy),
                          let window = self.view.window else { return }
                    let duration = (notification.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? NSNumber)?.doubleValue ?? 0.25
                    var overlap: CGFloat = 0
                    if !hiding, let endFrame = notification.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect {
                        let endInView = self.view.convert(window.convert(endFrame, from: nil), from: window)
                        overlap = max(0, self.view.bounds.maxY - endInView.minY)
                    }
                    let height = Int(overlap.rounded())
                    let durationMs = Int((max(0, duration) * 1000).rounded())
                    self.view.evaluateJavaScript(
                        "window.dispatchEvent(new CustomEvent('worka-native-keyboard', { detail: { height: \(height), duration: \(durationMs) } }))",
                        completionHandler: nil
                    )
                }
            }
            keyboardObservers = [
                NotificationCenter.default.addObserver(forName: UIResponder.keyboardWillChangeFrameNotification, object: nil, queue: .main) { notification in
                    dispatchKeyboard(notification, false)
                },
                NotificationCenter.default.addObserver(forName: UIResponder.keyboardWillHideNotification, object: nil, queue: .main) { notification in
                    dispatchKeyboard(notification, true)
                },
            ]
        }
        func close() {
            trust.close(); readinessTask?.cancel(); readinessTask = nil
            scrollObservations.removeAll()
            for token in keyboardObservers { NotificationCenter.default.removeObserver(token) }
            keyboardObservers.removeAll()
            for task in requests.values { task.cancel() }; requests = [:]
            view.configuration.userContentController.removeScriptMessageHandler(forName: "workaMobile", contentWorld: .page)
            view.configuration.userContentController.removeScriptMessageHandler(forName: "workaOwner", contentWorld: .page)
            view.configuration.userContentController.removeScriptMessageHandler(forName: "workaLifecycle", contentWorld: .page)
            view.configuration.userContentController.removeScriptMessageHandler(forName: "workaStorage", contentWorld: .page)
            view.stopLoading(); view.navigationDelegate = nil
        }
        func notifyDirectory() -> Bool {
            guard host?.current === self, trust.permits(frameURL: view.url, policy: policy) else { return false }
            view.evaluateJavaScript("window.dispatchEvent(new Event('worka-owner-changed'))", completionHandler: nil)
            return true
        }
        func notifyMiniWindowState(_ fields: [String: Any]) -> Bool {
            guard host?.current === self, hasReadableContent, trust.permits(frameURL: view.url, policy: policy),
                  let data = try? JSONSerialization.data(withJSONObject: fields) else { return false }
            let json = String(decoding: data, as: UTF8.self).replacingOccurrences(of: "<", with: "\\u003c")
            view.evaluateJavaScript("window.dispatchEvent(new CustomEvent('worka-mini-window-state', { detail: \(json) }))", completionHandler: nil)
            return true
        }
        func dispatchMiniWindowRestore(_ snapshot: NativeMiniWindowSnapshot) -> Bool {
            guard host?.current === self, hasReadableContent, trust.permits(frameURL: view.url, policy: policy) else { return false }
            var detail: [String: String] = [:]
            if let notificationId = snapshot.notificationId { detail["notificationId"] = notificationId }
            if let targetHref = snapshot.targetHref { detail["targetHref"] = targetHref }
            guard !detail.isEmpty, let data = try? JSONSerialization.data(withJSONObject: detail) else { return false }
            let json = String(decoding: data, as: UTF8.self).replacingOccurrences(of: "<", with: "\\u003c")
            view.evaluateJavaScript("window.dispatchEvent(new CustomEvent('worka-mini-window-restore', { detail: \(json) }))", completionHandler: nil)
            return true
        }
        func dispatchNotificationOpen(connectionId: String, desktopId: String?, notificationId: String, href: String?) -> Bool {
            guard host?.current === self, hasReadableContent, trust.permits(frameURL: view.url, policy: policy) else { return false }
            var detail: [String: String] = [
                "connectionId": connectionId,
                "notificationId": notificationId,
                "entryUrl": policy.workbenchURL.absoluteString
            ]
            if let desktopId { detail["desktopId"] = desktopId }
            if let href { detail["href"] = href }
            guard let data = try? JSONSerialization.data(withJSONObject: detail) else { return false }
            let json = String(decoding: data, as: UTF8.self).replacingOccurrences(of: "<", with: "\\u003c")
            view.evaluateJavaScript("window.dispatchEvent(new CustomEvent('worka-owner-notification', { detail: \(json) }))", completionHandler: nil)
            return true
        }
        func dispatchNoteHashOpen(_ hash: String) -> Bool {
            guard host?.current === self, hasReadableContent, trust.permits(frameURL: view.url, policy: policy),
                  hash.hasPrefix("#/notes/"), let data = try? JSONEncoder().encode(hash) else { return false }
            let encoded = String(decoding: data, as: UTF8.self).replacingOccurrences(of: "<", with: "\\u003c")
            view.evaluateJavaScript("if (window.location.hash !== \(encoded)) { window.location.hash = \(encoded); } else { window.dispatchEvent(new HashChangeEvent('hashchange')); }", completionHandler: nil)
            return true
        }
        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage, replyHandler: @escaping @MainActor (Any?, String?) -> Void) {
            do {
                if message.name == "workaStorage" {
                    try storageRequest(message, replyHandler: replyHandler); return
                }
                if message.name == "workaLifecycle" {
                    guard let host, host.current === self || host.isPending(self), message.webView === view,
                          trust.permits(frameURL: message.frameInfo.request.url, policy: policy) else { throw NativeBridgeError.untrustedFrame }
                    let origin = message.frameInfo.securityOrigin
                    _ = try NativeBridgeRequest.parse(["method": "getClientInfo"], mainFrame: message.frameInfo.isMainFrame,
                        scheme: origin.protocol, host: origin.host, port: origin.port, policy: policy, pageURL: message.frameInfo.request.url)
                    let revision = trust.revision
                    view.evaluateJavaScript("window.__WORKA_NATIVE_SHELL__?.generation") { [weak self, weak host] result, _ in
                        do {
                            guard let self, let host, self.trust.revision == revision,
                                  host.current === self || host.isPending(self),
                                  self.trust.permits(frameURL: self.view.url, policy: self.policy) else { throw NativeBridgeError.untrustedFrame }
                            let readable = try WorkbenchReadable.parse(message.body, generation: result as? String, expectedIdentity: self.identity)
                            self.readinessTask?.cancel(); self.readinessTask = nil
                            Task { @MainActor [weak self, weak host] in
                                guard let self, let host, self.trust.revision == revision,
                                      host.acceptReadable(self, identity: readable.identity),
                                      self.trust.revision == revision else {
                                    replyHandler(nil, "Readable handoff cancelled"); return
                                }
                                self.hasReadableContent = true
                                host.pageBecameReadable(self)
                                replyHandler(["accepted": true], nil)
                            }
                        } catch { replyHandler(nil, "Readable document handoff rejected") }
                    }
                    return
                }
                guard let host, host.current === self, message.webView === view,
                      trust.permits(frameURL: message.frameInfo.request.url, policy: policy) else { throw NativeBridgeError.untrustedFrame }
                let origin = message.frameInfo.securityOrigin
                if message.name == "workaOwner" {
                    guard identity != nil else { throw NativeBridgeError.untrustedFrame }
                    let request = try OwnerShellRequest.parse(message.body, mainFrame: message.frameInfo.isMainFrame, scheme: origin.protocol, host: origin.host, port: origin.port, policy: policy, pageURL: message.frameInfo.request.url)
                    if case .cancel = request.method {
                        requests[request.requestId]?.cancel()
                        replyHandler(["version": 1, "requestId": request.requestId, "ok": true, "data": NSNull()], nil); return
                    }
                    guard requests[request.requestId] == nil, requests.count < 64 else { throw OwnerShellFailure.invalidRequest }
                    let revision = trust.revision
                    requests[request.requestId] = Task { @MainActor [weak self, weak host] in
                        guard let self, let host else { return }
                        defer { self.requests[request.requestId] = nil }
                        do {
                            let data = try await host.parent.owners.perform(request, present: host.parent.presentConnection,
                                navigate: { target, connection, request in try await host.navigate(target, connection: connection, request: request, from: self) })
                            guard !Task.isCancelled, self.trust.revision == revision, host.current === self,
                                  self.trust.permits(frameURL: message.frameInfo.request.url, policy: self.policy) else { throw OwnerShellFailure.cancelled }
                            replyHandler(["version": 1, "requestId": request.requestId, "ok": true, "data": data], nil)
                        } catch {
                            let safe = NativeOwnerDirectory.failure(error)
                            replyHandler(["version": 1, "requestId": request.requestId, "ok": false, "error": ["code": safe.code, "message": safe.message]], nil)
                        }
                    }
                    return
                }
                let request = try NativeBridgeRequest.parse(message.body, mainFrame: message.frameInfo.isMainFrame, scheme: origin.protocol, host: origin.host, port: origin.port, policy: policy, pageURL: message.frameInfo.request.url)
                switch request {
                case .getClientInfo: replyHandler(host.parent.clientInfo(), nil)
                case .openSettings: host.parent.openSettings(); replyHandler(["opened": true], nil)
                case .openAccount: host.parent.openAccount(); replyHandler(["opened": true], nil)
                case .toggleMiniWindow: replyHandler(host.parent.toggleMiniWindow(), nil)
                case .setMiniWindowMode(let mode): replyHandler(host.parent.setMiniWindowMode(mode), nil)
                case .syncMiniWindow(let snapshot):
                    host.parent.syncMiniWindow(snapshot, identity?.connectionId)
                    replyHandler(["synced": true], nil)
                case .setAppearance(let appearance): host.parent.setAppearance(appearance); replyHandler(["applied": true], nil)
                case .deliverNotification(let payload):
                    host.parent.deliverNotification(payload, identity?.connectionId)
                    replyHandler(["delivered": true], nil)
                case .seedNotifications(let items):
                    host.parent.seedNotifications(items, identity?.connectionId)
                    replyHandler(["seeded": true], nil)
                case .clearNotifications(let ids):
                    host.parent.clearNotifications(ids, identity?.connectionId)
                    replyHandler(["cleared": true], nil)
                case .openTasks: host.parent.showTasks(); replyHandler(["opened": true], nil)
                case .openPendingAction(let id):
                    let revision = trust.revision
                    Task { @MainActor [weak self, weak host] in
                        do {
                            guard let self, let host, self.trust.revision == revision, host.current === self else { throw NativeBridgeError.untrustedFrame }
                            try await host.parent.loadAction(id, self.policy.baseURL)
                            guard self.trust.revision == revision, host.current === self else { throw NativeBridgeError.untrustedFrame }
                            host.parent.showTasks(); replyHandler(["opened": true], nil)
                        } catch { replyHandler(nil, "Unable to open this device action") }
                    }
                }
            } catch { replyHandler(nil, "Native bridge request rejected") }
        }
        func requestReadable() {
            guard trust.permits(frameURL: view.url, policy: policy) else { return }
            view.evaluateJavaScript("window.dispatchEvent(new Event('worka-native-ready-request'))", completionHandler: nil)
        }
        private func storageRequest(_ message: WKScriptMessage, replyHandler: @escaping @MainActor (Any?, String?) -> Void) throws {
            guard !storageRevoked, let host, host.current === self || host.isPending(self), message.webView === view,
                  message.frameInfo.isMainFrame, trust.permits(frameURL: message.frameInfo.request.url, policy: policy),
                  let body = message.body as? [String: Any], body["version"] as? Int == 1,
                  let method = body["method"] as? String else { throw NativeBridgeError.untrustedFrame }
            let origin = message.frameInfo.securityOrigin
            _ = try NativeBridgeRequest.parse(["method": "getClientInfo"], mainFrame: true,
                scheme: origin.protocol, host: origin.host, port: origin.port, policy: policy, pageURL: message.frameInfo.request.url)
            let request = try JSONSerialization.data(withJSONObject: body), revision = trust.revision
            view.evaluateJavaScript("({identity:window.__WORKA_CONTENT_IDENTITY__,source:window.__WORKA_SOURCE__})") { [weak self, weak host] globals, _ in
                do {
                    guard let self, let host, !self.storageRevoked, self.trust.revision == revision,
                          host.current === self || host.isPending(self),
                          self.trust.permits(frameURL: self.view.url, policy: self.policy),
                          let globals = globals as? [String: Any] else { throw NativeBridgeError.untrustedFrame }
                    let connection: OwnerConnection
                    if let pageIdentity = self.identity {
                        connection = try host.parent.owners.registry.connection(pageIdentity.connectionId)
                    } else if let matched = host.parent.owners.registry.connections.first(where: { $0.origin == self.policy.baseURL.absoluteString }) {
                        connection = matched
                    } else {
                        throw NativeBridgeError.untrustedFrame
                    }
                    guard host.parent.owners.statuses[connection.id] != .authRequired else { throw OwnerShellFailure.authRequired }
                    let identity = try JSONDecoder().decode(WorkbenchContentIdentity.self, from: JSONSerialization.data(withJSONObject: globals["identity"] as Any))
                        .validated(connection: connection)
                    guard connection.origin == self.policy.baseURL.absoluteString else { throw OwnerShellFailure.identityChanged }
                    if method == "context.remove" {
                        self.storageRevoked = true
                        host.resetTransientDataStore()
                        Task { @MainActor in
                            await host.parent.owners.workingSet.revoke(connection)
                            replyHandler(["removed": true], nil)
                        }
                        return
                    }
                    if method == "context.save" {
                        let context = try JSONDecoder().decode(WorkbenchRecoveryContext.self, from: JSONSerialization.data(withJSONObject: body["context"] as Any))
                        let source = try JSONDecoder().decode(WorkbenchRecoverySource.self, from: JSONSerialization.data(withJSONObject: globals["source"] as Any))
                        guard context.identity == identity, context.source == source else { throw OwnerShellFailure.identityChanged }
                        try host.parent.owners.workingSet.save(context, connection: connection, verifiedOnline: true)
                        replyHandler(["saved": true], nil); return
                    }
                    Task { @MainActor [weak self, weak host] in
                        do {
                            guard let self, let host else { throw OwnerShellFailure.cancelled }
                            let result = try await host.parent.owners.workingSet.perform(request, identity: identity)
                            guard self.trust.revision == revision, host.current === self || host.isPending(self) else { throw OwnerShellFailure.cancelled }
                            replyHandler(try JSONSerialization.jsonObject(with: result), nil)
                        } catch { replyHandler(nil, "Local content storage unavailable") }
                    }
                } catch { replyHandler(nil, "Content storage identity rejected") }
            }
        }
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
            guard let url = action.request.url else { decisionHandler(.cancel); return }
            if let frame = action.targetFrame, policy.permitsNavigation(to: url, mainFrame: frame.isMainFrame) { decisionHandler(.allow); return }
            if host?.current === self, action.navigationType == .linkActivated, ["http", "https"].contains(url.scheme ?? ""), url.user == nil, url.password == nil { UIApplication.shared.open(url) }
            decisionHandler(.cancel)
        }
        func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse, decisionHandler: @escaping @MainActor @Sendable (WKNavigationResponsePolicy) -> Void) {
            if response.isForMainFrame, let http = response.response as? HTTPURLResponse, http.statusCode >= 400 {
                let pendingFlag = host?.isPending(self) == true
                ownerSwitchLog.error("main-frame HTTP \(http.statusCode, privacy: .public) pending=\(pendingFlag, privacy: .public)")
                rejectedHTTPResponse = true; trust.navigationFailed(); readinessTask?.cancel(); readinessTask = nil
                let failure = [401, 403].contains(http.statusCode)
                    ? OwnerShellFailure("page-session-expired", "页面访问暂未恢复，正在重新建立连接。")
                    : OwnerShellFailure.recovering(MobileClientError.http(http.statusCode))
                host?.pageFailed(self, failure: failure)
                decisionHandler(.cancel); return
            }
            decisionHandler(.allow)
        }
        func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
            activeNavigation = navigation; rejectedHTTPResponse = false; trust.beginNavigation()
            readinessTask?.cancel()
            for task in requests.values { task.cancel() }
            if host?.current === self { host?.parent.loading = true; host?.parent.error = nil }
            let revision = trust.revision
            readinessTask = Task { @MainActor [weak self] in
                for _ in 0..<45 {
                    do { try await Task.sleep(for: .seconds(1)) } catch { return }
                    while self?.host?.parent.foreground == false {
                        do { try await Task.sleep(for: .seconds(1)) } catch { return }
                    }
                }
                guard let self, self.trust.revision == revision, self.readinessTask != nil else { return }
                self.host?.pageFailed(self, failure: .init("navigation-timeout", "桌面内容尚未就绪，正在自动恢复连接。"))
            }
        }
        func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
            guard activeNavigation === navigation else { return }
            trust.commit(webView.url)
            if host?.isPending(self) == true, !policy.permitsNativeBridge(on: webView.url ?? policy.baseURL) {
                host?.failTransition(.init("page-session-expired", "目标页面尚未恢复访问，当前桌面和草稿已保留。")); return
            }
            let revision = trust.revision
            webView.evaluateJavaScript("window.__WORKA_NATIVE_SHELL__?.generation") { [weak self] result, _ in
                guard let self, self.trust.revision == revision, self.activeNavigation === navigation,
                      self.trust.permits(frameURL: self.view.url, policy: self.policy), let generation = result as? String,
                      UUID(uuidString: generation) != nil else { return }
                self.view.evaluateJavaScript("window.dispatchEvent(new Event('worka-native-ready-request'))", completionHandler: nil)
            }
        }
        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            guard activeNavigation === navigation, host?.current === self else { return }
            if !policy.permitsNativeBridge(on: webView.url ?? policy.baseURL) { host?.parent.loading = false; readinessTask?.cancel(); readinessTask = nil }
        }
        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { failed(navigation, error) }
        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { failed(navigation, error) }
        private func failed(_ navigation: WKNavigation?, _ error: Error) {
            guard activeNavigation === navigation else { return }
            trust.navigationFailed(); readinessTask?.cancel(); readinessTask = nil
            guard !rejectedHTTPResponse, (error as NSError).code != NSURLErrorCancelled else { return }
            host?.pageFailed(self, failure: NativeOwnerDirectory.failure(error))
        }
        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            guard webView === view else { return }
            host?.processTerminated(self)
        }
    }
}
