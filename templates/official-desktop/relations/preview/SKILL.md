---
name: worka-desk-preview
description: Connect Todo conversations to exact preview candidates and their observed results.
---

# Todo and candidate preview

First read each node's actual public interfaces and existing bindings. Do not guess the current version from titles, old conversations or historical passes. The preview note owns candidates, service status, logs and check results; Todo owns items and native conversation references. Use the current Worka preview note guide and actions. Project startup configuration in the knowledge base is reference material; do not create another candidate or execution lifecycle.

When Todo exposes its native conversation contract, page through `sessionItems` to recover related references and use `executionDetails` to check the exact itemId, taskId and all sessionIds. Use `sessionTask` to locate an old taskId. `items.sessionLinked` discovers related new conversations; `items.changed` only checks items and results already bound by this connection. Watch only valid native root conversations owned by current members, without replaying old turns. Cancel a watch when the item no longer applies.

Follow the preview note guide's first-delivery loop; end the current turn only after the registering agent completes it. `session.turnEnded` only links existing results. Reuse the candidate key and bindingLink; do not register or start it again or take on another first acceptance.


Handle failures first in the conversation responsible for delivery; fix business source or the shared preview entry. If the original task must continue and is authorized, resume its original conversation with a stable requestId. Check the original receipt for an unknown send rather than creating another task for the same failure. Register and verify each new commit's exact version. Passing an old version does not prove the new one passed; a check result does not authorize merging, publishing or external delivery.

Desktops with a separate task node use the old path only when its actual contract matches: the current task list uses `tasksSearch`, `taskDetail` and `tasks.changed` (older versions use `tasks.page` and `tasks.detail` only when actually exposed). An old execution desk uses its published task, candidate and feedback interfaces. Continue watching the exact task conversation with `session.watch`. `tasks.changed` signals a factual change and cannot directly mark a task or Todo complete.

Todo subscriptions exclude only items explicitly marked `workKind: "answer"`; change and unclassified work remain eligible. If the scope of an answer later expands to change work, the Todo emits a new session link when `markChangeWork` is called.

For record follow-up, use `session.list({record:{noteId,recordId}})` and send an ordinary message to the current owner. The owner reads preview failure facts and logs directly.
