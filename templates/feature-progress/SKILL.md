---
name: worka-feature-progress
description: Read feature progress and delivery status, refresh the tracker, or change a feature's archive status.
---

The connected feature-tracker extension and its files own authoritative feature records; this note is a projection. Queries only read published snapshots and do not access the network. The host performs a finite refresh every minute and fills missing snapshots when the note opens. Use the `refresh` action for an immediate manual update. Feature progress is a reference node in a Skill connection; during coordination, use its public `call({kind: "query", noteId, name, input})` capabilities to read it, without calling the refresh action. `setArchiveStatus({id,archived})` changes the specified feature's archive state.

The note's query shows the last successfully synchronized tracker snapshot. Do not treat old features in the store as current remote facts. To create or update a feature, follow the installed feature-tracker business skill, then refresh and verify. Distinguish evidence for PR merge, build, deployment and acceptance. If the extension is missing, report it unavailable instead of fabricating progress.

## Official version

The backend identity is official-feature-tracker and each note has an isolated data directory. First publish a snapshot of the specified record with `refreshFeature({id})`, then use getFeature to read its record, revision and context. Merge and save through recordFeature's baseRevision, preserving PR evidence and creation time. Read the execution desk entry from the tracker connection; never hardcode a note ID from another computer. CI/CD uses GitHub Actions and deployments in this instance's project mapping. A diagnostic query does not prove a business update succeeded.

The public business interfaces are `summary` / `getFeature` / `getFeaturePaged` queries, `recordFeature` to register or update a feature under the same `id` / `baseRevision` contract, `refresh` to refresh the data source, and `setArchiveStatus` to archive or restore. Same-desktop connections can discover and call them; private implementation is not exposed. `recordFeature.patch` accepts only title, summary, next, body and links; it is not a general state write.

For a long record, prepare each page with `prepareRead({query:'featureBody',input:{id,cursor?}})`, then call `featureBody` with the same input. Concatenate `text` until `next` is absent and restart if the revision changes. To find records without loading the entire directory, similarly prepare and read `existingFeatures({search?,cursor?})`. `getFeaturePaged({id, existingCursor?})` returns the record, context, and one directory page. Follow `existingFeaturesNext` with `existingFeatures` to read the rest, and resolve any `directoryErrors` before treating it as complete. For a large body, `record.bodyRef` identifies the full text; read every `featureBody` page at the indicated revision before editing. Never treat a missing body as an empty body. The original `getFeature({id})` retains its complete response contract.
