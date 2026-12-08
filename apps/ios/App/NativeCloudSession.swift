import SwiftUI
import WebKit
import WorkaMobileCore

/// Cloud sessions use the system WebKit cookie store. Cookies never cross the
/// native bridge; native metadata requests are scoped to one exact origin.
@MainActor
final class NativeCloudSession {
    let dataStore = WKWebsiteDataStore.default()
    let portal: ConnectionPolicy
    private var cookieContext: CloudCookieContext?
    private var cookieContextReady: Task<Void, Error>?
    init() {
        var address = "https://cloud.wor-ka.top"
        #if DEBUG
        if Bundle.main.bundleIdentifier?.hasPrefix("dev.worka.mobile.uitest.") == true,
           let value = UserDefaults.standard.string(forKey: "worka.cloudPortal"),
           let url = URL(string: value), url.scheme == "http", url.host == "127.0.0.1" { address = value }
        #endif
        portal = try! ConnectionPolicy(address: address, allowsLoopbackHTTP: NativeOwnerDirectory.allowsLoopback)
    }
    private func directory() async throws -> CloudDesktopSources {
        let data = try await request(portal.baseURL.appendingPathComponent("api/desktop-sources"))
        let value = try JSONDecoder().decode(CloudDesktopSources.self, from: data)
        _ = try value.validated(portal: portal)
        _ = try value.validatedCheckoutOrigins()
        return value
    }
    func sources() async throws -> [CloudDesktopSource] { try await directory().validated(portal: portal) }
    func permitsLoginNavigation(to url: URL) async throws -> Bool {
        let directory = try await directory()
        let origins = directory.sources.map(\.origin) + (try directory.validatedCheckoutOrigins())
        return origins.contains { origin in
            guard let policy = try? ConnectionPolicy(address: origin, allowsLoopbackHTTP: NativeOwnerDirectory.allowsLoopback) else { return false }
            return policy.permitsNavigation(to: url, mainFrame: true)
        }
    }
    func verifiedSource(_ saved: CloudDesktopSource) async throws -> CloudDesktopSource {
        guard let source = try await sources().first(where: { $0.id == saved.id }), source.origin == saved.origin else { throw OwnerShellFailure("access-denied", "当前账号无法访问这个云端来源，请核对账号或权限。") }
        return source
    }
    func catalog(_ source: CloudDesktopSource, expectedInstance: String? = nil) async throws -> OwnerDesktopCatalog {
        let current = try await verifiedSource(source)
        let policy = try ConnectionPolicy(address: current.origin, allowsLoopbackHTTP: NativeOwnerDirectory.allowsLoopback)
        let data = try await request(policy.baseURL.appendingPathComponent("workbench/desktops"))
        let value = try JSONDecoder().decode(OwnerDesktopCatalog.self, from: data)
        return try value.validated(expectedInstanceId: expectedInstance ?? value.instanceId)
    }
    func create(_ source: CloudDesktopSource, name: String, expectedInstance: String) async throws -> OwnerDesktopCreated {
        let current = try await verifiedSource(source)
        let policy = try ConnectionPolicy(address: current.origin, allowsLoopbackHTTP: NativeOwnerDirectory.allowsLoopback)
        let data = try await request(policy.baseURL.appendingPathComponent("workbench/desktops"), body: ["name": name])
        return try JSONDecoder().decode(OwnerDesktopCreated.self, from: data).validated(expectedInstanceId: expectedInstance)
    }
    func pendingNotifications(_ source: CloudDesktopSource, expectedInstance: String) async throws -> OwnerNotificationCatalog {
        let current = try await verifiedSource(source)
        let policy = try ConnectionPolicy(address: current.origin, allowsLoopbackHTTP: NativeOwnerDirectory.allowsLoopback)
        let data = try await request(policy.baseURL.appendingPathComponent("workbench/notifications-pending"))
        return try JSONDecoder().decode(OwnerNotificationCatalog.self, from: data).validated(expectedInstanceId: expectedInstance)
    }
    func reply(_ source: CloudDesktopSource, target: NotificationReplyTarget, text: String) async throws {
        let current = try await verifiedSource(source)
        let policy = try ConnectionPolicy(address: current.origin, allowsLoopbackHTTP: NativeOwnerDirectory.allowsLoopback)
        let data = try await request(policy.baseURL.appendingPathComponent("workbench/notification-reply"), body: target.requestBody(text))
        try JSONDecoder().decode(OwnerNotificationReplyReceipt.self, from: data).validate(target)
    }
    func mascot(_ source: CloudDesktopSource, instance: String, desktop: String) async throws -> MiniWindowMascot {
        let current = try await verifiedSource(source)
        let policy = try ConnectionPolicy(address: current.origin, allowsLoopbackHTTP: NativeOwnerDirectory.allowsLoopback)
        let data = try await request(policy.baseURL.appendingPathComponent("workbench/mascot"), body: ["instanceId":instance, "desktopId":desktop])
        return try JSONDecoder().decode(OwnerMascotSnapshot.self, from: data).validated(instance: instance, desktop: desktop)
    }
    func widgetNotes(_ source: CloudDesktopSource, expectedInstance: String) async throws -> OwnerWidgetNoteCatalog {
        let current = try await verifiedSource(source)
        let policy = try ConnectionPolicy(address: current.origin, allowsLoopbackHTTP: NativeOwnerDirectory.allowsLoopback)
        let data = try await request(policy.baseURL.appendingPathComponent("workbench/desktop-notes"), body: ["instanceId": expectedInstance])
        return try JSONDecoder().decode(OwnerWidgetNoteCatalog.self, from: data).validated(expectedInstanceId: expectedInstance)
    }
    func noteWidget(_ source: CloudDesktopSource, instance: String, desktop: String, note: String, knownRevision: String? = nil) async throws -> OwnerNoteWidgetSnapshot {
        let current = try await verifiedSource(source)
        let policy = try ConnectionPolicy(address: current.origin, allowsLoopbackHTTP: NativeOwnerDirectory.allowsLoopback)
        var body: [String: String] = ["instanceId": instance, "desktopId": desktop, "noteId": note]
        if let knownRevision, !knownRevision.isEmpty, knownRevision.utf8.count <= 128 {
            body["knownRevision"] = knownRevision
        }
        let data = try await request(policy.baseURL.appendingPathComponent("workbench/note-widget"), body: body, maxBytes: 1_048_576)
        return try JSONDecoder().decode(OwnerNoteWidgetSnapshot.self, from: data).validated(expectedInstanceId: instance, expectedNoteId: note)
    }
    private func prepareCookieContext() async throws {
        if let ready = cookieContextReady { try await ready.value; return }
        // A cold native metadata read must use an initialized WebKit context
        // for this persistent store, just as the interactive login path does.
        // The retained page is blank, has no bridge, and performs no requests.
        #if DEBUG
        if syntheticDiagnostics { recordCookieDiagnostics("before-context", cookies: await readCookies()) }
        #endif
        let context = CloudCookieContext(dataStore: dataStore)
        cookieContext = context
        let ready = Task { @MainActor in try await context.load() }
        cookieContextReady = ready
        do { try await ready.value }
        catch { cookieContextReady = nil; cookieContext = nil; throw error }
    }

