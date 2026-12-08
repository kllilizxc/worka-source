import AVFoundation
import AVKit
import SwiftUI
import UIKit
import WorkaMobileCore

@MainActor
final class MiniWindowCardModel: ObservableObject {
    @Published var mascot = MiniWindowMascot()
    @Published var appearanceOverride: ColorScheme?
}

@MainActor
final class NativeMiniWindowManager: NSObject, ObservableObject, AVPictureInPictureControllerDelegate {
    static let shared = NativeMiniWindowManager()
    private static let modeDefaultsKey = "worka.miniWindowMode"

    @Published private(set) var isSystemPiPSupported = AVPictureInPictureController.isPictureInPictureSupported()
    /// True when the system-wide Picture in Picture window is floating outside the app.
    @Published private(set) var isActive = false
    /// True when background Picture in Picture is armed and ready for Home transition.
    @Published private(set) var isArmed = false
    @Published private(set) var manuallyPinned = false
    @Published private(set) var lastError: String?
    @Published var mode: MiniWindowMode {
        didSet {
            guard oldValue != mode else { return }
            UserDefaults.standard.set(mode.rawValue, forKey: Self.modeDefaultsKey)
            reconcile()
            notifyStateChanged()
        }
    }

    var onStateChange: (@MainActor () -> Void)?
    var onRestoreTarget: (@MainActor (_ connectionId: String?, _ snapshot: NativeMiniWindowSnapshot) -> Void)?

    fileprivate let cardModel = MiniWindowCardModel()
    private weak var sourceView: UIView?
    private var pipController: AVPictureInPictureController?
    private var videoCallController: AVPictureInPictureVideoCallViewController?
    private var hostingController: UIHostingController<MiniWindowCardView>?
    private var possibleObservation: NSKeyValueObservation?
    private var activeObservation: NSKeyValueObservation?
    private var audioSessionActive = false
    private var restoredFromSystemPiP = false
    private var stoppingForForegroundReturn = false
    private var startWhenPossible = false

    private var hasConnectedWorkbench = false
    private var activeConnectionId: String?
    private var connectionStatus: OwnerConnectionStatus?
    private var pageError: String?
    private var foreground = true
    private var snapshot: NativeMiniWindowSnapshot?
    private var selectedDesktopId: String?
    private var snapshotRevision = 0

    override private init() {
        let saved = UserDefaults.standard.string(forKey: Self.modeDefaultsKey)
            .flatMap(MiniWindowMode.init(rawValue:))
        self.mode = saved ?? .smart
        super.init()
    }

    var isOpenOrActive: Bool {
        manuallyPinned || isActive
    }

    var actionTitle: String {
        if isActive { return "关闭小窗" }
        return manuallyPinned ? "取消小窗待命" : "开启小窗"
    }

    var statusMessage: String {
        if isActive {
            return "系统画中画小窗正在悬浮展示"
        }
        if !isSystemPiPSupported {
            return "当前设备未提供系统画中画"
        }
        if manuallyPinned { return "切到其他 App 后显示吉祥物" }
        if isArmed {
            return "切到其他 App 后显示吉祥物"
        }
        switch mode {
        case .smart:
            return "首页对话正在回复或等你处理时自动开启"
        case .always:
            return hasConnectedWorkbench ? "退到后台时自动开启小窗" : "连接桌面后退后台自动开启小窗"
        case .off:
            return "自动小窗已关闭，可随时手动开启"
        }
    }

    func clientInfoFields() -> [String: Any] {
        [
            "miniWindowSupported": isSystemPiPSupported,
            "miniWindowSystemPiP": isSystemPiPSupported,
            "miniWindowActive": isActive,
            "miniWindowArmed": isArmed,
            "miniWindowPinned": manuallyPinned,
            "miniWindowMode": mode.rawValue,
        ]
    }

