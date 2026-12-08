import Foundation

public enum MiniWindowMode: String, Codable, CaseIterable, Equatable, Sendable {
    /// Automatically arms Picture in Picture when an AI session is running or awaiting user attention.
    case smart
    /// Always arms Picture in Picture while a workbench desktop is connected.
    case always
    /// Only enters Picture in Picture when explicitly started by the user.
    case off

    public var title: String {
        switch self {
        case .smart: return "运行或待处理时自动"
        case .always: return "退后台始终开启"
        case .off: return "仅手动开启"
        }
    }

    public var summary: String {
        switch self {
        case .smart:
            return "首页对话正在回复或等你处理时，切到主屏幕或其他 App 会显示吉祥物。"
        case .always:
            return "连接桌面后，切到主屏幕或其他 App 会显示吉祥物和首页对话的最新回复。"
        case .off:
            return "退到后台时不自动弹出，可随时在个人菜单或此处手动开启小窗。"
        }
    }
}

public enum MiniWindowActivityState: String, Codable, Equatable, Sendable {
    case needsAttention = "needs-attention"
    case working = "working"
    case unread = "unread"
    case idle = "idle"
}

private func validMiniWindowText(_ value: String, maxUTF16: Int, allowEmpty: Bool = false) -> Bool {
    if !allowEmpty && value.isEmpty { return false }
    return value.utf16.count <= maxUTF16 && !value.unicodeScalars.contains { $0.value == 0 }
}

private func validMiniWindowInternalHref(_ value: String) -> Bool {
    guard value.hasPrefix("/"), !value.hasPrefix("//"),
          value.utf8.count <= 1024,
          !value.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7f }) else {
        return false
    }
    return true
}

public struct MiniWindowMascot: Codable, Equatable, Sendable {
    public let sessionId: String?
    public let working: Bool
    public let reply: String?
    public init(sessionId: String? = nil, working: Bool = false, reply: String? = nil) {
        self.sessionId = sessionId; self.working = working; self.reply = reply
    }
    /// AVKit uses this hint when choosing the actual system window size.
    public var preferredContentSize: CGSize {
        if working { return CGSize(width: 96, height: 56) }
        return reply == nil ? CGSize(width: 56, height: 56) : CGSize(width: 280, height: 68)
    }
    public func validated() throws -> Self {
        guard sessionId.map(validNotificationIdentifier) ?? (!working && reply == nil),
              reply.map({validMiniWindowText($0, maxUTF16: 320)}) ?? true else { throw NativeBridgeError.invalidRequest }
        return self
    }
}

public struct OwnerMascotSnapshot: Decodable, Sendable {
    public let desktopProtocolVersion: Int
    public let instanceId: String
    public let desktopId: String
    public let mascot: MiniWindowMascot
    public func validated(instance: String, desktop: String) throws -> MiniWindowMascot {
        guard desktopProtocolVersion == 1, instanceId == instance, desktopId == desktop else { throw MobileClientError.invalidResponse }
        return try mascot.validated()
    }
}

public struct NativeMiniWindowSnapshot: Codable, Equatable, Sendable {
    public let mascot: MiniWindowMascot?
    public let desktopId: String?
    public let desktopName: String?
    public let state: MiniWindowActivityState
    public let headline: String
    public let detail: String
    public let runningCount: Int
    public let todoCount: Int
    public let online: Bool
    public let targetHref: String?
    public let notificationId: String?

    public init(
        desktopId: String? = nil,
        desktopName: String? = nil,
        state: MiniWindowActivityState,
        headline: String,
        detail: String,
        runningCount: Int = 0,
        todoCount: Int = 0,
        online: Bool = true,
        targetHref: String? = nil,
        notificationId: String? = nil,
        mascot: MiniWindowMascot? = nil
    ) {
        self.desktopId = desktopId
        self.desktopName = desktopName
        self.state = state
        self.headline = headline
        self.detail = detail
        self.runningCount = runningCount
        self.todoCount = todoCount
        self.online = online
        self.targetHref = targetHref
        self.notificationId = notificationId
        self.mascot = mascot
    }