    private func readCookies() async -> [HTTPCookie] {
        await withCheckedContinuation { continuation in
            dataStore.httpCookieStore.getAllCookies { continuation.resume(returning: $0) }
        }
    }
    func recordRecoveryEvent(_ event: String, fields: [String: Any] = [:]) {
        #if DEBUG
        appendSyntheticDiagnostics(["event": event, "fields": fields])
        #endif
    }
    #if DEBUG
    private var syntheticDiagnostics: Bool {
        Bundle.main.bundleIdentifier?.hasPrefix("dev.worka.mobile.uitest.") == true
            && portal.baseURL.scheme == "http" && portal.baseURL.host == "127.0.0.1"
    }
    private func appendSyntheticDiagnostics(_ row: [String: Any]) {
        // Dedicated synthetic test bundles only. Never serialize credentials.
        guard syntheticDiagnostics else { return }
        do {
            let directory = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            let file = directory.appendingPathComponent("synthetic-cloud-cookie-metadata.json")
            var rows = (try? Data(contentsOf: file)).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [[String: Any]] } ?? []
            rows.append(row)
            try JSONSerialization.data(withJSONObject: Array(rows.suffix(100))).write(to: file, options: .atomic)
        } catch { /* Diagnostics must not change the session result. */ }
    }
    private func recordCookieDiagnostics(_ stage: String, cookies: [HTTPCookie]) {
        guard syntheticDiagnostics else { return }
        let metadata = cookies.filter { $0.domain.trimmingCharacters(in: CharacterSet(charactersIn: ".")) == "127.0.0.1" }.prefix(32).map { cookie -> [String: Any] in
            ["name": cookie.name, "domain": cookie.domain, "path": cookie.path, "secure": cookie.isSecure,
             "httpOnly": cookie.isHTTPOnly, "sessionOnly": cookie.isSessionOnly,
             "hasExpiry": cookie.expiresDate != nil, "unexpired": cookie.expiresDate.map { $0 > Date() } ?? true]
        }
        appendSyntheticDiagnostics(["stage": stage, "store": "WKWebsiteDataStore.default", "persistent": dataStore.isPersistent,
                         "contextUsesSameStore": cookieContext?.uses(dataStore) ?? false, "callbackCompleted": true, "cookies": metadata])
    }
    #endif
    private func request(_ url: URL, body: [String: String]? = nil, maxBytes: Int = 262144) async throws -> Data {
        try await prepareCookieContext()
        try Task.checkCancellation()
        let cookies = await readCookies()
        #if DEBUG
        if syntheticDiagnostics { recordCookieDiagnostics("native-read", cookies: cookies) }
        #endif
        try Task.checkCancellation()
        let applicable = cookies.filter {
            let domain = $0.domain.hasPrefix(".") ? String($0.domain.dropFirst()) : $0.domain
            let path = $0.path
            return domain == url.host && ($0.expiresDate.map { $0 > Date() } ?? true)
                && (!$0.isSecure || url.scheme == "https")
                && (url.path == path || url.path.hasPrefix(path.hasSuffix("/") ? path : path + "/"))
        }
        var request = URLRequest(url: url)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        var origin = URLComponents(url: url, resolvingAgainstBaseURL: false)!
        origin.path = ""; origin.query = nil; origin.fragment = nil
        request.setValue(origin.string, forHTTPHeaderField: "Origin")
        for (key, value) in HTTPCookie.requestHeaderFields(with: applicable) { request.setValue(value, forHTTPHeaderField: key) }
        if let body {
            request.httpMethod = "POST"; request.httpBody = try JSONSerialization.data(withJSONObject: body)
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false; configuration.httpCookieStorage = nil; configuration.urlCache = nil
        configuration.timeoutIntervalForRequest = 15; configuration.timeoutIntervalForResource = 20
        let session = URLSession(configuration: configuration, delegate: CloudNoRedirects(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let (data, response) = try await session.data(for: request)
        try Task.checkCancellation()
        guard let response = response as? HTTPURLResponse, response.url == url, data.count <= maxBytes else { throw MobileClientError.invalidResponse }
        if response.statusCode == 403 { throw OwnerShellFailure("access-denied", "当前账号无法访问这个云端来源，请核对账号或权限。") }
        guard (200..<300).contains(response.statusCode) else { throw MobileClientError.http(response.statusCode) }
        return data
    }
}

@MainActor
private final class CloudCookieContext: NSObject, WKNavigationDelegate {
    private let view: WKWebView
    private var completion: CheckedContinuation<Void, Error>?
    private var timeout: Task<Void, Never>?
    init(dataStore: WKWebsiteDataStore) {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = dataStore
        view = WKWebView(frame: .zero, configuration: configuration)
        super.init()
        view.navigationDelegate = self
    }
    func uses(_ dataStore: WKWebsiteDataStore) -> Bool { view.configuration.websiteDataStore === dataStore }
    func load() async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            completion = continuation
            timeout = Task { @MainActor [weak self] in
                do { try await Task.sleep(for: .seconds(5)) } catch { return }
                self?.finish(.failure(URLError(.timedOut)))
            }
            view.loadHTMLString("<!doctype html><html></html>", baseURL: nil)
        }
    }
    private func finish(_ result: Result<Void, Error>) {
        guard let completion else { return }
        self.completion = nil; timeout?.cancel(); timeout = nil
        view.navigationDelegate = nil
        completion.resume(with: result)
    }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { finish(.success(())) }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { finish(.failure(error)) }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { finish(.failure(error)) }
}