    func setAppearanceOverride(_ colorScheme: ColorScheme?) {
        if cardModel.appearanceOverride != colorScheme {
            cardModel.appearanceOverride = colorScheme
        }
        if let hostingController {
            switch colorScheme {
            case .dark: hostingController.overrideUserInterfaceStyle = .dark
            case .light: hostingController.overrideUserInterfaceStyle = .light
            case nil: hostingController.overrideUserInterfaceStyle = .unspecified
            @unknown default: hostingController.overrideUserInterfaceStyle = .unspecified
            }
        }
    }

    fileprivate func attachSourceView(_ view: UIView) {
        if sourceView !== view {
            sourceView = view
            if pipController != nil, !isActive {
                tearDownController(keepAudio: false)
            }
        }
        reconcile()
    }

    fileprivate func detachSourceView(_ view: UIView) {
        guard sourceView === view else { return }
        sourceView = nil
        if !isActive {
            tearDownController(keepAudio: false)
            setArmed(false)
        }
    }

    func updateWorkbenchContext(
        hasConnectedWorkbench: Bool,
        connectionId: String?,
        desktopId: String?,
        connectionStatus: OwnerConnectionStatus?,
        foreground: Bool,
        pageError: String?
    ) {
        let wasForeground = self.foreground
        var changed = false
        if activeConnectionId != connectionId || selectedDesktopId != desktopId {
            if activeConnectionId != connectionId || snapshot?.desktopId != desktopId {
                snapshot = nil
            }
            activeConnectionId = connectionId
            selectedDesktopId = desktopId
            snapshotRevision &+= 1
            changed = true
        }
        if self.hasConnectedWorkbench != hasConnectedWorkbench
            || self.connectionStatus != connectionStatus
            || self.foreground != foreground
            || self.pageError != pageError {
            changed = true
        }
        self.hasConnectedWorkbench = hasConnectedWorkbench
        self.connectionStatus = connectionStatus
        self.foreground = foreground
        self.pageError = pageError
        if !hasConnectedWorkbench {
            setManuallyPinned(false)
            snapshot = nil
        } else if !wasForeground, foreground, isActive {
            // Automatically hand system PiP back to the foreground app on activation.
            stoppingForForegroundReturn = true
            pipController?.stopPictureInPicture()
        }
        if changed {
            refreshCardPresentation()
        }
        reconcile()
    }

    func updateSnapshot(_ next: NativeMiniWindowSnapshot, connectionId: String?, fromHost: Bool = false) {
        if let connectionId, let activeConnectionId, connectionId != activeConnectionId {
            return
        }
        if let selectedDesktopId, let incoming = next.desktopId, selectedDesktopId != incoming { return }
        if fromHost, let mascot = next.mascot { showMascot(mascot) }
        guard snapshot != next else { return }
        snapshotRevision &+= 1
        snapshot = next
        if !fromHost { refreshCardPresentation() }
        reconcile()
    }

    func pollMascot(connectionId: String, load: (String) async throws -> MiniWindowMascot) async {
        guard connectionId == activeConnectionId, isActive, !foreground, let desktop = selectedDesktopId ?? snapshot?.desktopId else { return }
        let revision = snapshotRevision
        let result = try? await load(desktop)
        guard !Task.isCancelled, !foreground, isActive, revision == snapshotRevision, connectionId == activeConnectionId else { return }
        if let result {
            let next = NativeMiniWindowSnapshot(desktopId: desktop, state: result.working ? .working : .idle,
                headline: "Super Agent", detail: result.reply ?? "Super Agent", runningCount: result.working ? 1 : 0,
                targetHref: result.sessionId == nil ? nil : "/", mascot: result)
            updateSnapshot(next, connectionId: connectionId, fromHost: true)
        } else if cardModel.mascot.working {
            let previous = cardModel.mascot
            showMascot(MiniWindowMascot(sessionId: previous.sessionId, reply: previous.reply))
        }
    }

    func revokeConnection(_ connectionId: String) {
        guard activeConnectionId == connectionId else { return }
        snapshotRevision &+= 1
        snapshot = nil
        closeMiniWindow()
        refreshCardPresentation()
    }

