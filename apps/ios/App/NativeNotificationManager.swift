import BackgroundTasks
import SwiftUI
import UIKit
import UserNotifications
import WorkaMobileCore

@MainActor
final class WorkaAppDelegate: NSObject, UIApplicationDelegate {
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        let manager = NativeNotificationManager.shared
        UNUserNotificationCenter.current().delegate = manager
        manager.registerReplyActions()
        manager.registerBackgroundRefreshIfSupported()
        return true
    }
}

@MainActor
final class NativeNotificationManager: NSObject, ObservableObject, UNUserNotificationCenterDelegate {
    static let shared = NativeNotificationManager()

    @Published private(set) var authorizationStatus: UNAuthorizationStatus = .notDetermined
    @Published private(set) var statusMessage = "尚未开启系统通知"
    @Published private(set) var requesting = false
    @Published var pendingOpen: NotificationOpenTarget?

    var backgroundPollHandler: (@MainActor () async -> Bool)?

    private let deduplication: NotificationDeduplicationStore
    private var activeConnectionId: String?
    private var activeDesktopId: String?
    private var foreground = false
    private var pageReady = false
    private var backgroundTaskId: UIBackgroundTaskIdentifier = .invalid
    private var backgroundTaskRegistered = false
    private var hasConnections = false
    private var didAutoRequestAuthorization = false
    private enum ReplyAction {
        static let category = "worka.conversation"
        static let send = "worka.conversation.reply"
        static let retryCategory = "worka.conversation.reply-failed"
        static let retry = "worka.conversation.retry"
    }

    func registerReplyActions() {
        let input = UNTextInputNotificationAction(identifier: ReplyAction.send, title: "回复",
            options: [.authenticationRequired], textInputButtonTitle: "发送", textInputPlaceholder: "回复这段对话")
        let retry = UNNotificationAction(identifier: ReplyAction.retry, title: "重试发送", options: [.authenticationRequired])
        UNUserNotificationCenter.current().setNotificationCategories([
            UNNotificationCategory(identifier: ReplyAction.category, actions: [input], intentIdentifiers: [], options: []),
            UNNotificationCategory(identifier: ReplyAction.retryCategory, actions: [retry], intentIdentifiers: [], options: []),
        ])
    }

    static var backgroundRefreshIdentifier: String? {
        NotificationRefreshIdentifier.resolve()
    }

    override private init() {
        let fileURL = try? FileManager.default
            .url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            .appendingPathComponent("delivered-notifications.json")
        self.deduplication = NotificationDeduplicationStore(fileURL: fileURL)
        super.init()
    }

    var isAuthorized: Bool {
        switch authorizationStatus {
        case .authorized, .provisional, .ephemeral:
            return true
        case .notDetermined, .denied:
            return false
        @unknown default:
            return false
        }
    }

    var actionTitle: String {
        switch authorizationStatus {
        case .notDetermined:
            return "开启系统通知"
        case .denied:
            return "前往系统设置开启通知"
        case .authorized, .provisional, .ephemeral:
            return "管理通知设置"
        @unknown default:
            return "检查通知权限"
        }
    }

    func updatePresentationState(
        connectionId: String?,
        desktopId: String?,
        foreground: Bool,
        pageReady: Bool,
        hasConnections: Bool
    ) {
        self.activeConnectionId = connectionId
        self.activeDesktopId = desktopId
        self.foreground = foreground
        self.pageReady = pageReady
        self.hasConnections = hasConnections

        if foreground {
            endBackgroundGraceWindow()
        } else {
            beginBackgroundGraceWindow()
            scheduleBackgroundRefreshIfNeeded()
        }
    }

    func refreshAuthorizationStatus() async {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        applyStatus(settings.authorizationStatus)
    }

