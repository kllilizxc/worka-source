import Foundation

/// Cancellation completes the native wait even when the JavaScript promise
/// never settles. A late WebKit completion is ignored after the first result.
@MainActor
public func awaitHandoffOperation(_ start: @MainActor (_ finish: @escaping @MainActor (Result<[String], Error>) -> Void) -> Void) async throws -> [String] {
    let reply = HandoffOperationReply()
    return try await withTaskCancellationHandler {
        try Task.checkCancellation()
        return try await withCheckedThrowingContinuation { continuation in
            reply.continuation = continuation
            if Task.isCancelled { reply.finish(.failure(CancellationError())); return }
            start { reply.finish($0) }
        }
    } onCancel: { Task { @MainActor in reply.finish(.failure(CancellationError())) } }
}

@MainActor
private final class HandoffOperationReply {
    var continuation: CheckedContinuation<[String], Error>?
    func finish(_ result: Result<[String], Error>) {
        guard let continuation else { return }
        self.continuation = nil; continuation.resume(with: result)
    }
}
