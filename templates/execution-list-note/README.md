# Task list

Each task has an `id`, a `title`, and an optional `sessionId` referencing an existing native session.

- `register({id, title, sessionId?})` adds a task and returns the saved task. Repeating the same task is accepted; differing fields require `update`.
- `update({id, title?, sessionId?})` edits a saved task and returns it. Pass `sessionId: null` to clear the reference.
- `tasksSearch({search?, cursor?})` reads a bounded page of current tasks; matching applies to the current page. Follow `next` even when that page has no matches. `taskDetail({id})` reads one task, `taskCount()` counts all registered tasks and `activeTaskCount()` counts those not archived. The private `archivedTasks` query lists archived tasks for the owner.
- The compact and expanded views list tasks and open their referenced sessions. The expanded view can archive and restore tasks without starting or stopping their sessions.
- Explicit progress has a revision. Marking the displayed revision as read leaves any newer progress unread.
- When retained history exists for a task, the expanded view can open its original request, result, evidence and recorded proposals. History remains local and is loaded only on request; inspecting a recorded Git proposal reads its diff without modifying the repository.
- Older task stores without aggregate counts remain readable. Counts are calculated from their existing records without rewriting the history.
