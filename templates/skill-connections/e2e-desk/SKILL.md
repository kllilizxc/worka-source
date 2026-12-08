---
name: worka-e2e-desk
description: Register precise targets and end-to-end cases for feature changes and return results to the original task; do not run automatically.
---

Use `connection.nodeDescribe` to verify the authorized capabilities. Subscribe to `items.sessionLinked` to discover relevant Todo sessions and to `items.changed` for bound Todo items. Exclude known answer-only work and check the original item and session when the event lacks `workKind`. Watch only original sessions linked to applicable items. Each explicit watch observes one terminal event from a silent baseline. Re-arm it only while explicit delivery work is still pending on the item. End observation when the delivery is registered or the item is cancelled, archived, or no longer applicable.

Keep Candidate Preview as a member for `candidate` and `catalog` lookups, with no event subscription. `candidates.changed` also describes preview lifecycle and metadata changes. Starting, stopping, restarting, changing entry points, renaming, archiving, restoring, or merely saving a candidate must never wake this connection.

Use a relevant Todo event or a watched original `session.turnEnded` to check for new delivery evidence. Require the original task, a stable candidate key, full repository identities and commits, the current acceptance scope, and the relevant entry point and cases for the registered project. Compare these facts with the last handled version and existing registration, including the requirement version when known. Evaluate a newly verified acceptance-ready version once and reuse its registration receipt. Register it through the end-to-end note's current public registration action with the original source task and existing feature ID when available. If evidence is missing, record the gap. Skip historical versions, routine edits, answer-only work and duplicate notifications.

Use `bindingLink` to preserve the relationship between the original item and its registered target. Avoid creating a preparation session or an empty project automatically and select only relevant cases.

Subscribe to `tests.finished` to return the exact run report to its original session with an idempotent `session.record`. The user authorizes running tests, selects the environment and cases, and confirms write operations and production environments. Registration and report delivery never start a run or a retry.
