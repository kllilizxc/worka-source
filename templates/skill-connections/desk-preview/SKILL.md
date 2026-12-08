---
name: worka-desk-preview
description: Connect Todo conversations to exact preview candidates and their observed results.
---

# Todo and candidate preview

Preview owns candidates, services, logs and check results; Todo owns items and conversations. Read the actual interfaces and all bindings. Do not guess versions from titles or historical passes. Configuration is not authorization.

When `items.sessionLinked` finds a valid member root conversation not delegated by this connection, use `session.watch`; cancel the watch when it no longer applies. Use `items.changed` only to check existing bindings, preserving itemId, taskId and all sessionIds.

Follow the preview note guide's first-delivery loop, and end the current turn only after the registering agent completes it. `session.turnEnded` only links existing results; reuse the candidate key and bindingLink without registering or starting it again or taking on another first acceptance.

Recover environment issues within existing authorization. For code issues, write back with `session.record`; use `session.send` only when repair is already authorized. Register and verify a new commit again. Do not reuse a previous pass or expand authorization to merge, publish or send externally.

Handle failures first in the responsible delivery conversation; if continuing the original task is authorized, resume it with a stable requestId after checking the original receipt. Verify each new commit; an old pass does not prove the new one. A check result never authorizes merging, publishing or external delivery.

Desktops with a separate task node use the old path only when its actual contract matches: the current task list uses `tasksSearch`, `taskDetail` and `tasks.changed` (older versions use `tasks.page` and `tasks.detail` only when actually exposed). An old execution desk uses its published task, candidate and feedback interfaces. Continue watching the exact task conversation with `session.watch`. `tasks.changed` signals a factual change and cannot directly mark a task or Todo complete.

Todo subscriptions exclude only items marked `workKind: "answer"`; change and unclassified work remain eligible.

For record follow-up, use `session.list({record:{noteId,recordId}})` and message the current owner; the owner reads preview failure facts and logs directly.
