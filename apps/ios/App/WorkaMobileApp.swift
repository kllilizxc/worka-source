import SwiftUI
import WebKit
import VisionKit
import AVFoundation
import WorkaMobileCore

@main
struct WorkaMobileApp: App {
    @UIApplicationDelegateAdaptor(WorkaAppDelegate.self) private var appDelegate
    var body: some Scene { WindowGroup { AssistantView() } }
}

struct AssistantView: View {
    @AppStorage("worka.serverAddress") private var address = ""
    @State private var draft = ""
    @State private var policy: ConnectionPolicy?
    @State private var settings = false
    @State private var connectionDetails = false
    @State private var cloudLogin = false
    @State private var cloudTarget: OwnerConnection?
    @State private var cloudError: String?
    @State private var cloudGeneration = UUID()
    @State private var restored = false
    @State private var restoring = true
    @State private var resumingPairing = false
    @State private var approvalTask: Task<Void, Never>?
    @State private var tasks = false
    @State private var account = false
    @State private var accountConnection = false
    @State private var error: String?
    @State private var connectionError: String?
    @FocusState private var addressFocused: Bool
    private enum PairingField: Hashable { case invitation, connectionName, deviceName }
    @FocusState private var pairingFocused: PairingField?
    @State private var loading = false
    @State private var pageReady = false
    @State private var nativeAppearance: ColorScheme?
    @State private var generation = UUID()
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @State private var eventStore: EventKitReminderStore?
    @State private var reminderLists: [ReminderList] = []
    @State private var selectedList = ""
    @State private var permissionStatus = "尚未请求提醒权限"
    @State private var probeBusy = false
    @State private var calendars: [ReminderList] = []
    @State private var selectedCalendars: Set<String> = []
    @State private var includeLocation = false
    @State private var calendarPermission = "尚未请求日历权限"
    @StateObject private var deviceSession = DeviceSession()
    @State private var deviceToken = ""
    @StateObject private var nativePairing = NativePairingSession()
    @StateObject private var ownerDirectory = NativeOwnerDirectory.shared
    @ObservedObject private var notifications = NativeNotificationManager.shared
    @ObservedObject private var miniWindow = NativeMiniWindowManager.shared
    @State private var initialOpen: OwnerOpenRequest?
    @State private var pendingLiveOpen: NotificationOpenTarget?
    @State private var pendingMiniWindowRestore: NativeMiniWindowSnapshot?
    @State private var pendingWidgetOpen: WidgetDeepLink?
    @State private var deferredWidgetOpen: WidgetDeepLink?
    @State private var miniWindowRevision: UInt64 = 0
    @State private var miniWindowPollTask: Task<Void, Never>?
    @State private var foregroundWidgetPollTask: Task<Void, Never>?
    @State private var backgroundGraceWidgetTask: Task<Void, Never>?
    @State private var checkingOwner = false
    @State private var pairingLink = ""
    @State private var deviceLabel = UIDevice.current.userInterfaceIdiom == .pad ? "我的 iPad" : "我的 iPhone"
    @State private var bindingNoteId = ""
    @State private var pairFake = false
    @State private var scanningPair = false
    @State private var scannerMessage: String?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var currentConnection: OwnerConnection? {
        ownerDirectory.registry.connections.first { $0.origin == policy?.baseURL.absoluteString }
    }