    @discardableResult
    func toggleMiniWindow() -> [String: Any] {
        guard isSystemPiPSupported else { return clientInfoFields() }
        guard hasConnectedWorkbench else {
            setLastError("请先连接桌面后再开启小窗")
            notifyStateChanged()
            return clientInfoFields()
        }
        setLastError(nil)
        if isOpenOrActive {
            closeMiniWindow()
            return clientInfoFields()
        }
        setManuallyPinned(true)
        startWhenPossible = true
        refreshCardPresentation()
        reconcile()
        startPictureInPictureIfReady()
        notifyStateChanged()
        return clientInfoFields()
    }

    func closeMiniWindow() {
        startWhenPossible = false
        setManuallyPinned(false)
        if isActive {
            pipController?.stopPictureInPicture()
        }
        reconcile()
        notifyStateChanged()
    }

    private func startPictureInPictureIfReady() {
        guard startWhenPossible, let controller = pipController, !isActive else { return }
        guard controller.isPictureInPicturePossible else { return }
        startWhenPossible = false
        controller.startPictureInPicture()
    }

    private func refreshCardPresentation() {
        let value = snapshot?.mascot ?? MiniWindowMascot()
        let connected = snapshot?.online == true && connectionStatus != .offline && connectionStatus != .authRequired && pageError == nil
        let next = MiniWindowMascot(sessionId: value.sessionId, working: connected && value.working, reply: value.reply)
        showMascot(next)
    }

    private func showMascot(_ value: MiniWindowMascot) {
        guard cardModel.mascot != value else { return }
        cardModel.mascot = value
        if let controller = videoCallController, controller.preferredContentSize != value.preferredContentSize {
            controller.preferredContentSize = value.preferredContentSize
        }
    }

    private func reconcile() {
        let supported = AVPictureInPictureController.isPictureInPictureSupported()
        if isSystemPiPSupported != supported {
            isSystemPiPSupported = supported
        }
        let shouldArm = MiniWindowPresentation.shouldArm(
            supported: supported,
            hasConnectedWorkbench: hasConnectedWorkbench,
            mode: mode,
            manuallyPinned: manuallyPinned,
            isPictureInPictureActive: isActive,
            snapshot: snapshot?.mascot == nil ? nil : snapshot
        )
        guard shouldArm else {
            if !isActive {
                tearDownController(keepAudio: false)
            }
            setArmed(false)
            return
        }

        guard let view = sourceView, view.window != nil, view.bounds.width > 0, view.bounds.height > 0 else {
            setArmed(false)
            return
        }

        activateAudioSessionIfNeeded()
        if pipController == nil {
            setupController(sourceView: view)
        }
        pipController?.canStartPictureInPictureAutomaticallyFromInline = true
        setArmed(true)
    }

    private func setArmed(_ next: Bool) {
        guard isArmed != next else { return }
        isArmed = next
        notifyStateChanged()
    }

    private func setManuallyPinned(_ next: Bool) {
        guard manuallyPinned != next else { return }
        manuallyPinned = next
    }

    private func setLastError(_ next: String?) {
        guard lastError != next else { return }
        lastError = next
    }

    private func notifyStateChanged() {
        onStateChange?()
    }