    func requestAuthorizationAutomaticallyIfNeeded() async {
        guard !didAutoRequestAuthorization, !requesting else { return }
        #if DEBUG
        if Bundle.main.bundleIdentifier?.hasPrefix("dev.worka.mobile.uitest.") == true { return }
        #endif
        didAutoRequestAuthorization = true
        await refreshAuthorizationStatus()
        guard authorizationStatus == .notDetermined else { return }
        requesting = true
        defer { requesting = false }
        _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .badge, .sound])
        await refreshAuthorizationStatus()
    }

    func requestOrManageAuthorization() async {
        guard !requesting else { return }
        requesting = true
        defer { requesting = false }

        let current = await UNUserNotificationCenter.current().notificationSettings()
        if current.authorizationStatus == .notDetermined {
            do {
                _ = try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .badge, .sound])
            } catch {
                statusMessage = "系统通知授权请求未完成，请稍后重试"
                return
            }
            await refreshAuthorizationStatus()
            return
        }

        if let url = URL(string: UIApplication.openSettingsURLString) {
            await UIApplication.shared.open(url)
        }
        await refreshAuthorizationStatus()
    }

    private func applyStatus(_ status: UNAuthorizationStatus) {
        authorizationStatus = status
        switch status {
        case .notDetermined:
            statusMessage = "尚未开启系统通知"
        case .denied:
            statusMessage = "系统通知已关闭，可在系统设置中重新开启"
        case .authorized:
            statusMessage = "系统通知已开启"
        case .provisional:
            statusMessage = "静默通知已开启"
        case .ephemeral:
            statusMessage = "临时通知已开启"
        @unknown default:
            statusMessage = "通知权限状态未知"
        }
    }

    func seedSeen(connectionId: String, items: [NativeNotificationSeed]) async {
        guard !items.isEmpty else { return }
        try? await deduplication.seed(connectionId: connectionId, items: items)
    }

    func clearDelivered(connectionId: String, notificationIds: [String]) async {
        guard !notificationIds.isEmpty,
              let identifiers = try? await deduplication.identifiers(connectionId: connectionId, notificationIds: notificationIds) else {
            return
        }
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: identifiers)
        center.removeDeliveredNotifications(withIdentifiers: identifiers)
    }

    func revokeConnection(_ connectionId: String) async {
        let prefix = NotificationDeduplicationStore.connectionPrefix(connectionId)
        let tracked = (try? await deduplication.revokeConnection(connectionId)) ?? []
        let center = UNUserNotificationCenter.current()
        let delivered = await center.deliveredNotifications()
            .map(\.request.identifier)
            .filter { $0.hasPrefix(prefix) }
        let pending = await center.pendingNotificationRequests()
            .map(\.identifier)
            .filter { $0.hasPrefix(prefix) }
        let all = Array(Set(tracked + delivered + pending))
        guard !all.isEmpty else { return }
        center.removePendingNotificationRequests(withIdentifiers: all)
        center.removeDeliveredNotifications(withIdentifiers: all)
    }

    func deliverWorkbenchNotification(
        _ payload: NativeNotificationPayload,
        connectionId: String,
        instanceId: String?,
        connectionName: String?,
        multipleConnections: Bool
    ) async {
        await refreshAuthorizationStatus()
        guard isAuthorized else { return }
        // If the user is actively viewing this exact connection in the foreground,
        // mark the occurrence as seen so background refresh will not replay it.
        let suppress = foreground && pageReady && activeConnectionId == connectionId
        guard let shouldAlert = try? await deduplication.record(
            connectionId: connectionId,
            notificationId: payload.id,
            occurrenceId: payload.occurrenceId,
            markOnly: suppress
        ), shouldAlert else {
            return
        }

        let content = UNMutableNotificationContent()
        content.title = payload.title
        if multipleConnections, let name = connectionName?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
            content.subtitle = name
        }
        content.body = payload.body
        content.sound = .default
        content.threadIdentifier = connectionId
        var info = NotificationOpenTarget.workbench(
            connectionId: connectionId,
            desktopId: payload.desktopId,
            notificationId: payload.id,
            href: payload.href
        ).userInfo()
        if let session = payload.replySessionId, let instanceId {
            info["replySessionId"] = session
            info["instanceId"] = instanceId
            info["occurrenceId"] = payload.occurrenceId
            if NotificationReplyTarget(userInfo: info) != nil { content.categoryIdentifier = ReplyAction.category }
        }
        content.userInfo = info

        let identifier = NotificationDeduplicationStore.requestIdentifier(connectionId: connectionId, notificationId: payload.id)
        let request = UNNotificationRequest(identifier: identifier, content: content, trigger: nil)
        try? await UNUserNotificationCenter.current().add(request)
    }

    func deliverBlockedDeviceAction(origin: URL, requestId: String, title: String) async {
        await refreshAuthorizationStatus()
        guard isAuthorized else { return }
        let scopeId = "device-tasks"
        guard let shouldAlert = try? await deduplication.record(
            connectionId: scopeId,
            notificationId: "blocked:\(requestId)",
            occurrenceId: requestId,
            markOnly: foreground
        ), shouldAlert else {
            return
        }

        let content = UNMutableNotificationContent()
        content.title = "提醒任务等待权限设置"
        content.body = "「\(title)」需要提醒权限与默认列表后才能创建。"
        content.sound = .default
        content.threadIdentifier = scopeId
        content.userInfo = NotificationOpenTarget.deviceTasks(origin: origin.absoluteString, requestId: requestId).userInfo()

        let identifier = NotificationDeduplicationStore.requestIdentifier(connectionId: scopeId, notificationId: "blocked:\(requestId)")
        let request = UNNotificationRequest(identifier: identifier, content: content, trigger: nil)
        try? await UNUserNotificationCenter.current().add(request)
    }

    func consumePendingOpen() -> NotificationOpenTarget? {
        defer { pendingOpen = nil }
        return pendingOpen
    }

    // MARK: - Finite Background Grace Window (~30s) & BGAppRefreshTask

    private func beginBackgroundGraceWindow() {
        guard backgroundTaskId == .invalid else { return }
        backgroundTaskId = UIApplication.shared.beginBackgroundTask(withName: "dev.worka.notification-grace") { [weak self] in
            Task { @MainActor in
                self?.endBackgroundGraceWindow()
            }
        }
    }

    private func endBackgroundGraceWindow() {
        guard backgroundTaskId != .invalid else { return }
        let identifier = backgroundTaskId
        backgroundTaskId = .invalid
        UIApplication.shared.endBackgroundTask(identifier)
    }

    func registerBackgroundRefreshIfSupported() {
        guard !backgroundTaskRegistered else { return }
        #if DEBUG
        if Bundle.main.bundleIdentifier?.hasPrefix("dev.worka.mobile.uitest.") == true { return }
        #endif
        guard let identifier = Self.backgroundRefreshIdentifier else { return }
        backgroundTaskRegistered = BGTaskScheduler.shared.register(forTaskWithIdentifier: identifier, using: nil) { task in
            guard let refreshTask = task as? BGAppRefreshTask else {
                task.setTaskCompleted(success: false)
                return
            }
            let work = Task { @MainActor in
                NativeNotificationManager.shared.scheduleBackgroundRefreshIfNeeded()
                let ok = await NativeNotificationManager.shared.backgroundPollHandler?() ?? true
                refreshTask.setTaskCompleted(success: ok)
            }
            refreshTask.expirationHandler = {
                work.cancel()
            }
        }
    }

    func scheduleBackgroundRefreshIfNeeded() {
        guard backgroundTaskRegistered, isAuthorized, hasConnections,
              let identifier = Self.backgroundRefreshIdentifier else { return }
        let request = BGAppRefreshTaskRequest(identifier: identifier)
        request.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
        try? BGTaskScheduler.shared.submit(request)
    }

    // MARK: - UNUserNotificationCenterDelegate

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        let userInfo = notification.request.content.userInfo
        let target = NotificationOpenTarget(userInfo: userInfo)
        return await MainActor.run {
            if case let .workbench(connectionId, _, _, _) = target,
               self.foreground, self.pageReady, self.activeConnectionId == connectionId {
                return []
            }
            return [.banner, .list, .sound]
        }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        let userInfo = response.notification.request.content.userInfo
        let action = response.actionIdentifier
        if action == ReplyAction.send || action == ReplyAction.retry {
            guard let target = NotificationReplyTarget(userInfo: userInfo) else { return }
            let text = action == ReplyAction.send ? (response as? UNTextInputNotificationResponse)?.userText : userInfo["retryText"] as? String
            guard let text, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
            await sendReply(text, to: target)
            return
        }
        guard action == UNNotificationDefaultActionIdentifier else { return }
        guard let target = NotificationOpenTarget(userInfo: userInfo) else { return }
        await MainActor.run {
            self.pendingOpen = target
        }
    }

    private func sendReply(_ text: String, to target: NotificationReplyTarget) async {
        let center = UNUserNotificationCenter.current()
        let id = NotificationDeduplicationStore.requestIdentifier(connectionId: target.connectionId,
            notificationId: "reply:" + target.notificationId + ":" + target.occurrenceId)
        do {
            try await NativeOwnerDirectory.shared.sendNotificationReply(to: target, text: text)
            center.removePendingNotificationRequests(withIdentifiers: [id])
            center.removeDeliveredNotifications(withIdentifiers: [id])
        } catch {
            let content = UNMutableNotificationContent()
            content.title = "回复尚未确认送达"
            content.threadIdentifier = target.connectionId
            var info = NotificationOpenTarget.workbench(connectionId: target.connectionId, desktopId: target.desktopId,
                notificationId: target.notificationId, href: nil).userInfo()
            if (try? target.requestBody(text)) == nil {
                content.body = "快捷回复最多支持 2000 字，请打开原对话发送。"
            } else if case MobileClientError.http(409) = error {
                content.body = "这条通知已更新，请打开原对话继续。"
            } else if let failure = error as? OwnerShellFailure, failure.code != "offline" {
                content.body = "请打开 Worka 核对连接，并到原对话继续。"
            } else if case let MobileClientError.http(status) = error, [400, 401, 403, 404, 410].contains(status) {
                content.body = "请打开 Worka 核对连接，并到原对话继续。"
            } else {
                content.body = "可重试发送，或点按通知打开原对话。"
                content.categoryIdentifier = ReplyAction.retryCategory
                info["instanceId"] = target.instanceId
                info["replySessionId"] = target.sessionId
                info["occurrenceId"] = target.occurrenceId
                info["retryText"] = text
            }
            content.userInfo = info
            try? await center.add(UNNotificationRequest(identifier:id, content:content, trigger:nil))
        }
    }
}