    public func validated() throws -> Self {
        _ = try mascot?.validated()
        guard desktopId.map(validOwnerDesktopText) ?? true,
              desktopName.map({ validMiniWindowText($0, maxUTF16: 120) }) ?? true,
              validMiniWindowText(headline, maxUTF16: 160),
              validMiniWindowText(detail, maxUTF16: 320),
              (0...999).contains(runningCount),
              (0...999).contains(todoCount),
              targetHref.map(validMiniWindowInternalHref) ?? true,
              notificationId.map(validNotificationIdentifier) ?? true else {
            throw NativeBridgeError.invalidRequest
        }
        return self
    }

    public static func parse(_ object: Any) throws -> Self {
        guard let fields = object as? [String: Any] else { throw NativeBridgeError.invalidRequest }
        let allowed: Set<String> = [
            "desktopId", "desktopName", "state", "headline", "detail",
            "runningCount", "todoCount", "online", "targetHref", "notificationId", "mascot"
        ]
        guard Set(fields.keys).isSubset(of: allowed),
              let rawState = fields["state"] as? String,
              let state = MiniWindowActivityState(rawValue: rawState),
              let headline = fields["headline"] as? String,
              let detail = fields["detail"] as? String,
              let runningCount = fields["runningCount"] as? Int,
              let todoCount = fields["todoCount"] as? Int,
              let online = fields["online"] as? Bool else {
            throw NativeBridgeError.invalidRequest
        }
        func optionalString(_ key: String) throws -> String? {
            guard let raw = fields[key], !(raw is NSNull) else { return nil }
            guard let text = raw as? String else { throw NativeBridgeError.invalidRequest }
            return text
        }
        var mascot: MiniWindowMascot?
        if let raw = fields["mascot"] {
            guard let value = raw as? [String:Any], Set(value.keys).isSubset(of: ["sessionId","working","reply"]),
                  JSONSerialization.isValidJSONObject(value) else { throw NativeBridgeError.invalidRequest }
            guard let parsed = try? JSONDecoder().decode(MiniWindowMascot.self, from: JSONSerialization.data(withJSONObject: value)) else { throw NativeBridgeError.invalidRequest }
            mascot = parsed
        }
        return try Self(
            desktopId: try optionalString("desktopId"),
            desktopName: try optionalString("desktopName"),
            state: state,
            headline: headline,
            detail: detail,
            runningCount: runningCount,
            todoCount: todoCount,
            online: online,
            targetHref: try optionalString("targetHref"),
            notificationId: try optionalString("notificationId"),
            mascot: mascot
        ).validated()
    }
}

public struct MiniWindowPresentation: Equatable, Sendable {
    public enum Tone: String, Equatable, Sendable {
        case attention
        case working
        case unread
        case offline
        case idle
    }

    public let sourceTitle: String
    public let badgeText: String
    public let tone: Tone
    public let headline: String
    public let detail: String
    public let metricsText: String?
    public let isOnline: Bool

    public init(
        sourceTitle: String,
        badgeText: String,
        tone: Tone,
        headline: String,
        detail: String,
        metricsText: String?,
        isOnline: Bool
    ) {
        self.sourceTitle = sourceTitle
        self.badgeText = badgeText
        self.tone = tone
        self.headline = headline
        self.detail = detail
        self.metricsText = metricsText
        self.isOnline = isOnline
    }

    public static func shouldArm(
        supported: Bool,
        hasConnectedWorkbench: Bool,
        mode: MiniWindowMode,
        manuallyPinned: Bool,
        isPictureInPictureActive: Bool,
        snapshot: NativeMiniWindowSnapshot?
    ) -> Bool {
        guard supported, hasConnectedWorkbench else { return false }
        if isPictureInPictureActive || manuallyPinned { return true }
        switch mode {
        case .always:
            return true
        case .smart:
            guard let snapshot else { return false }
            return snapshot.state == .needsAttention
                || snapshot.state == .working
                || snapshot.todoCount > 0
                || snapshot.runningCount > 0
        case .off:
            return false
        }
    }