    var body: some View {
        ZStack {
            ZStack {
                if let policy {
                    WorkbenchView(policy: policy, foreground: scenePhase == .active, loading: $loading, error: $error, pageReady: $pageReady, owners: ownerDirectory,
                                  initialOpen: initialOpen,
                                  didConsumeInitialOpen: { initialOpen = nil },
                                  pendingLiveOpen: pendingLiveOpen,
                                  didDispatchLiveOpen: { pendingLiveOpen = nil },
                                  pendingMiniWindowRestore: pendingMiniWindowRestore,
                                  didDispatchMiniWindowRestore: { pendingMiniWindowRestore = nil },
                                  pendingWidgetOpen: pendingWidgetOpen,
                                  didDispatchWidgetOpen: { pendingWidgetOpen = nil },
                                  miniWindowRevision: miniWindowRevision,
                                  bootstrap: { preferredDesktop in try await bootstrapOwnerPage(policy, preferredDesktopId: preferredDesktop) },
                                  clientInfo: {
                                      var info: [String: Any] = [
                                          "protocolVersion": 1,
                                          "adapterMode": deviceSession.adapterMode.rawValue,
                                          "remindersAuthorized": eventStore?.hasReminderAccess ?? false,
                                          "calendarsAuthorized": eventStore?.hasCalendarAccess ?? false,
                                          "notificationsAuthorized": notifications.isAuthorized,
                                      ]
                                      info.merge(miniWindow.clientInfoFields()) { _, next in next }
                                      return info
                                  },
                                  openSettings: { draft = address; settings = true },
                                  presentConnection: { connection in
                                      if let connection { try? nativePairing.focusConnection(connection, clearApproval: true) }
                                      else if ownerDirectory.connectionKind != .cloud { nativePairing.beginNewConnection() }
                                      if connection?.cloudSource != nil || (connection == nil && ownerDirectory.connectionKind == .cloud) { cloudTarget = connection; cloudError = nil; cloudLogin = true }
                                      else { draft = address; connectionDetails = false; settings = true; startApprovalWait() }
                                  },
                                  openAccount: { account = true },
                                  setAppearance: {
                                      let resolved: ColorScheme? = $0 == .system ? nil : ($0 == .dark ? .dark : .light)
                                      nativeAppearance = resolved
                                      miniWindow.setAppearanceOverride(resolved)
                                  },
                                  toggleMiniWindow: { miniWindow.toggleMiniWindow() },
                                  setMiniWindowMode: { mode in miniWindow.mode = mode; return miniWindow.clientInfoFields() },
                                  syncMiniWindow: { snapshot, connectionId in
                                      let resolvedId = connectionId ?? currentConnection?.id
                                      miniWindow.updateSnapshot(snapshot, connectionId: resolvedId)
                                      if let resolvedId,
                                         let mascot = snapshot.mascot,
                                         let desktopId = snapshot.desktopId
                                            ?? (ownerDirectory.registry.selection?.connectionId == resolvedId
                                                ? ownerDirectory.registry.selection?.desktopId
                                                : nil) {
                                          let name = ownerDirectory.registry.connections.first(where: { $0.id == resolvedId })?.name ?? "Worka"
                                          NativeWidgetSyncManager.shared.updateHomeMessage(
                                              connectionId: resolvedId,
                                              connectionName: name,
                                              desktopId: desktopId,
                                              mascot: mascot
                                          )
                                      }
                                  },
                                  deliverNotification: { payload, connectionId in
                                      let resolvedId = connectionId ?? currentConnection?.id ?? "manual"
                                      let connection = ownerDirectory.registry.connections.first(where: { $0.id == resolvedId })
                                      let multiple = ownerDirectory.registry.connections.count > 1
                                      Task {
                                          await notifications.deliverWorkbenchNotification(
                                              payload,
                                              connectionId: resolvedId,
                                              instanceId: connection?.instanceId, connectionName: connection?.name,
                                              multipleConnections: multiple
                                          )
                                      }
                                  },
                                  seedNotifications: { items, connectionId in
                                      let resolvedId = connectionId ?? currentConnection?.id ?? "manual"
                                      Task { await notifications.seedSeen(connectionId: resolvedId, items: items) }
                                  },
                                  clearNotifications: { ids, connectionId in
                                      let resolvedId = connectionId ?? currentConnection?.id ?? "manual"
                                      Task { await notifications.clearDelivered(connectionId: resolvedId, notificationIds: ids) }
                                  },
                                  loadAction: { id, origin in try await deviceSession.fetchActionForDisplay(id, from: origin) },
                                  showTasks: { tasks = true },
                                  didCommitOwner: { next in
                                      address = next.baseURL.absoluteString; self.policy = next; draft = address
                                      // Device capabilities belong to the committed owner.
                                      // A cancelled provisional handoff never stops them.
                                      deviceSession.committedPageChange(next.baseURL)
                                      syncNotificationPresentation()
                                      Task {
                                          if let connection = ownerDirectory.registry.connections.first(where: { $0.origin == next.baseURL.absoluteString }) {
                                              try? nativePairing.focusConnection(connection)
                                          }
                                      }
                                  }).id(generation)
                        // Extend the canvas under system chrome and let the Web shell's
                        // visualViewport / keyboard-inset pipeline move floating composers
                        // smoothly without SwiftUI resizing the entire WKWebView mid-flight.
                        .ignoresSafeArea()
                } else if error != nil && !restoring {
                    ZStack {
                        WorkaNativePalette(colorScheme: colorScheme).surface.ignoresSafeArea()
                        VStack(spacing: 12) {
                            Image(systemName: "square.stack.3d.up.fill")
                                .font(.system(size: 36, weight: .semibold))
                                .foregroundStyle(.tint)
                            Text("Worka")
                                .font(.title2.weight(.semibold))
                                .foregroundStyle(.primary)
                        }
                        .opacity(0.85)
                    }
                } else {
                    ConnectionWelcomeView(onCloud: {
                        resumingPairing = false; stopApprovalWait(); error = nil
                        cloudTarget = nil; cloudError = nil; cloudLogin = true
                    }, onComputer: {
                        resumingPairing = false; stopApprovalWait(); error = nil
                        draft = address; connectionDetails = false; settings = true
                        ownerDirectory.connectionKind = .local
                    }, isRestoring: restoring || resumingPairing)
                }
                if loading && !pageReady && error == nil {
                    NativeConnectionProgress(title: "正在打开桌面")
                        .padding(.horizontal, 18)
                        .padding(.vertical, 11)
                        .background(.ultraThinMaterial, in: Capsule())
                        .shadow(color: .black.opacity(colorScheme == .dark ? 0.28 : 0.06), radius: 14, x: 0, y: 4)
                        .frame(maxWidth: 340)
                        .padding(24)
                        .allowsHitTesting(false)
                        .accessibilityIdentifier("desktopLoading")
                }
                MiniWindowSourceAnchor()
                    .frame(width: 240, height: 108)
                    .padding(.top, 60)
                    .padding(.trailing, 16)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topTrailing)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
            // The shared Web shell owns floating entries and safe-area spacing;
            // Swift supplies native sheets, without permanent header chrome.
            .sheet(isPresented: $account, onDismiss: {
                if accountConnection { accountConnection = false; presentCurrentConnection() }
            }) {
                accountSheet
            }
            .safeAreaInset(edge: .bottom) {
                if let error {
                    connectionRecovery(error)
                }
            }
            .sheet(isPresented: $cloudLogin, onDismiss: {
                ownerDirectory.cancelConnectionWait(); cloudError = nil
            }) {
                NavigationStack {
                    CloudLoginView(cloud: ownerDirectory.cloud, expected: cloudTarget,
                        desktopId: ownerDirectory.registry.selection?.connectionId == cloudTarget?.id ? ownerDirectory.registry.selection?.desktopId : nil,
                        onAdmission: { source, catalog, desktopId in
                            guard cloudLogin else { throw OwnerShellFailure.cancelled }
                            _ = try ownerDirectory.admitCloud(source: source, catalog: catalog, desktopId: desktopId)
                            cloudLogin = false
                            if policy == nil { draft = source.origin; await connect() }
                            else if !pageReady { error = nil; generation = UUID() }
                        }, onError: { cloudError = $0 })
                        .id(cloudGeneration)
                        .safeAreaInset(edge: .bottom) {
                            if let cloudError {
                                VStack(spacing: 12) {
                                    NativeStatusCard(title: "云桌面暂未打开", message: cloudError, systemImage: "wifi.exclamationmark")
                                    Button("重试连接") { self.cloudError = nil; cloudGeneration = UUID() }
                                        .buttonStyle(.borderedProminent).controlSize(.large)
                                        .frame(maxWidth: .infinity, minHeight: 44)
                                }
                                .padding(16)
                                .frame(maxWidth: 480)
                                .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                                .shadow(color: .black.opacity(colorScheme == .dark ? 0.3 : 0.08), radius: 16, x: 0, y: 6)
                                .padding(.horizontal, 16)
                                .padding(.bottom, 8)
                                .frame(maxWidth: .infinity)
                            }
                        }
                        .navigationTitle("使用云端")
                        .navigationBarTitleDisplayMode(.inline)
                        .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭") { cloudLogin = false }.frame(minWidth: 44, minHeight: 44) } }
                }
                .workaPageSheet()
            }
            .sheet(isPresented: $settings, onDismiss: {
                stopApprovalWait()
                nativePairing.cancelPendingClaim()
                ownerDirectory.cancelConnectionWait()
                connectionError = nil
            }) {
                NavigationStack {
                    ScrollViewReader { scroll in
                    Form {
                        Section {
                            VStack(alignment: .leading, spacing: 8) {
                                HStack(spacing: 8) {
                                    Image(systemName: "laptopcomputer.and.iphone")
                                        .foregroundStyle(.tint)
                                        .accessibilityHidden(true)
                                    Text("把电脑桌面带到手机").font(.headline)
                                }
                                Text("在电脑上的个人菜单中打开远程连接，扫描二维码或粘贴邀请链接。")
                                    .font(.subheadline).foregroundStyle(.secondary)
                            }.padding(.vertical, 4)
                            Button { Task {
                                guard DataScannerViewController.isSupported else { scannerMessage = "此设备无法使用相机扫描，请复制配对链接后粘贴到下方"; return }
                                guard await AVCaptureDevice.requestAccess(for: .video), DataScannerViewController.isAvailable else { scannerMessage = "相机不可用，请允许相机访问或粘贴配对链接"; return }
                                scannerMessage = nil; scanningPair = true
                            }} label: {
                                HStack(spacing: 8) {
                                    Image(systemName: "qrcode.viewfinder")
                                        .font(.headline)
                                        .accessibilityHidden(true)
                                    Text("扫描二维码").font(.headline)
                                }
                                .foregroundStyle(.white)
                                .frame(maxWidth: .infinity, minHeight: 44)
                            }
                            .buttonStyle(.borderedProminent).controlSize(.large)
                            .disabled(nativePairing.busy)
                            if let scannerMessage {
                                HStack(spacing: 8) {
                                    Image(systemName: "camera")
                                        .foregroundStyle(.secondary)
                                        .accessibilityHidden(true)
                                    Text(scannerMessage)
                                        .font(.footnote).foregroundStyle(.secondary)
                                }
                            }
                        }
                        .listRowSeparator(.hidden)
                        Section {
                            HStack(spacing: 8) {
                                TextField("配对邀请链接", text: $pairingLink)
                                    .keyboardType(.URL)
                                    .textContentType(.URL)
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                                    .accessibilityIdentifier("pairingLink")
                                    .focused($pairingFocused, equals: .invitation)
                                    .submitLabel(.done)
                                    .onSubmit { pairingFocused = nil }
                                if !pairingLink.isEmpty {
                                    Button {
                                        pairingLink = ""
                                    } label: {
                                        Image(systemName: "xmark.circle.fill")
                                            .foregroundStyle(.tertiary)
                                    }
                                    .buttonStyle(.borderless)
                                    .accessibilityLabel("清空配对链接")
                                } else {
                                    PasteButton(payloadType: String.self) { values in
                                        guard let pasted = values.first?.trimmingCharacters(in: .whitespacesAndNewlines), !pasted.isEmpty else { return }
                                        pairingLink = pasted
                                    }
                                    .labelStyle(.titleOnly)
                                    .font(.footnote.weight(.medium))
                                    .buttonStyle(.borderless)
                                    .accessibilityLabel("粘贴")
                                    .accessibilityIdentifier("pastePairingLink")
                                    .environment(\.locale, Locale(identifier: "zh_CN"))
                                }
                            }
                            DisclosureGroup("连接名称与设备名称") {
                                VStack(alignment: .leading, spacing: 4) {
                                    Text("连接名称").font(.caption).foregroundStyle(.secondary)
                                    TextField("连接名称", text: $ownerDirectory.connectionName)
                                        .accessibilityIdentifier("connectionName")
                                        .focused($pairingFocused, equals: .connectionName)
                                }
                                VStack(alignment: .leading, spacing: 4) {
                                    Text("这台设备").font(.caption).foregroundStyle(.secondary)
                                    TextField("设备名称", text: $deviceLabel)
                                        .focused($pairingFocused, equals: .deviceName)
                                }
                            }
                            Button("申请连接") {
                                pairingFocused = nil
                                let link = pairingLink
                                Task {
                                    let claimed = await nativePairing.begin(link: link, label: deviceLabel, devices: deviceSession,
                                                                            kind: .local, name: ownerDirectory.connectionName,
                                                                            expectedOrigin: ownerDirectory.expectedConnection.flatMap { URL(string: $0.origin) })
                                    if claimed {
                                        pairingLink = ""
                                        startApprovalWait()
                                    }
                                }
                            }
                            .frame(minHeight: 44)
                            .disabled(nativePairing.busy || pairingLink.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || deviceLabel.trimmingCharacters(in: .whitespaces).isEmpty)
                            if nativePairing.hasPairing {
                                Button("重新核对连接") { pairingFocused = nil; nativePairing.clearError(); Task { await checkOwnerApproval() } }.disabled(nativePairing.busy || checkingOwner)
                            }
                            if nativePairing.approved && connectionDetails {
                                Button("读取生活助理便笺") { Task { await nativePairing.refreshBindingTargets() } }.disabled(nativePairing.busy)
                                if let message = nativePairing.bindingMessage { Text(message).font(.footnote) }
                                if !nativePairing.targets.isEmpty {
                                Picker("生活助理便笺", selection: $bindingNoteId) {
                                    Text("请选择便笺").tag("")
                                    ForEach(nativePairing.targets) { Text($0.title).tag($0.noteId) }
                                }
                                #if DEBUG
                                Toggle("Fake 合成测试", isOn: $pairFake)
                                #endif
                                Button("申请关联便笺") { Task { await nativePairing.requestBinding(noteId: bindingNoteId, label: deviceLabel, mode: pairFake ? .fake : .eventkit) } }
                                    .disabled(nativePairing.busy || bindingNoteId.isEmpty)
                                if nativePairing.binding != nil {
                                    Button("检查关联批准并连接") { Task {
                                        if let eventStore { await nativePairing.checkBinding(store: eventStore, devices: deviceSession) }
                                    }}.disabled(nativePairing.busy || deviceSession.connecting)
                                }
                                }
                            }
                        } header: {
                            Text("或粘贴邀请链接")
                        } footer: {
                            Text("电脑批准后会自动打开桌面。通知、日历和提醒权限会在使用时另行请求。")
                        }
                        if connectionDetails {
                            Section("工作台地址") {
                                TextField("https://worka.example", text: $draft)
                                    .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                                    .accessibilityIdentifier("serverAddress")
                                    .focused($addressFocused)
                                    .id("serverAddress")
                                if let connectionError { Text(connectionError).font(.callout) }
                                Text("填写实例地址，不包含密码、令牌或查询参数。")
                                    .font(.footnote).foregroundStyle(.secondary)
                                Button("连接") { Task { await connect() } }.accessibilityIdentifier("connect")
                            }
                            Section("原生设备连接") {
                                Text(deviceSession.message)
                                if deviceSession.adapterMode == .fake {
                                    Text("Fake 合成测试：不会创建系统提醒，也不读取系统日历。")
                                    Button("使用合成提醒列表") { Task { await deviceSession.chooseList("fake-list") } }
                                        .disabled(deviceSession.connecting)
                                    #if DEBUG
                                    Picker("Fake 故障注入", selection: $deviceSession.fakeFailure) {
                                        Text("正常保存").tag("none")
                                        Text("保存前失败").tag("before")
                                        Text("保存后结果不明").tag("after")
                                    }
                                    Button("上传合成日历") { Task { await deviceSession.shareSyntheticCalendar() } }
                                        .disabled(deviceSession.connecting || deviceSession.calendarBusy)
                                    #endif
                                }
                                SecureField("专用设备凭据", text: $deviceToken)
                                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                                Button("保存设备连接") {
                                    guard let eventStore else { return }
                                    let token = deviceToken; deviceToken = ""
                                    Task { await deviceSession.connect(address: address, token: token, store: eventStore) }
                                }.disabled(deviceSession.connecting || deviceToken.isEmpty || policy == nil)
                            }
                            notificationSettingsSection
                            miniWindowSettingsSection
                            Section("设备权限") {
                                Text(permissionStatus)
                                Button("开启提醒权限 / 刷新列表") { Task { await requestReminders() } }.disabled(deviceSession.adapterMode == .fake)
                                if !reminderLists.isEmpty {
                                    Picker("提醒列表", selection: $selectedList) {
                                        Text("请选择").tag("")
                                        ForEach(reminderLists) { list in Text(list.title).tag(list.id) }
                                    }
                                }
                                Button("使用此提醒列表") { Task { await deviceSession.chooseList(selectedList) } }
                                    .disabled(selectedList.isEmpty || deviceSession.connecting)
                                Text("仅向选定列表创建提醒。")
                                    .font(.footnote).foregroundStyle(.secondary)
                                #if DEBUG
                                Button("创建验证提醒（10 分钟后）") { Task { await probeReminder() } }
                                    .disabled(selectedList.isEmpty || probeBusy || deviceSession.adapterMode == .fake)
                                Text("开发验证：会在所选列表创建一条“Worka 模拟器验证”提醒，用于核对系统保存和来源标记。")
                                    .font(.footnote).foregroundStyle(.secondary)
                                #endif
                            }
                            Section("日历共享") {
                                Text(calendarPermission)
                                Button("开启日历权限 / 刷新日历") { Task { await requestCalendars() } }.disabled(deviceSession.adapterMode == .fake)
                                ForEach(calendars) { calendar in
                                    Toggle(calendar.title, isOn: Binding(get: { selectedCalendars.contains(calendar.id) }, set: { enabled in
                                        if enabled { selectedCalendars.insert(calendar.id) } else { selectedCalendars.remove(calendar.id) }
                                    }))
                                }
                                Toggle("包含地点", isOn: $includeLocation)
                                Text("勾选后点击同步以应用范围。仅发送未来 7 天的标题、起止时间、时区、全天标记和日历名称，最多 200 项。不会发送备注、参与人或附件。")
                                    .font(.footnote).foregroundStyle(.secondary)
                                Button("同步所选日历") { Task { await deviceSession.shareCalendars(selectedCalendars, includeLocation: includeLocation) } }
                                    .disabled(selectedCalendars.isEmpty || deviceSession.calendarBusy || deviceSession.connecting)
                                Button("停止共享并清除服务器快照") { Task { await deviceSession.shareCalendars([], includeLocation: false) } }
                                    .disabled(deviceSession.calendarBusy || deviceSession.connecting)
                                if deviceSession.calendarBusy { ProgressView("正在同步…") }
                                Text(deviceSession.calendarMessage)
                                Text("快照在 24 小时后过期；日程变化后可手动重新同步。")
                                    .font(.footnote).foregroundStyle(.secondary)
                            }
                        } else {
                            Section {
                                Button { connectionDetails = true } label: {
                                    HStack(spacing: 10) {
                                        Image(systemName: "slider.horizontal.3")
                                            .accessibilityHidden(true)
                                        Text("高级设置与设备权限")
                                    }
                                    .frame(minHeight: 44)
                                }
                            } footer: {
                                Text("手动地址、设备凭据及日历和提醒设置。")
                            }
                        }
                    }
                    .scrollDismissesKeyboard(.interactively)
                    .onChange(of: connectionError) { _, value in
                        if value != nil { withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.2)) { scroll.scrollTo("serverAddress", anchor: .center) } }
                    }
                    .safeAreaInset(edge: .top, spacing: 0) {
                        if showPairingStatusBanner {
                            pairingStatus
                        }
                    }
                    }
                    .navigationTitle("连接与权限")
                    .navigationBarTitleDisplayMode(.inline)
                    .sheet(isPresented: $scanningPair) {
                        NavigationStack {
                            PairingScanner(onCode: { link in pairingLink = link; scanningPair = false }, onFailure: { scannerMessage = "扫描未完成，请粘贴配对链接"; scanningPair = false })
                                .ignoresSafeArea(edges: .bottom)
                                .safeAreaInset(edge: .bottom) {
                                    Label("对准电脑端“连接手机”中的配对二维码", systemImage: "qrcode.viewfinder")
                                        .font(.footnote.weight(.medium))
                                        .foregroundStyle(.primary)
                                        .padding(.horizontal, 16)
                                        .padding(.vertical, 10)
                                        .background(.ultraThinMaterial, in: Capsule())
                                        .padding(.horizontal, 16)
                                        .padding(.bottom, 12)
                                }
                                .navigationTitle("扫描配对二维码")
                                .navigationBarTitleDisplayMode(.inline)
                                .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭") { scanningPair = false }.frame(minWidth: 44, minHeight: 44) } }
                        }
                        .workaPageSheet()
                    }
                    .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭") { nativePairing.cancelPendingClaim(); ownerDirectory.cancelConnectionWait(); settings = false }.frame(minWidth: 44, minHeight: 44) } }
                }
                .workaPageSheet()
            }
            .sheet(isPresented: $tasks) {
                tasksSheet
            }
        }
        .preferredColorScheme(nativeAppearance)
        .onAppear {
            if eventStore == nil {
                do {
                    let directory = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
                    eventStore = try EventKitReminderStore(mappingURL: directory.appendingPathComponent("reminder-lists.json"))
                    eventStore?.setActive(scenePhase == .active)
                    deviceSession.setForeground(scenePhase == .active)

                } catch { permissionStatus = "无法打开本机列表映射" }
            }
            guard !restored else { return }
            restored = true
            let directoryRef = ownerDirectory
            notifications.backgroundPollHandler = { [weak directoryRef] in
                guard let directoryRef else { return true }
                let notified = await directoryRef.pollAllPendingNotifications()
                await NativeWidgetSyncManager.shared.pollHomeMessage(directory: directoryRef)
                return notified
            }
            miniWindow.onStateChange = {
                miniWindowRevision &+= 1
            }
            miniWindow.onRestoreTarget = { connectionId, snapshot in
                settings = false; account = false; tasks = false
                if let connectionId, let current = currentConnection, current.id != connectionId,
                   let notificationId = snapshot.notificationId {
                    pendingLiveOpen = .workbench(connectionId: connectionId, desktopId: snapshot.desktopId, notificationId: notificationId, href: snapshot.targetHref)
                    return
                }
                pendingMiniWindowRestore = snapshot
            }
            Task {
                defer { restoring = false; handlePendingNotificationOpen(); handleDeferredWidgetOpen() }
                await notifications.refreshAuthorizationStatus()
                ownerDirectory.restore()
                // Read local metadata first. A previously focused computer
                // must not hold up the last committed desktop's bootstrap.
                await nativePairing.restore(checkApproval: false)
                var notificationTargetConnection: OwnerConnection?
                if let widgetOpen = deferredWidgetOpen,
                   let matched = try? ownerDirectory.registry.connection(widgetOpen.connectionId) {
                    deferredWidgetOpen = nil
                    notificationTargetConnection = matched
                    initialOpen = OwnerOpenRequest(
                        connectionId: widgetOpen.connectionId,
                        desktopId: widgetOpen.desktopId,
                        launchHash: widgetOpen.workbenchHash
                    )
                } else if case let .workbench(connectionId, desktopId, notificationId, _) = notifications.pendingOpen,
                   let matched = try? ownerDirectory.registry.connection(connectionId) {
                    _ = notifications.consumePendingOpen()
                    notificationTargetConnection = matched
                    initialOpen = OwnerOpenRequest(connectionId: connectionId, desktopId: desktopId, notificationId: notificationId)
                }
                let selected = ownerDirectory.registry.selection.flatMap { try? ownerDirectory.registry.connection($0.connectionId) }
                let connection = notificationTargetConnection
                    ?? selected
                    ?? ownerDirectory.registry.connections.first(where: { $0.origin == address })
                    ?? ownerDirectory.registry.connections.first
                if let connection {
                    address = connection.origin
                    try? nativePairing.focusConnection(connection)
                } else if nativePairing.hasPairing && (address.isEmpty || address == nativePairing.origin) {
                    // An interrupted first pairing still needs live approval
                    // and directory admission, but does not open a sheet.
                    resumingPairing = true
                    startApprovalWait()
                }
                if !resumingPairing && policy == nil && !address.isEmpty {
                    draft = address; await connect()
                    if policy == nil { error = connectionError }
                }
                syncNotificationPresentation()
                ownerDirectory.setForeground(scenePhase == .active, activeOrigin: address)
                if let eventStore, let policy { await deviceSession.restore(store: eventStore, expectedOrigin: policy.baseURL) }
            }
        }
        .onChange(of: settings) { _, shown in
            if shown { startApprovalWait() } else { stopApprovalWait() }
        }
        .onChange(of: pageReady) { _, ready in
            syncNotificationPresentation()
            syncForegroundWidgetPoll()
            if ready {
                triggerActiveWidgetSync(forceCatalog: true)
                Task {
                    await notifications.requestAuthorizationAutomaticallyIfNeeded()
                    syncNotificationPresentation()
                }
            }
        }
        .onChange(of: error) { _, _ in
            syncNotificationPresentation()
        }
        .onChange(of: ownerDirectory.revision) { _, _ in
            syncNotificationPresentation()
            if pageReady { triggerActiveWidgetSync(forceCatalog: false) }
        }
        .onChange(of: miniWindow.isActive) { _, _ in
            syncMiniWindowBackgroundPoll()
        }
        .onChange(of: notifications.pendingOpen) { _, _ in
            handlePendingNotificationOpen()
        }
        .onOpenURL { url in
            handleOpenURL(url)
        }
        .onChange(of: scenePhase) { _, phase in
            eventStore?.setActive(phase == .active)
            deviceSession.setForeground(phase == .active)
            syncNotificationPresentation()
            syncMiniWindowBackgroundPoll()
            syncForegroundWidgetPoll()
            ownerDirectory.setForeground(phase == .active, activeOrigin: address)
            if phase == .active {
                backgroundGraceWidgetTask?.cancel()
                backgroundGraceWidgetTask = nil
                Task { await notifications.refreshAuthorizationStatus() }
                startApprovalWait()
                if pageReady { triggerActiveWidgetSync(forceCatalog: false) }
            } else {
                stopApprovalWait()
                if phase == .background, let connection = currentConnection {
                    let selectedDesktop = ownerDirectory.registry.selection?.connectionId == connection.id
                        ? ownerDirectory.registry.selection?.desktopId
                        : nil
                    backgroundGraceWidgetTask?.cancel()
                    backgroundGraceWidgetTask = Task { @MainActor in
                        await NativeWidgetSyncManager.shared.pollHomeMessage(
                            directory: ownerDirectory,
                            activeConnection: connection,
                            activeDesktopId: selectedDesktop
                        )
                        if !miniWindow.isActive {
                            await ownerDirectory.pollNotifications(for: connection)
                            _ = await ownerDirectory.pollAllPendingNotifications(excludingOrigin: connection.origin)
                        }
                        for _ in 0..<6 {
                            try? await Task.sleep(for: .seconds(4))
                            guard !Task.isCancelled, scenePhase != .active else { return }
                            if miniWindow.isActive { return }
                            await ownerDirectory.pollNotifications(for: connection)
                            guard !Task.isCancelled, scenePhase != .active else { return }
                            await NativeWidgetSyncManager.shared.pollHomeMessage(
                                directory: ownerDirectory,
                                activeConnection: connection,
                                activeDesktopId: selectedDesktop
                            )
                        }
                    }
                }
            }
        }
    }

    private var accountSheet: some View {
        NavigationStack {
            Form {
                Section {
                    HStack(spacing: 16) {
                        Image(systemName: currentConnection?.cloudSource != nil ? "cloud.fill" : "desktopcomputer")
                            .font(.title3.weight(.semibold)).foregroundStyle(.tint)
                            .frame(width: 52, height: 52)
                            .background(Color.accentColor.opacity(0.12), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                            .accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 5) {
                            Text(currentConnection?.name ?? "Worka").font(.headline)
                            Text(currentConnection?.cloudSource != nil ? "云桌面" : (currentConnection != nil ? "电脑桌面" : "工作台"))
                                .font(.subheadline).foregroundStyle(.secondary)
                        }
                    }.padding(.vertical, 6)
                }.listRowSeparator(.hidden)
                Section("当前访问") {
                    LabeledContent("这台设备", value: deviceLabel)
                    if let policy { LabeledContent("来源地址", value: policy.baseURL.host ?? "") }
                    if let currentConnection, let status = ownerDirectory.statuses[currentConnection.id], status != .online {
                        LabeledContent("连接状态", value: status == .connecting ? "连接中" : (status == .authRequired ? "待授权" : "离线"))
                    }
                }
                Section {
                    if currentConnection?.cloudSource != nil {
                        Label("通过云端账号管理访问权限。", systemImage: "person.crop.circle")
                            .font(.subheadline).foregroundStyle(.secondary)
                    } else {
                        Text(nativePairing.message).font(.subheadline).foregroundStyle(.secondary)
                    }
                    Button("管理连接与权限", systemImage: "slider.horizontal.3") {
                        accountConnection = true; account = false
                    }.frame(minHeight: 44)
                    Button(notifications.actionTitle, systemImage: notifications.isAuthorized ? "bell.badge.fill" : "bell") {
                        Task {
                            await notifications.requestOrManageAuthorization()
                            syncNotificationPresentation()
                        }
                    }
                    .frame(minHeight: 44)
                    .disabled(notifications.requesting)
                    Button(miniWindow.actionTitle, systemImage: miniWindow.isOpenOrActive ? "pip.exit" : "pip.enter") {
                        _ = miniWindow.toggleMiniWindow()
                        if miniWindow.isOpenOrActive { account = false }
                    }
                    .frame(minHeight: 44)
                    .disabled(policy == nil || !miniWindow.isSystemPiPSupported)
                    .accessibilityIdentifier("accountToggleMiniWindow")
                } footer: {
                    Text("访问权限由当前桌面的来源管理。")
                }
                .listRowSeparator(.hidden)
            }
            .navigationTitle("账户")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭") { account = false }.frame(minWidth: 44, minHeight: 44) } }
        }
        .workaCompactSheet(verticalSizeClass: verticalSizeClass)
    }

    private var pairingStatus: some View {
        VStack(alignment: .leading, spacing: 6) {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .center, spacing: 10) {
                    pairingStatusHeadline
                    Spacer(minLength: 8)
                    pairingVerificationBadge
                }
                VStack(alignment: .leading, spacing: 6) {
                    pairingStatusHeadline
                    pairingVerificationBadge
                        .padding(.leading, 30)
                }
            }
            if let feedback = ownerDirectory.feedback {
                Text(feedback).font(.footnote).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.leading, 30)
            }
        }
        .padding(.horizontal, 20).padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.bar)
        .overlay(alignment: .bottom) { Divider().opacity(0.6) }
    }

    private var showPairingStatusBanner: Bool {
        nativePairing.busy || checkingOwner || nativePairing.hasPairing || nativePairing.hasError
            || ownerDirectory.feedback != nil
            || !["尚未申请远程配对", "扫描电脑上的二维码，或粘贴配对邀请链接。"].contains(nativePairing.message)
    }

    private var pairingStatusHeadline: some View {
        HStack(alignment: .center, spacing: 10) {
            ZStack {
                if nativePairing.busy || checkingOwner { ProgressView().controlSize(.small) }
                else if nativePairing.needsNewInvitation || nativePairing.hasError {
                    Image(systemName: "exclamationmark.circle.fill")
                        .foregroundStyle(.orange)
                } else if nativePairing.approved {
                    Image(systemName: "checkmark.circle.fill")
                        .foregroundStyle(.green)
                } else {
                    Image(systemName: "link")
                        .foregroundStyle(.secondary)
                }
            }.frame(width: 20, height: 20).accessibilityHidden(true)
            Text(nativePairing.message).font(.callout).accessibilityIdentifier("pairingStatus")
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    @ViewBuilder
    private var pairingVerificationBadge: some View {
        if let code = nativePairing.verificationCode, !nativePairing.approved, !nativePairing.needsNewInvitation {
            HStack(spacing: 6) {
                Text("核对码").font(.caption).foregroundStyle(.secondary)
                Text(code).font(.subheadline.weight(.semibold).monospaced())
                    .accessibilityIdentifier("pairingVerificationCode")
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 4)
            .background(Color.accentColor.opacity(0.1), in: Capsule())
        }
    }

    private func connectionRecovery(_ message: String) -> some View {
        VStack(spacing: 10) {
            Text(message).font(.subheadline).foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 12) {
                Button("恢复连接") { presentCurrentConnection() }
                    .font(.subheadline.weight(.semibold))
                    .padding(.horizontal, 16)
                    .frame(minHeight: 44)
                    .background(Color.accentColor.opacity(0.12), in: Capsule())
                if policy != nil {
                    Button("重试连接") {
                        if let policy { ownerDirectory.resetConnection(for: policy) }
                        error = nil; pageReady = false; generation = UUID()
                    }
                        .font(.subheadline.weight(.semibold))
                        .padding(.horizontal, 16)
                        .frame(minHeight: 44)
                        .background(Color.secondary.opacity(0.12), in: Capsule())
                }
            }.buttonStyle(.plain).foregroundStyle(.tint)
        }
        .padding(.horizontal, 20).padding(.vertical, 14)
        .frame(maxWidth: 480)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        .shadow(color: .black.opacity(colorScheme == .dark ? 0.32 : 0.08), radius: 16, x: 0, y: 6)
        .padding(.horizontal, 16)
        .padding(.bottom, 8)
        .frame(maxWidth: .infinity)
    }

    private var tasksSheet: some View {
        NavigationStack {
            List {
                Section {
                    let statusMessage = currentConnection != nil && deviceSession.message == "设备尚未连接"
                        ? "尚未开启系统提醒同步，可在「连接与权限」中设置"
                        : deviceSession.message
                    NativeStatusCard(title: "这台设备的提醒", message: statusMessage, systemImage: "checklist", isBusy: deviceSession.connecting)
                        .listRowInsets(EdgeInsets(top: 8, leading: 0, bottom: 8, trailing: 0))
                        .listRowBackground(Color.clear)
                    if deviceSession.adapterMode == .fake {
                        Text("Fake 合成测试，结果不是系统提醒").font(.footnote).foregroundStyle(.secondary)
                    }
                    Button("立即刷新", systemImage: "arrow.clockwise") { deviceSession.refresh() }
                        .frame(minHeight: 44).disabled(deviceSession.connecting)
                }.listRowSeparator(.hidden)
                if let feedback = deviceSession.taskFeedback {
                    Text(feedback).font(.callout).listRowSeparator(.hidden)
                }
                if deviceSession.visibleActions.isEmpty {
                    NativeEmptyState(title: "还没有设备任务", message: "同步到这台设备的提醒任务会显示在这里。可以在连接与权限中查看设备设置。", systemImage: "checklist")
                        .listRowBackground(Color.clear).listRowSeparator(.hidden)
                }
                ForEach(deviceSession.visibleActions, id: \.envelope.requestId) { action in
                    VStack(alignment: .leading, spacing: 10) {
                        if deviceSession.focusedRequestId == action.envelope.requestId {
                            Label("当前查看", systemImage: "arrow.turn.down.right").font(.caption.weight(.medium)).foregroundStyle(.tint)
                        }
                        Text(action.envelope.payload.params.title).font(.headline)
                        Label(Self.taskDate(action.envelope.payload.params.dueAt, timeZone: action.envelope.payload.params.timeZone), systemImage: "calendar")
                            .font(.subheadline).foregroundStyle(.secondary)
                        // Local execution and acknowledgement retain the same
                        // authority as the original task list, including Fake.
                        let effectiveStatus = deviceSession.local[action.envelope.requestId]?.state ?? action.status
                        Text(deviceSession.status(action))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Self.taskStatusTint(effectiveStatus))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 4)
                            .background(Self.taskStatusTint(effectiveStatus).opacity(0.12), in: Capsule())
                        if action.status == .pending && deviceSession.local[action.envelope.requestId] == nil {
                            Button("取消待执行任务") { Task { await deviceSession.cancel(action) } }
                                .frame(minHeight: 44)
                                .disabled(deviceSession.connecting || deviceSession.cancelling.contains(action.envelope.requestId))
                        }
                        if action.status == .unknown {
                            Text("先到系统提醒中核对；结果未明时不会自动重建。")
                                .font(.footnote).foregroundStyle(.secondary)
                        }
                        DisclosureGroup("任务详情") {
                            VStack(alignment: .leading, spacing: 8) {
                                Text("任务 ID：" + action.envelope.requestId).textSelection(.enabled)
                                Text("时区：" + action.envelope.payload.params.timeZone)
                                Text("有效期至：" + action.envelope.expiresAt)
                            }.font(.caption).foregroundStyle(.secondary).padding(.vertical, 4)
                        }.font(.subheadline)
                    }.padding(.vertical, 8)
                }
                if deviceSession.hasMoreHistory {
                    Button(deviceSession.loadingHistory ? "正在加载…" : "加载更早任务") { Task { await deviceSession.loadHistory() } }
                        .frame(minHeight: 44).disabled(deviceSession.loadingHistory || deviceSession.connecting)
                }
            }
            .navigationTitle("任务")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭") { tasks = false }.frame(minWidth: 44, minHeight: 44) } }
        }
        .workaPageSheet()
    }

    private static func taskStatusTint(_ status: ActionStatus) -> Color {
        switch status {
        case .succeeded: return .green
        case .executing, .pending: return .accentColor
        case .unknown, .draft: return .orange
        case .failed, .rejected: return .red
        case .cancelled, .expired: return .secondary
        }
    }

    private static func taskDate(_ value: String, timeZone: String) -> String {
        let parser = ISO8601DateFormatter()
        parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let fractional = parser.date(from: value)
        parser.formatOptions = [.withInternetDateTime]
        guard let date = fractional ?? parser.date(from: value), let zone = TimeZone(identifier: timeZone) else { return value }
        let formatter = DateFormatter()
        formatter.dateStyle = .medium; formatter.timeStyle = .short; formatter.timeZone = zone
        let localTime = formatter.string(from: date)
        guard zone != TimeZone.current else { return localTime }
        return localTime + " · " + (zone.abbreviation(for: date) ?? zone.identifier)
    }

    private var notificationSettingsSection: some View {
        Section {
            HStack(spacing: 10) {
                Image(systemName: notifications.isAuthorized ? "bell.badge.fill" : "bell.slash")
                    .foregroundStyle(notifications.isAuthorized ? AnyShapeStyle(.tint) : AnyShapeStyle(.secondary))
                    .accessibilityHidden(true)
                Text(notifications.statusMessage)
                    .accessibilityIdentifier("notificationPermissionStatus")
            }
            Button(notifications.actionTitle) {
                Task {
                    await notifications.requestOrManageAuthorization()
                    syncNotificationPresentation()
                }
            }
            .frame(minHeight: 44)
            .disabled(notifications.requesting)
            .accessibilityIdentifier("requestNotifications")
        } header: {
            Text("消息通知")
        } footer: {
            Text("展开首页对话的消息通知即可回复。提问与审批可点按通知，到原页面处理。")
        }
    }

    private var miniWindowSettingsSection: some View {
        Section {
            HStack(spacing: 10) {
                Image(systemName: miniWindow.isOpenOrActive || miniWindow.isArmed ? "pip.fill" : "pip")
                    .foregroundStyle(miniWindow.isOpenOrActive || miniWindow.isArmed ? AnyShapeStyle(.tint) : AnyShapeStyle(.secondary))
                    .accessibilityHidden(true)
                Text(miniWindow.statusMessage)
                    .accessibilityIdentifier("miniWindowStatus")
            }
            Picker("退后台自动小窗", selection: $miniWindow.mode) {
                ForEach(MiniWindowMode.allCases, id: \.self) { option in
                    Text(option.title).tag(option)
                }
            }
            .disabled(!miniWindow.isSystemPiPSupported)
            .accessibilityIdentifier("miniWindowModePicker")
            Button(miniWindow.actionTitle) {
                _ = miniWindow.toggleMiniWindow()
                if miniWindow.isOpenOrActive { settings = false }
            }
            .frame(minHeight: 44)
            .disabled(policy == nil || !miniWindow.isSystemPiPSupported)
            .accessibilityIdentifier("toggleMiniWindow")
            if let lastError = miniWindow.lastError {
                Text(lastError)
                    .font(.footnote)
                    .foregroundStyle(.orange)
            }
        } header: {
            Text("悬浮小窗与画中画")
        } footer: {
            Text(miniWindow.mode.summary)
        }
    }

    @MainActor
    private func syncMiniWindowBackgroundPoll() {
        miniWindowPollTask?.cancel()
        miniWindowPollTask = nil
        guard miniWindow.isActive, scenePhase != .active else { return }
        miniWindowPollTask = Task { @MainActor in
            while !Task.isCancelled && miniWindow.isActive && scenePhase != .active {
                if let current = currentConnection {
                    await miniWindow.pollMascot(connectionId: current.id) { desktop in
                        try await ownerDirectory.mascot(for: current, desktop: desktop)
                    }
                    guard !Task.isCancelled else { return }
                    await ownerDirectory.pollNotifications(for: current)
                }
                guard !Task.isCancelled else { return }
                let selectedDesktop = ownerDirectory.registry.selection?.connectionId == currentConnection?.id
                    ? ownerDirectory.registry.selection?.desktopId
                    : nil
                await NativeWidgetSyncManager.shared.pollHomeMessage(
                    directory: ownerDirectory,
                    activeConnection: currentConnection,
                    activeDesktopId: selectedDesktop
                )
                do { try await Task.sleep(for: .seconds(8)) } catch { return }
            }
        }
    }

    @MainActor
    private func syncForegroundWidgetPoll() {
        foregroundWidgetPollTask?.cancel()
        foregroundWidgetPollTask = nil
        guard scenePhase == .active, pageReady else { return }
        foregroundWidgetPollTask = Task { @MainActor in
            while !Task.isCancelled && scenePhase == .active && pageReady {
                do { try await Task.sleep(for: .seconds(12)) } catch { return }
                guard !Task.isCancelled, scenePhase == .active, pageReady else { return }
                let selectedDesktop = ownerDirectory.registry.selection?.connectionId == currentConnection?.id
                    ? ownerDirectory.registry.selection?.desktopId
                    : nil
                await NativeWidgetSyncManager.shared.pollHomeMessage(
                    directory: ownerDirectory,
                    activeConnection: currentConnection,
                    activeDesktopId: selectedDesktop
                )
            }
        }
    }

    @MainActor
    private func triggerActiveWidgetSync(forceCatalog: Bool) {
        guard let connection = currentConnection else { return }
        let selectedDesktop = ownerDirectory.registry.selection?.connectionId == connection.id
            ? ownerDirectory.registry.selection?.desktopId
            : nil
        Task { @MainActor in
            await NativeWidgetSyncManager.shared.pollHomeMessage(
                directory: ownerDirectory,
                activeConnection: connection,
                activeDesktopId: selectedDesktop
            )
        }
    }

    @MainActor
    private func handleOpenURL(_ url: URL) {
        if let home = HomeWidgetDeepLink(url: url) {
            dispatchHomeDeepLink(home)
            return
        }
        guard let link = WidgetDeepLink(url: url) else { return }
        if restoring {
            deferredWidgetOpen = link
            return
        }
        dispatchWidgetDeepLink(link)
    }

    @MainActor
    private func dispatchHomeDeepLink(_ link: HomeWidgetDeepLink) {
        settings = false; account = false; tasks = false; cloudLogin = false
        guard let targetConnection = try? ownerDirectory.registry.connection(link.connectionId) else {
            return
        }
        if policy?.baseURL.absoluteString == targetConnection.origin {
            if pageReady {
                pendingMiniWindowRestore = NativeMiniWindowSnapshot(
                    desktopId: link.desktopId,
                    state: .idle,
                    headline: "Super Agent",
                    detail: "Super Agent",
                    targetHref: "/"
                )
            } else {
                initialOpen = OwnerOpenRequest(connectionId: link.connectionId, desktopId: link.desktopId)
                error = nil
                generation = UUID()
            }
            return
        }
        initialOpen = OwnerOpenRequest(connectionId: link.connectionId, desktopId: link.desktopId)
        draft = targetConnection.origin
        Task { await connect() }
    }

    @MainActor
    private func handleDeferredWidgetOpen() {
        guard !restoring, let link = deferredWidgetOpen else { return }
        deferredWidgetOpen = nil
        dispatchWidgetDeepLink(link)
    }

    @MainActor
    private func dispatchWidgetDeepLink(_ link: WidgetDeepLink) {
        settings = false; account = false; tasks = false; cloudLogin = false
        if link.connectionId == "manual", currentConnection == nil, policy != nil {
            if pageReady {
                pendingWidgetOpen = link
            } else {
                initialOpen = OwnerOpenRequest(connectionId: "manual", desktopId: link.desktopId, launchHash: link.workbenchHash)
                generation = UUID()
            }
            return
        }
        guard let targetConnection = try? ownerDirectory.registry.connection(link.connectionId) else {
            error = "小组件关联的桌面连接已移除，请在桌面长按小组件重新选择便笺。"
            return
        }
        NativeWidgetSyncManager.shared.store.recordPinnedTarget(
            PinnedWidgetNoteTarget(connectionId: link.connectionId, desktopId: link.desktopId, noteId: link.noteId)
        )
        if policy != nil, pageReady {
            pendingWidgetOpen = link
        } else {
            initialOpen = OwnerOpenRequest(
                connectionId: link.connectionId,
                desktopId: link.desktopId,
                launchHash: link.workbenchHash
            )
            draft = targetConnection.origin
            if policy?.baseURL.absoluteString == targetConnection.origin {
                error = nil
                generation = UUID()
            } else {
                Task { await connect() }
            }
        }
    }

    @MainActor
    private func syncNotificationPresentation() {
        let selectedDesktop = ownerDirectory.registry.selection?.connectionId == currentConnection?.id
            ? ownerDirectory.registry.selection?.desktopId
            : nil
        notifications.updatePresentationState(
            connectionId: currentConnection?.id,
            desktopId: selectedDesktop,
            foreground: scenePhase == .active,
            pageReady: pageReady,
            hasConnections: !ownerDirectory.registry.connections.isEmpty
        )
        let currentStatus = currentConnection.flatMap { ownerDirectory.statuses[$0.id] }
        miniWindow.updateWorkbenchContext(
            hasConnectedWorkbench: policy != nil,
            connectionId: currentConnection?.id,
            desktopId: selectedDesktop,
            connectionStatus: currentStatus,
            foreground: scenePhase == .active,
            pageError: error
        )
    }

    @MainActor
    private func handlePendingNotificationOpen() {
        guard !restoring, let target = notifications.pendingOpen else { return }
        switch target {
        case .deviceSettings:
            _ = notifications.consumePendingOpen()
            account = false; tasks = false
            presentCurrentConnection()
        case let .deviceTasks(_, requestId):
            _ = notifications.consumePendingOpen()
            if let requestId { deviceSession.focusedRequestId = requestId }
            settings = false; account = false; tasks = true
        case let .workbench(connectionId, desktopId, notificationId, _):
            guard let targetConnection = try? ownerDirectory.registry.connection(connectionId) else {
                _ = notifications.consumePendingOpen()
                return
            }
            let consumed = notifications.consumePendingOpen()
            settings = false; account = false; tasks = false
            if policy != nil, pageReady {
                pendingLiveOpen = consumed
            } else {
                initialOpen = OwnerOpenRequest(connectionId: connectionId, desktopId: desktopId, notificationId: notificationId)
                draft = targetConnection.origin
                Task { await connect() }
            }
        }
    }

    @MainActor
    private func presentCurrentConnection() {
        if resumingPairing {
            resumingPairing = false; stopApprovalWait(); error = nil
            ownerDirectory.connectionKind = nativePairing.connectionKind
            ownerDirectory.connectionName = nativePairing.connectionName
            draft = address; connectionDetails = false; settings = true
            return
        }
        if let current = currentConnection, current.cloudSource != nil {
            cloudTarget = current; cloudError = nil; cloudLogin = true
        } else {
            // A cancelled attempt to add another computer may leave its
            // pairing focused. Settings must follow the visible desktop.
            guard !nativePairing.busy else {
                error = "正在核对连接，请稍后再打开当前桌面的连接设置。"
                return
            }
            do {
                if let current = currentConnection { try nativePairing.focusConnection(current) }
                else if nativePairing.origin != policy?.baseURL.absoluteString { nativePairing.beginNewConnection() }
            } catch {
                self.error = "当前桌面的连接设置尚未恢复，请稍后重试。"
                return
            }
            draft = address; connectionDetails = false; settings = true
        }
    }

    @MainActor
    private func requestReminders() async {
        guard let eventStore else { permissionStatus = "系统提醒服务未就绪"; return }
        do {
            guard try await eventStore.requestReminderAccess() else { permissionStatus = "提醒权限未开启，请在系统设置中允许访问"; return }
            reminderLists = try eventStore.writableLists()
            permissionStatus = reminderLists.isEmpty ? "权限已开启，但没有可写提醒列表" : "提醒权限已开启"
            if !reminderLists.contains(where: { $0.id == selectedList }) { selectedList = "" }
        } catch { permissionStatus = "无法读取提醒列表，请检查系统权限" }
    }
    @MainActor
    private func requestCalendars() async {
        guard let eventStore else { calendarPermission = "系统日历服务未就绪"; return }
        do {
            guard try await eventStore.requestCalendarAccess() else { calendarPermission = "日历权限未开启，请在系统设置中允许访问"; return }
            calendars = try eventStore.readableCalendars()
            selectedCalendars.formIntersection(Set(calendars.map(\.id)))
            calendarPermission = calendars.isEmpty ? "权限已开启，但没有可读日历" : "日历权限已开启，请选择共享范围"
        } catch { calendarPermission = "无法读取日历，请检查系统权限" }
    }
    #if DEBUG
    @MainActor
    private func probeReminder() async {
        guard !probeBusy, let eventStore else { return }
        probeBusy = true; defer { probeBusy = false }
        do {
            let formatter = ISO8601DateFormatter()
            let now = Date()
            let params = ["title": "Worka 模拟器验证", "dueAt": formatter.string(from: now.addingTimeInterval(600)), "timeZone": TimeZone.current.identifier, "listRef": selectedList]
            let payloadData = try JSONSerialization.data(withJSONObject: ["instanceId": UUID().uuidString.lowercased(), "deviceId": UUID().uuidString.lowercased(), "noteId": "debug-eventkit-probe", "capability": "reminder.create.v1", "scopeRevision": 1, "params": params])
            let payload = try JSONDecoder().decode(ReminderPayload.self, from: payloadData)
            var object = try JSONSerialization.jsonObject(with: payloadData) as! [String: Any]
            object.merge(["protocolVersion": 1, "requestId": UUID().uuidString.lowercased(), "createdAt": formatter.string(from: now), "expiresAt": formatter.string(from: now.addingTimeInterval(300)), "authorizationRef": "debug-local-user-probe", "payloadHash": payload.payloadHash]) { _, new in new }
            let scope = DeviceScope(instanceId: payload.instanceId, deviceId: payload.deviceId, noteId: payload.noteId, revision: 1, listRef: selectedList)
            let envelope = try ReminderEnvelope.parse(JSONSerialization.data(withJSONObject: object), scope: scope, now: Date())
            eventStore.setActive(scenePhase == .active)
            switch try await eventStore.save(envelope) {
            case .saved: permissionStatus = "验证提醒已保存，标题、时间、闹钟和来源标记读回一致"
            case .definitelyNotSaved: permissionStatus = "验证提醒未创建，请检查前台状态、权限和列表"
            case .uncertain: permissionStatus = "验证结果不明，请到系统提醒中核对；不要重复创建"
            }
        } catch { permissionStatus = "验证失败：请检查权限和列表" }
    }
    #endif
    @MainActor
    private func bootstrapOwnerPage(_ policy: ConnectionPolicy, preferredDesktopId: String? = nil) async throws -> URLRequest? {
        if let request = try await ownerDirectory.bootstrap(for: policy, preferredDesktopId: preferredDesktopId) { return request }
        if nativePairing.origin == policy.baseURL.absoluteString { throw OwnerShellFailure.authRequired }
        return nil
    }
    @MainActor
    private func startApprovalWait() {
        guard settings || resumingPairing, scenePhase == .active, nativePairing.hasPairing else { return }
        stopApprovalWait()
        approvalTask = Task { @MainActor in
            while !Task.isCancelled && (settings || resumingPairing) && scenePhase == .active {
                await checkOwnerApproval()
                guard !Task.isCancelled else { return }
                if nativePairing.needsNewInvitation { resumingPairing = false; return }
                if !resumingPairing, nativePairing.approved, ownerDirectory.registry.connections.contains(where: { $0.origin == nativePairing.origin }) { return }
                do { try await Task.sleep(for: .seconds(2)) } catch { return }
            }
        }
    }
    @MainActor
    private func stopApprovalWait() { approvalTask?.cancel(); approvalTask = nil }
    @MainActor
    private func checkOwnerApproval() async {
        guard !checkingOwner else { return }
        checkingOwner = true; defer { checkingOwner = false }
        await nativePairing.checkApproval()
        guard !Task.isCancelled else { return }
        guard nativePairing.approved else {
            if resumingPairing { error = nativePairing.message }
            return
        }
        await admitApprovedOwner()
    }
    /// Initial, manual and restored approval all pass the same live directory
    /// admission before a WebView can receive owner authority.
    @MainActor
    private func admitApprovedOwner() async {
        let pairingWait = ownerDirectory.hasPendingConnection
        let restoringPairing = resumingPairing
        do {
            let (policy, approval) = try nativePairing.ownerAdmission()
            _ = try await ownerDirectory.admit(policy: policy, approval: approval,
                                               name: nativePairing.connectionName, kind: nativePairing.connectionKind, desktopId: nativePairing.desktopId)
            if pairingWait && !ownerDirectory.hasPendingConnection { settings = false; return }
            guard !Task.isCancelled, settings || resumingPairing else { return }
            if pairingWait { settings = false }
            else if self.policy == nil || self.error != nil {
                draft = policy.baseURL.absoluteString; await connect()
                if restoringPairing, let currentPolicy = self.policy {
                    ownerDirectory.setForeground(scenePhase == .active, activeOrigin: currentPolicy.baseURL.absoluteString)
                    if let eventStore { await deviceSession.restore(store: eventStore, expectedOrigin: currentPolicy.baseURL) }
                }
            }
            else { ownerDirectory.feedback = "连接已批准，可从桌面菜单打开。" }
        } catch {
            guard !Task.isCancelled else { return }
            ownerDirectory.feedback = NativeOwnerDirectory.failure(error).message
            if resumingPairing { self.error = ownerDirectory.feedback }
        }
    }
    @MainActor
    private func connect() async {
        addressFocused = false
        let next: ConnectionPolicy
        do {
            #if DEBUG
            let local = true
            #else
            let local = false
            #endif
            next = try ConnectionPolicy(address: draft.trimmingCharacters(in: .whitespacesAndNewlines), allowsLoopbackHTTP: local)
        } catch {
            connectionError = "地址无效：请使用 HTTPS 实例地址。调试版也支持本机 127.0.0.1 的 HTTP 地址。"
            return
        }
        do {
            try await deviceSession.preparePageChange(next.baseURL)
            guard !Task.isCancelled else { return }
            ownerDirectory.cancelConnectionWait()
            address = next.baseURL.absoluteString; policy = next; pageReady = false; error = nil; connectionError = nil
            resumingPairing = false; generation = UUID(); settings = false
        } catch {
            connectionError = "连接尚未切换，请等当前设备操作结束后重试。"
            if resumingPairing { self.error = connectionError }
        }
    }
}