    private func activateAudioSessionIfNeeded() {
        guard !audioSessionActive else { return }
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, mode: .default, options: [])
            try session.setActive(true)
            audioSessionActive = true
        } catch {
            setLastError("小窗后台音频会话未能启用")
        }
    }

    private func deactivateAudioSessionIfNeeded() {
        guard audioSessionActive else { return }
        audioSessionActive = false
        try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
    }

    private func setupController(sourceView: UIView) {
        let callVC = AVPictureInPictureVideoCallViewController()
        callVC.preferredContentSize = cardModel.mascot.preferredContentSize

        let host = UIHostingController(rootView: MiniWindowCardView(model: cardModel))
        switch cardModel.appearanceOverride {
        case .dark: host.overrideUserInterfaceStyle = .dark
        case .light: host.overrideUserInterfaceStyle = .light
        case nil: host.overrideUserInterfaceStyle = .unspecified
        @unknown default: host.overrideUserInterfaceStyle = .unspecified
        }
        host.view.backgroundColor = .clear
        host.view.translatesAutoresizingMaskIntoConstraints = false

        callVC.addChild(host)
        callVC.view.addSubview(host.view)
        NSLayoutConstraint.activate([
            host.view.topAnchor.constraint(equalTo: callVC.view.topAnchor),
            host.view.bottomAnchor.constraint(equalTo: callVC.view.bottomAnchor),
            host.view.leadingAnchor.constraint(equalTo: callVC.view.leadingAnchor),
            host.view.trailingAnchor.constraint(equalTo: callVC.view.trailingAnchor),
        ])
        host.didMove(toParent: callVC)

        let contentSource = AVPictureInPictureController.ContentSource(
            activeVideoCallSourceView: sourceView,
            contentViewController: callVC
        )
        let controller = AVPictureInPictureController(contentSource: contentSource)
        controller.delegate = self
        controller.canStartPictureInPictureAutomaticallyFromInline = true

        possibleObservation = controller.observe(\.isPictureInPicturePossible, options: [.new]) { [weak self] pip, _ in
            let possible = pip.isPictureInPicturePossible
            Task { @MainActor [weak self] in
                guard let self else { return }
                if possible {
                    if !self.isArmed {
                        self.setArmed(true)
                    }
                    self.startPictureInPictureIfReady()
                }
            }
        }
        activeObservation = controller.observe(\.isPictureInPictureActive, options: [.new]) { [weak self] pip, _ in
            let active = pip.isPictureInPictureActive
            Task { @MainActor [weak self] in
                guard let self, self.isActive != active else { return }
                self.isActive = active
                self.notifyStateChanged()
            }
        }

        self.hostingController = host
        self.videoCallController = callVC
        self.pipController = controller
    }

    private func tearDownController(keepAudio: Bool) {
        startWhenPossible = false
        possibleObservation?.invalidate()
        possibleObservation = nil
        activeObservation?.invalidate()
        activeObservation = nil
        if let controller = pipController {
            controller.canStartPictureInPictureAutomaticallyFromInline = false
            controller.contentSource = nil
            controller.delegate = nil
        }
        pipController = nil
        hostingController = nil
        videoCallController = nil
        if !keepAudio {
            deactivateAudioSessionIfNeeded()
        }
    }

    // MARK: - AVPictureInPictureControllerDelegate

    nonisolated func pictureInPictureControllerDidStartPictureInPicture(
        _ pictureInPictureController: AVPictureInPictureController
    ) {
        Task { @MainActor [weak self] in
            guard let self else { return }
            self.startWhenPossible = false
            self.restoredFromSystemPiP = false
            self.setLastError(nil)
            if !self.isActive {
                self.isActive = true
                self.notifyStateChanged()
            }
        }
    }

    nonisolated func pictureInPictureController(
        _ pictureInPictureController: AVPictureInPictureController,
        failedToStartPictureInPictureWithError error: Error
    ) {
        Task { @MainActor [weak self] in
            guard let self else { return }
            self.startWhenPossible = false
            if self.isActive {
                self.isActive = false
            }
            self.setLastError("系统画中画未能启动")
            self.reconcile()
            self.notifyStateChanged()
        }
    }

    nonisolated func pictureInPictureControllerDidStopPictureInPicture(
        _ pictureInPictureController: AVPictureInPictureController
    ) {
        Task { @MainActor [weak self] in
            guard let self else { return }
            if self.isActive {
                self.isActive = false
            }
            if self.stoppingForForegroundReturn && !self.restoredFromSystemPiP {
                self.stoppingForForegroundReturn = false
            } else {
                self.stoppingForForegroundReturn = false
                self.setManuallyPinned(false)
            }
            self.restoredFromSystemPiP = false
            self.reconcile()
            self.notifyStateChanged()
        }
    }

    nonisolated func pictureInPictureControllerRestoreUserInterfaceForPictureInPictureStop(
        _ pictureInPictureController: AVPictureInPictureController
    ) async -> Bool {
        await MainActor.run {
            self.restoredFromSystemPiP = true
            if let snapshot = self.snapshot, snapshot.mascot?.sessionId != nil {
                self.onRestoreTarget?(self.activeConnectionId, snapshot)
            }
            return true
        }
    }
}

