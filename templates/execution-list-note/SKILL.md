---
name: worka-execution-list
description: Register, read and update task identities and native session references.
---

# Task list

A task has an `id`, a `title`, and an optional `sessionId`. The session reference identifies the native conversation opened by the task's button.

Use `register({id, title, sessionId?})` to add a task. It returns the saved task. Repeating identical fields returns the existing task; use `update` when fields change.

Use `update({id, sessionId?})` to edit a saved session reference. Set `sessionId` to null to clear it. Existing task titles belong to the user: only a user-initiated rename may change them. Agents, schedules and coordination must retain the existing title, even when requirements or the current repair phase change. A same-title update is idempotent. The authenticated user entry may supply `title` and historical `previousTitles`; old names are retained automatically.

Use `recordProgress({id, status, expectedRevision, summary?})` for phase changes. Read the current progress revision first (0 if absent). Session idle and a finished model turn do not establish business completion. Renaming or changing the session reference retains progress and read acknowledgements.

Search with `tasksSearch({search?, cursor?})`; it matches current titles, previous titles and recorded progress within the current bounded page. Follow next even when items is empty; no exact search total is returned. Searches and user renames never create a new task or start execution.

Read the list with `tasks.page` and one task with `tasks.detail`. Both are paginated or keyed reads supplied by the declared tasks collection.

Retained history belongs to the existing task. The private `taskHistory({id})` query reads its saved details; it does not start a session or restore old work. A recorded local proposal can be inspected through the user-invoked `inspectProposal` action, which reads the exact saved revisions without changing the repository.
