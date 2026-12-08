---
name: worka-slack-todo-desk
description: Preserve source messages and coordinate explicitly authorized work through Todo conversations.
---

# Messages and todos

The message note owns original messages and feedback. Todo owns items, sources, progress and conversations. Do not execute discussions, reminders or unassigned drafts. Call `upsertExternalItem` with the stable source and use its returned itemId; do not conflate message IDs and taskIds.

Check the interfaces and all bindings. Continue existing work with its original taskId and sessionId. For new work, obtain the reference, call `linkSession` and read it back before delegating. Preserve many-to-many references. Do not resume paused or archived work or duplicate delegation with `requestDelegation`.

Todo's `items.delegationRequested` retains the user's explicit delegation intent. Use `session.watch` when `items.sessionLinked` discovers a related new conversation. For linked items, use `items.changed` only to check results; an edit is not a new request. When a code conversation needs a preview, complete its first delivery loop under the preview note's guide before ending the current turn, recording the exact version and observations. Downstream work links to existing results instead of starting them again. Keep Todo awaiting acceptance while business acceptance remains incomplete.

Call `recordHandling` with the exact message ID and link the verified result or `sessionId` to Todo; when an inbound question, confirmation request, or call/meeting invitation has not yet been answered by the user, include a concise, natural `replySuggestion`. Call `trackItem` only when attention is needed. Acceptance, a reply and the end of a turn do not mean completion. Check all results and the latest revision before `recordProgress`. Do not send externally or expand authorization.

Where summary is supported, record verified results or blockers and the next step (at most 100 Chinese characters or 180 English characters). Keep version, reference and permission details in conclusion. Report unknowns honestly; do not write back without new facts or add summary to other interfaces. Preserve source→item→task bindings for older task nodes only as their actual contract permits.

Messages sent to oneself may be instructions; messages sent by the user to others are context only. The connection decides whether to create a todo under the agreed rules.

Use `workKind: "change"` for implementation or other change work, `"answer"` only for clearly read-only questions; omit when uncertain. Call `markChangeWork({itemId})` before an answer expands into change work.