    public static func resolve(
        connectionName: String?,
        connectionStatus: OwnerConnectionStatus?,
        pageReady: Bool,
        pageError: String?,
        snapshot: NativeMiniWindowSnapshot?
    ) -> MiniWindowPresentation {
        let baseSource = (connectionName?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? "Worka"
        let customDesktop = snapshot?.desktopName?.trimmingCharacters(in: .whitespacesAndNewlines)
        let sourceTitle: String
        if let customDesktop, !customDesktop.isEmpty,
           customDesktop != "工作台", customDesktop != "我的工作台", customDesktop != baseSource {
            sourceTitle = "\(baseSource) · \(customDesktop)"
        } else {
            sourceTitle = baseSource
        }

        if let snapshot {
            let effectiveOnline = snapshot.online && connectionStatus != .offline && connectionStatus != .authRequired && pageError == nil
            var metrics: [String] = []
            if !effectiveOnline {
                metrics.append(connectionStatus == .connecting ? "重连中" : "离线")
            }
            if snapshot.todoCount > 0, snapshot.state != .needsAttention {
                metrics.append("\(snapshot.todoCount) 待处理")
            }
            if snapshot.runningCount > 0, snapshot.state != .working {
                metrics.append("\(snapshot.runningCount) 运行中")
            }
            let metricsText = metrics.isEmpty ? nil : metrics.joined(separator: " · ")

            switch snapshot.state {
            case .needsAttention:
                let badge = snapshot.todoCount > 1 ? "\(snapshot.todoCount) 项待处理" : "等你处理"
                return MiniWindowPresentation(
                    sourceTitle: sourceTitle,
                    badgeText: badge,
                    tone: .attention,
                    headline: snapshot.headline,
                    detail: snapshot.detail,
                    metricsText: metricsText,
                    isOnline: effectiveOnline
                )
            case .working:
                let badge = snapshot.runningCount > 1 ? "\(snapshot.runningCount) 个运行中" : "运行中"
                return MiniWindowPresentation(
                    sourceTitle: sourceTitle,
                    badgeText: badge,
                    tone: .working,
                    headline: snapshot.headline,
                    detail: snapshot.detail,
                    metricsText: metricsText,
                    isOnline: effectiveOnline
                )
            case .unread:
                return MiniWindowPresentation(
                    sourceTitle: sourceTitle,
                    badgeText: "新回复",
                    tone: .unread,
                    headline: snapshot.headline,
                    detail: snapshot.detail,
                    metricsText: metricsText,
                    isOnline: effectiveOnline
                )
            case .idle:
                return MiniWindowPresentation(
                    sourceTitle: sourceTitle,
                    badgeText: effectiveOnline ? "已就绪" : "重连中",
                    tone: effectiveOnline ? .idle : .offline,
                    headline: snapshot.headline,
                    detail: snapshot.detail,
                    metricsText: effectiveOnline ? metricsText : nil,
                    isOnline: effectiveOnline
                )
            }
        }

        if let pageError, !pageError.isEmpty {
            return MiniWindowPresentation(
                sourceTitle: sourceTitle,
                badgeText: "连接中断",
                tone: .offline,
                headline: "等待恢复桌面连接",
                detail: pageError,
                metricsText: nil,
                isOnline: false
            )
        }

        return MiniWindowPresentation(
            sourceTitle: sourceTitle,
            badgeText: pageReady ? "已连接" : "正在连接",
            tone: .idle,
            headline: pageReady ? "桌面已就绪" : "正在同步工作台",
            detail: "切回其他应用时可通过小窗实时查看对话与待处理事项。",
            metricsText: nil,
            isOnline: pageReady
        )
    }
}