private final class CloudNoRedirects: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) { completionHandler(nil) }
}

/// An unprivileged login browser. Only an authenticated portal directory plus a
/// live catalog can admit a source; reaching a URL alone never grants a bridge.
struct CloudLoginView: UIViewRepresentable {
    let cloud: NativeCloudSession
    let expected: OwnerConnection?
    let desktopId: String?
    let onAdmission: @MainActor (CloudDesktopSource, OwnerDesktopCatalog, String?) async throws -> Void
    let onError: @MainActor (String) -> Void
    func makeCoordinator() -> Coordinator { Coordinator(self) }
    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.allowsInlineMediaPlayback = true
        configuration.websiteDataStore = cloud.dataStore
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.underPageBackgroundColor = WorkaNativePalette.uiSurfaceColor
        #if DEBUG
        view.isInspectable = true
        #endif
        view.navigationDelegate = context.coordinator
        let saved = try? expected?.cloudSource?.validated(portal: cloud.portal)
        let request = (try? saved?.entryRequest(desktopId: desktopId)) ?? URLRequest(url: cloud.portal.baseURL.appendingPathComponent("enter"))
        view.load(request)
        return view
    }
    func updateUIView(_ view: WKWebView, context: Context) { context.coordinator.parent = self }
    static func dismantleUIView(_ view: WKWebView, coordinator: Coordinator) {
        coordinator.closed = true; coordinator.operation?.cancel(); view.stopLoading(); view.navigationDelegate = nil
    }
    @MainActor final class Coordinator: NSObject, WKNavigationDelegate {
        var parent: CloudLoginView
        var operation: Task<Void, Never>?
        var closed = false
        private var admitted = false
        init(_ parent: CloudLoginView) { self.parent = parent }
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
            guard let url = action.request.url, url.user == nil, url.password == nil else { decisionHandler(.cancel); return }
            let portal = parent.cloud.portal
            if portal.permitsNavigation(to: url, mainFrame: true) { decisionHandler(.allow); return }
            Task { @MainActor [weak self] in
                guard let self, !self.closed else { decisionHandler(.cancel); return }
                do {
                    let permitted = try await self.parent.cloud.permitsLoginNavigation(to: url)
                    guard !self.closed else { decisionHandler(.cancel); return }
                    if permitted { decisionHandler(.allow); return }
                } catch { }
                if !self.closed {
                    if action.navigationType == .linkActivated, url.scheme == "https" { await UIApplication.shared.open(url) }
                    else { self.parent.onError("无法核对下一步页面的地址，请返回云端入口后重试。") }
                }
                decisionHandler(.cancel)
            }
        }
        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            guard !closed, !admitted, let url = webView.url, ["/workbench", "/workbench/"].contains(url.path) else { return }
            operation?.cancel()
            operation = Task { @MainActor [weak self] in
                guard let self else { return }
                do {
                    let sources = try await self.parent.cloud.sources()
                    guard let source = sources.first(where: { URL(string: $0.origin)?.host == url.host && URL(string: $0.origin)?.port == url.port && URL(string: $0.origin)?.scheme == url.scheme }),
                          self.parent.expected == nil || self.parent.expected?.id == source.id else { throw OwnerShellFailure.identityChanged }
                    let catalog = try await self.parent.cloud.catalog(source, expectedInstance: self.parent.expected?.instanceId)
                    try Task.checkCancellation()
                    guard !self.closed, webView.url == url else { return }
                    let targets = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.filter { $0.name == "desktop" } ?? []
                    guard targets.count <= 1 else { throw OwnerShellFailure.invalidRequest }
                    let desktopId = targets.first?.value ?? self.parent.desktopId
                    if let desktopId { guard catalog.desktops.contains(where: { $0.id == desktopId && !$0.archived }) else { throw OwnerShellFailure("missing-desktop", "目标桌面已变化，请重新选择。") } }
                    try await self.parent.onAdmission(source, catalog, desktopId)
                    self.admitted = true
                } catch {
                    guard !Task.isCancelled, !self.closed else { return }
                    self.parent.onError("云端连接尚未完成，请确认登录状态后重试。")
                }
            }
        }
        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            guard !closed, (error as? URLError)?.code != .cancelled else { return }
            parent.onError("暂时无法连接云端，请检查网络后重试。")
        }
    }
}
