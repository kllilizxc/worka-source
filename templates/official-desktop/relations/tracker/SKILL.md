---
name: worka-connection-tracker
description: Maintain feature records from the connected Todo's original conversations.
---

# Feature progress

First use the feature progress note's public `summary` and `getFeature` to check the exact feature ID, project context and existing bindings. Do not create records for discussion or read-only diagnosis. Reuse the same delivery identity for actual implementation or release work. Update only when the node actually exposes write capabilities; do not change private data across nodes.

The default Todo provides linked conversations through paginated `sessionItems`; use `executionDetails` to check all original sessionIds and results. For an old taskId, use `sessionTask` to find all exact itemIds; do not open Todo directly with a taskId. `items.sessionLinked` discovers related new conversations, and `items.changed` on bound items only triggers a result check. Watch valid native root conversations owned by current members, establishing the baseline at the current end of the log without replaying history. Cancel watches when no longer applicable.

After a code conversation delivers a complete candidate, end its current turn and keep Todo awaiting acceptance. This connection then consumes the actual `session.turnEnded` and pages through the necessary implementation, PR, build or release evidence. Do not make the code turn wait for this connection to process its turn-ended event; that would create a circular wait. A turn ending, candidate registration or service startup does not mean the feature is complete or accepted.

Use a stable feature ID to maintain real records and result references. Preserve the original taskId and every corresponding Todo itemId. To add a record to the original work, use `session.record` with a stable ID; recording does not start the model. Without actual write capabilities, report only the updates needed in the feature progress note. Old desktops retain a separate task-node contract only when that node still exposes task interfaces; exact results still come from its bound native conversations.

If this connection can already write Todo progress with a `summary` field, write one concise sentence of verified result/blocker and next step; keep hashes, paths, taskId and featureId in `conclusion` and the linked feature record. Report unknown or partial results honestly and use the field only on the matching Todo interface.

Todo subscriptions exclude only items marked `workKind: "answer"`; change and unclassified work remain eligible.