struct PairingScanner: UIViewControllerRepresentable {
    let onCode: @MainActor (String) -> Void
    let onFailure: @MainActor () -> Void
    func makeCoordinator() -> Coordinator { Coordinator(onCode: onCode, onFailure: onFailure) }
    func makeUIViewController(context: Context) -> DataScannerViewController {
        let scanner = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])], qualityLevel: .balanced, recognizesMultipleItems: false, isGuidanceEnabled: true, isHighlightingEnabled: true)
        scanner.delegate = context.coordinator
        do { try scanner.startScanning() } catch { Task { @MainActor in onFailure() } }
        return scanner
    }
    func updateUIViewController(_ controller: DataScannerViewController, context: Context) {
        if !context.coordinator.isConsumed, !controller.isScanning, DataScannerViewController.isAvailable {
            try? controller.startScanning()
        }
    }
    static func dismantleUIViewController(_ controller: DataScannerViewController, coordinator: Coordinator) { controller.stopScanning(); controller.delegate = nil }
    @MainActor final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        let onCode: @MainActor (String) -> Void
        let onFailure: @MainActor () -> Void
        private var consumed = false
        var isConsumed: Bool { consumed }
        init(onCode: @escaping @MainActor (String) -> Void, onFailure: @escaping @MainActor () -> Void) { self.onCode = onCode; self.onFailure = onFailure }
        func dataScanner(_ scanner: DataScannerViewController, didAdd addedItems: [RecognizedItem], allItems: [RecognizedItem]) {
            guard !consumed else { return }
            for item in addedItems {
                guard case .barcode(let barcode) = item, let value = barcode.payloadStringValue else { continue }
                // Recognition only fills native secure input. Claiming the
                // invitation still requires the explicit native pairing action.
                consumed = true; scanner.stopScanning(); onCode(value); return
            }
        }
        func dataScanner(_ scanner: DataScannerViewController, becameUnavailableWithError error: DataScannerViewController.ScanningUnavailable) { scanner.stopScanning(); onFailure() }
    }
}