// MARK: - Invisible Source Anchor View

final class MiniWindowSourceUIView: UIView {
    var onReadyChange: (@MainActor (MiniWindowSourceUIView, Bool) -> Void)?
    private var lastReportedReady: Bool?

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        isOpaque = false
        isUserInteractionEnabled = false
        isAccessibilityElement = false
        accessibilityElementsHidden = true
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        scheduleReadinessReport()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        scheduleReadinessReport()
    }

    private func scheduleReadinessReport() {
        let ready = window != nil && bounds.width > 0 && bounds.height > 0 && !isHidden && alpha > 0
        guard lastReportedReady != ready else { return }
        lastReportedReady = ready
        Task { @MainActor [weak self] in
            guard let self else { return }
            self.onReadyChange?(self, ready)
        }
    }
}

struct MiniWindowSourceAnchor: UIViewRepresentable {
    func makeUIView(context: Context) -> MiniWindowSourceUIView {
        let view = MiniWindowSourceUIView()
        view.onReadyChange = { anchor, ready in
            if ready {
                NativeMiniWindowManager.shared.attachSourceView(anchor)
            } else {
                NativeMiniWindowManager.shared.detachSourceView(anchor)
            }
        }
        return view
    }

    func updateUIView(_ uiView: MiniWindowSourceUIView, context: Context) {}

    static func dismantleUIView(_ uiView: MiniWindowSourceUIView, coordinator: ()) {
        uiView.onReadyChange = nil
        Task { @MainActor in
            NativeMiniWindowManager.shared.detachSourceView(uiView)
        }
    }
}

// MARK: - System PiP content

@MainActor
struct MiniWindowCardView: View {
    @ObservedObject var model: MiniWindowCardModel
    @Environment(\.colorScheme) private var systemColorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let dark = (model.appearanceOverride ?? systemColorScheme) == .dark
        let value = model.mascot
        let reply = value.working ? nil : value.reply
        let surface = dark ? Color(red: 0.165, green: 0.169, blue: 0.188) : Color(red: 0.969, green: 0.969, blue: 0.973)
        let eyeColor = dark ? Color(red: 0.949, green: 0.941, blue: 0.918) : Color(red: 0.094, green: 0.094, blue: 0.106)
        let textColor = dark ? Color(red: 0.87, green: 0.87, blue: 0.89) : Color(red: 0.18, green: 0.19, blue: 0.21)

        ZStack {
            surface
            if let reply {
                HStack(alignment: .center, spacing: 10) {
                    eyeSymbol(working: value.working, color: eyeColor)
                    Text(reply)
                        .font(.system(size: 13.5, weight: .medium))
                        .lineLimit(2)
                        .minimumScaleFactor(0.85)
                        .foregroundStyle(textColor)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
            } else {
                eyeSymbol(working: value.working, color: eyeColor)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .ignoresSafeArea()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(value.working ? "吉祥物正在回复" : value.reply ?? "吉祥物")
    }

    @ViewBuilder
    private func eyeSymbol(working: Bool, color: Color) -> some View {
        Group {
            if working && !reduceMotion {
                PhaseAnimator([false, true]) { alternate in
                    eyes(left: alternate ? 7 : 13, right: alternate ? 13 : 7)
                } animation: { _ in .easeInOut(duration: 0.55) }
            } else {
                eyes(left: 13, right: working ? 7 : 13)
            }
        }
        .foregroundStyle(color)
    }

    private func eyes(left: CGFloat, right: CGFloat) -> some View {
        HStack(spacing: 6) {
            Capsule().frame(width: 5, height: left)
            Capsule().frame(width: 5, height: right)
        }
        .frame(height: 13)
    }
}
