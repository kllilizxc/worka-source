import Foundation
import WidgetKit
import WorkaMobileCore

@MainActor
final class NativeWidgetSyncManager {
    static let shared = NativeWidgetSyncManager()
    static let widgetKind = "WorkaNoteWidget"

    let store = WidgetNoteStore()
    private var activePoll = false

    private init() {}

    func reloadWidgets() {
        guard store.isAvailable else { return }
        WidgetCenter.shared.reloadTimelines(ofKind: Self.widgetKind)
    }

    func revokeConnection(_ connectionId: String) {
        if store.revokeConnection(connectionId) {
            reloadWidgets()
        }
    }

    /// Immediately mirrors the live Home mascot reply from the foreground WebView into the App Group store.
    func updateHomeMessage(
        connectionId: String,
        connectionName: String,
        desktopId: String,
        mascot: MiniWindowMascot
    ) {
        guard store.isAvailable else { return }
        if store.saveHomeMessage(
            connectionId: connectionId,
            connectionName: connectionName,
            desktopId: desktopId,
            mascot: mascot
        ) {
            reloadWidgets()
        }
    }

    /// Polls `/remote/v1/native/mascot` for the active (or last selected) desktop and updates the widget only on changes.
    func pollHomeMessage(
        directory: NativeOwnerDirectory,
        activeConnection: OwnerConnection? = nil,
        activeDesktopId: String? = nil
    ) async {
        guard store.isAvailable, !activePoll else { return }
        activePoll = true
        defer { activePoll = false }

        if directory.registry.connections.isEmpty {
            directory.restore()
        }
        let connection: OwnerConnection? = activeConnection
            ?? directory.registry.selection.flatMap { try? directory.registry.connection($0.connectionId) }
            ?? directory.registry.connections.first
        guard let connection, directory.statuses[connection.id] != .authRequired else { return }

        var desktopId = activeDesktopId
            ?? (directory.registry.selection?.connectionId == connection.id ? directory.registry.selection?.desktopId : nil)
        if desktopId == nil, let catalog = try? await directory.checkedCatalog(connection.id, background: true) {
            desktopId = catalog.desktops.first(where: { !$0.archived })?.id
        }
        guard let desktopId else { return }

        guard let mascot = try? await directory.mascot(for: connection, desktop: desktopId) else { return }
        updateHomeMessage(
            connectionId: connection.id,
            connectionName: connection.name,
            desktopId: desktopId,
            mascot: mascot
        )
    }
}
