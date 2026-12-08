---
name: workbench
description: Create and use notes, connections, schedules and ongoing work in Worka.
---

# Worka

`workbench.help` lists methods and permissions; only the user defines scope. Explicit requests to build, save, connect or schedule authorize needed objects. Reuse or create them on this desktop; absence doesn't require another authorization. Ask only for essential facts or external permissions.

## Deliver working objects

Find existing notes via `note.find`, templates via `skills.list`; reuse suitable notes and preserve their identity. If a requested archive is unavailable, extend the existing note to archive and restore its items while keeping them queryable and preserving their IDs and data. For every `skill.instantiate`, supply `locale` as a BCP 47 tag for the original requester's language, or the interface locale if unclear.

When the user requested persistence or accepted an offer and a starter note meets their needs, instantiate `skillId: 'template:starter-note'` with `locale`, `name`, `config: {kind: 'task' | 'log' | 'brief'}` and `initialDocuments` in one call. Use `task` for actionable tasks, `log` for chronological records (give initial rows ISO `createdAt` timestamps in order), or `brief` for documents and summaries. Query `list` to verify the seeded records; no note authoring or separate activation is needed. For constraints and full note, connection, schedule, attachment and external-action workflows, read [workflows](references/workflows.md).

For other functional and [content notes](../../AUTHORING.md#persistent-content-and-recurring-work), instantiate a suitable template or use `note.create`, implement, save, inspect, repair and `code.activate` the exact version. Before the first `code.save`, read [authoring](../../AUTHORING.md), [UI](references/note-ui.md) and [components](references/components.md) separately; retry truncated reads. Preserve IDs and data; use public records and mutations, not hard-coded content. Verify actual behavior. See [imports](repository-install.md), [localization](references/localization.md), [initialization](initialization.md), [providers](../../docs/providers.md) and [updates](update.md).
