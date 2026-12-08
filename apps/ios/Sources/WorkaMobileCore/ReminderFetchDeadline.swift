import Foundation

/// Owns a single callback result until completion or timeout. EventKit's cancel
/// operation does not promise a completion callback, so timeout resumes directly.
@MainActor
final class ReminderFetchDeadline {
    private var continuation: CheckedContinuation<String?, Never>?
    private var timer: Task<Void, Never>?
    init(_ continuation: CheckedContinuation<String?, Never>) { self.continuation = continuation }
    func arm(after duration: Duration = .seconds(15), cancel: @escaping @MainActor () -> Void) {
        guard continuation != nil else { return }
        timer = Task {
            do { try await Task.sleep(for: duration) } catch { return }
            guard continuation != nil else { return }
            finish(nil)
            cancel()
        }
    }
    func finish(_ identifier: String?) {
        guard let continuation else { return }
        self.continuation = nil
        timer?.cancel(); timer = nil
        continuation.resume(returning: identifier)
    }
}
