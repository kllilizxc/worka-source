import SwiftUI
@preconcurrency import EventKit
import WorkaMobileCore

// A separate, opt-in simulator app. It uses the production adapter and owns only
// explicitly named synthetic calendars. Never install/run this probe on a phone.
@main
struct EventKitProbeApp: App {
    @StateObject private var probe = EventKitProbe()
    var body: some Scene { WindowGroup { Text(probe.message).padding().task { await probe.run() } } }
}
@MainActor
final class EventKitProbe: ObservableObject {
    @Published var message = "正在验证专用模拟器的 EventKit…"
    private var started = false
    func run() async {
        guard !started else { return }; started = true
        #if !targetEnvironment(simulator)
        message = "此探针只允许专用模拟器"; return
        #else
        var result: [String: Any] = ["adapter":"eventkit","simulatorOnly":true,"passed":false]
        let ownedStore = EKEventStore()
        var ownedCalendars: [EKCalendar] = []
        do {
            let directory = try FileManager.default.url(for: .documentDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            let adapter = try EventKitReminderStore(mappingURL: directory.appendingPathComponent("probe-list-mapping.json"))
            adapter.setActive(true)
            let placeholder = try envelope(list: "unavailable-list")
            if case .definitelyNotSaved = try await adapter.save(placeholder) { result["unavailableListRejected"] = true }
            guard try await adapter.requestReminderAccess() else { result["limitation"] = "Reminders permission denied"; throw ProbeError.permission }
            guard try await adapter.requestCalendarAccess() else { result["limitation"] = "Calendar permission denied"; throw ProbeError.permission }
            result["reminderPermission"] = adapter.hasReminderAccess; result["calendarPermission"] = adapter.hasCalendarAccess
            let prior = (ownedStore.calendars(for: .event) + ownedStore.calendars(for: .reminder)).filter {
                $0.title.range(of: "^Worka Synthetic (Calendar|Reminders) [A-F0-9]{8}$", options: .regularExpression) != nil
            }
            for calendar in prior { try ownedStore.removeCalendar(calendar, commit: true) }
            result["priorSyntheticCalendarsRemoved"] = prior.count
            guard let source = ownedStore.sources.first(where: { $0.sourceType == .local }) else {
                result["limitation"] = "Simulator has no local EventKit source without a personal account"; throw ProbeError.unavailable
            }
            let suffix = String(UUID().uuidString.prefix(8))
            let reminders = EKCalendar(for: .reminder, eventStore: ownedStore)
            reminders.title = "Worka Synthetic Reminders " + suffix; reminders.source = source
            try ownedStore.saveCalendar(reminders, commit: true); ownedCalendars.append(reminders)
            let events = EKCalendar(for: .event, eventStore: ownedStore)
            events.title = "Worka Synthetic Calendar " + suffix; events.source = source
            try ownedStore.saveCalendar(events, commit: true); ownedCalendars.append(events)
            let lists = try adapter.writableLists(), calendars = try adapter.readableCalendars()
            guard let list = lists.first(where: { $0.title == reminders.title }), let calendar = calendars.first(where: { $0.title == events.title }) else { throw ProbeError.mismatch }
            let request = try envelope(list: list.id)
            guard case .saved(let objectId) = try await adapter.save(request) else { throw ProbeError.mismatch }
            result["reminderSavedAndReadBack"] = true
            let record = ExecutionRecord(requestId: request.requestId, payloadHash: request.payloadHash, attemptId: UUID().uuidString.lowercased(), adapterMode: .eventkit, state: .unknown, objectId: objectId, receiptId: nil, acknowledged: false)
            guard case .saved(let reconciled) = try await adapter.reconcile(request, record: record), reconciled == objectId else { throw ProbeError.mismatch }
            result["reconciledOriginalObject"] = true
            guard let reminder = ownedStore.calendarItem(withIdentifier: objectId) as? EKReminder else { throw ProbeError.mismatch }
            result["sourceMarker"] = reminder.url?.absoluteString == "worka://action/" + request.requestId
            result["alarmReadBack"] = reminder.alarms?.first?.absoluteDate != nil
            reminder.title = "Worka Synthetic Edited " + suffix; try ownedStore.save(reminder, commit: true)
            guard case .uncertain = try await adapter.reconcile(request, record: record) else { throw ProbeError.mismatch }
            result["editedObjectRemainsUnknown"] = true
            let event = EKEvent(eventStore: ownedStore)
            event.calendar = events; event.title = "Worka Synthetic Meeting " + suffix
            let now = Date(); event.startDate = now.addingTimeInterval(3600); event.endDate = now.addingTimeInterval(7200)
            event.timeZone = TimeZone(identifier: "UTC"); event.notes = "Synthetic private notes excluded from snapshot"
            event.location = "Synthetic location excluded by default"; try ownedStore.save(event, span: .thisEvent, commit: true)
            let snapshot = try adapter.captureCalendars(references: [calendar.id], rangeStart: now, rangeEnd: now.addingTimeInterval(7 * 86400), timeZone: "UTC", scopeRevision: 1)
            let encoded = String(decoding: try snapshot.encoded(), as: UTF8.self)
            guard snapshot.events.count == 1, snapshot.events[0].title == event.title,
                  !encoded.contains("Synthetic private notes"), !encoded.contains("Synthetic location") else { throw ProbeError.mismatch }
            result["selectedCalendarSnapshot"] = true; result["snapshotMinimizesFields"] = true
            adapter.setActive(false)
            guard case .definitelyNotSaved = try await adapter.save(try envelope(list: list.id)) else { throw ProbeError.mismatch }
            result["backgroundSaveRejected"] = true; result["passed"] = true
            let configFile = directory.appendingPathComponent("http-fixture.json")
            if FileManager.default.fileExists(atPath: configFile.path) {
                struct Config: Decodable { let url: String; let token: String }
                let config = try JSONDecoder().decode(Config.self, from: Data(contentsOf: configFile))
                let policy = try ConnectionPolicy(address: config.url, allowsLoopbackHTTP: true)
                guard policy.baseURL.host == "127.0.0.1" else { throw ProbeError.mismatch }
                let handshake = MobileClient(policy: policy, credential: { config.token })
                let info = try await handshake.info()
                guard info.adapterMode == .eventkit else { throw ProbeError.mismatch }
                let credential = DeviceCredential(origin: policy.baseURL, instanceId: info.instanceId)
                try credential.save(config.token); defer { try? credential.remove() }
                let client = MobileClient(policy: policy, credential: { try credential.load() })
                try await client.setList(list.id)
                let current = try await client.info()
                try JSONSerialization.data(withJSONObject: ["deviceId":current.deviceId,"listRef":list.id]).write(to: directory.appendingPathComponent("http-ready.json"), options: [.atomic,.completeFileProtection])
                let ledger = try ExecutionLedger(path: directory.appendingPathComponent("http-execution.sqlite").path)
                let executor = ReminderExecutor(ledger: ledger, transport: client, store: adapter, scope: current.scope)
                adapter.setActive(true); await executor.setActive(true)
                let deadline = Date().addingTimeInterval(120)
                var action: RemoteAction?
                while Date() < deadline, action == nil {
                    action = try await client.actions().first(where: { $0.status == .pending })
                    if action == nil { try await Task.sleep(for: .milliseconds(200)) }
                }
                guard let action else { throw ProbeError.unavailable }
                let saved = try await executor.execute(JSONEncoder().encode(action.envelope))
                guard saved.state == .succeeded, saved.adapterMode == .eventkit else { throw ProbeError.mismatch }
                try await executor.flushReceipts()
                let remote = try await client.action(requestId: saved.requestId)
                guard remote.status == .succeeded, remote.adapterMode == .eventkit else { throw ProbeError.mismatch }
                result["eventkitHTTPReceipt"] = true
                result["eventkitHTTPAttemptPreserved"] = saved.attemptId == remote.attemptId
                try FileManager.default.removeItem(at: configFile)
            }
        } catch { result["passed"] = false; if result["limitation"] == nil { result["limitation"] = "EventKit probe failed: " + String(describing: error) } }
        var cleanup = true
        for calendar in ownedCalendars.reversed() {
            // IDs are retained only from calendars this invocation created.
            do { try ownedStore.removeCalendar(calendar, commit: true) } catch { cleanup = false }
        }
        result["syntheticCalendarsRemoved"] = cleanup
        if !cleanup { result["passed"] = false }
        if let directory = try? FileManager.default.url(for: .documentDirectory, in: .userDomainMask, appropriateFor: nil, create: true), let data = try? JSONSerialization.data(withJSONObject: result, options: [.prettyPrinted, .sortedKeys]) {
            try? data.write(to: directory.appendingPathComponent("eventkit-probe-result.json"), options: [.atomic, .completeFileProtection])
        }
        message = result["passed"] as? Bool == true ? "EventKit 合成探针通过，测试日历和提醒列表已清理" : "EventKit 尚未通过：" + (result["limitation"] as? String ?? "请检查探针结果")
        #endif
    }
    private enum ProbeError: Error { case permission, unavailable, mismatch }
    private func envelope(list: String) throws -> ReminderEnvelope {
        let now = Date(), formatter = ISO8601DateFormatter()
        let payload: [String: Any] = ["instanceId":UUID().uuidString.lowercased(),"deviceId":UUID().uuidString.lowercased(),"noteId":"eventkit-simulator-probe","capability":"reminder.create.v1","scopeRevision":1,
            "params":["title":"Worka Synthetic Reminder","dueAt":formatter.string(from: now.addingTimeInterval(3600)),"timeZone":"UTC","listRef":list]]
        let parsed = try JSONDecoder().decode(ReminderPayload.self, from: JSONSerialization.data(withJSONObject: payload))
        let full = payload.merging(["protocolVersion":1,"requestId":UUID().uuidString.lowercased(),"createdAt":formatter.string(from: now),"expiresAt":formatter.string(from: now.addingTimeInterval(300)),"authorizationRef":"synthetic-local-probe","payloadHash":parsed.payloadHash]) { _, new in new }
        return try ReminderEnvelope.parse(JSONSerialization.data(withJSONObject: full), scope: DeviceScope(instanceId:parsed.instanceId, deviceId:parsed.deviceId, noteId:parsed.noteId, revision:1, listRef:list), now:now)
    }
}
