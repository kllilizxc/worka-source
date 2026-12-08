# Desktop templates

The default desktop contains six note templates:

- `todo-note`: tasks, categories and priorities.
- `weather-note`: weather for a user-selected location.
- `reference-note`: explicitly selected documents and local knowledge.
- `execution-list-note`: task identities, titles and existing native conversation references.
- `candidate-preview`: project preview adapters and version checks.
- `feature-progress`: GitHub pull requests and CI/CD status.

`official-desktop/desktop.json` defines their layout and deliberate desktop configuration.
The optional `worka-weekly-note` library template adds Worka's own weekly product timeline to the current desktop. It loads the bundled public archive and accepts a complete issue through `publishWeek` on the same note. The Sunday publication date identifies each issue across revisions.
The optional `file-cabinet` template keeps copies of files added by hand or registered from a conversation.

For stored content, create or reuse a purpose-built note with a defined model, mutations and a compact view. Recurring operations should update the existing note through its mutation rather than create a new template instance every time.
`execution-list-note` holds the current task list. `preview-project` is the v3 hook scaffold used by candidate previews.

External service integrations are installed separately. Templates must not contain personal tasks, business records, credentials or machine-specific paths.

When adapting a template, implement and verify the [first-use contract](../docs/note-first-use.md). An imported note starts with empty instance data: author-machine credentials, cached results and fixed note IDs are not prerequisites. Setup metadata explains the journey; it does not prove that initialization or a first read succeeded.

Start new authoring from the single [author guide](../AUTHORING.md#smallest-working-example).
The default is `defineNoteView`
with model-bound `useNote().useQuery/usePagedQuery`, `QueryState`, `useMutation`, and
draft options on `useMutation` when editing. Use the current view contract for all templates.

Each executable `model.ts` is the sole source for state/config schemas, defaults,
data versions and behavioral update checks. `worka-note.json` supplies presentation
and publication metadata; the host collects source/type/static-resource dependencies.
Background work uses finite model-bound handlers and host-owned resources.
Current instance values are never export defaults. SDK, React, shared shadcn/Radix UI, Recharts, lucide-react and Zod are
host-owned; note views support the host's React 19, and any explicit React or
React DOM range must include the host's actual version. Declare only business
dependencies and retain their authored lockfile.
See [the publication contract](../docs/note-sharing.md).

Publication files: the host collects local imports, types and static resources automatically. Use `worka-note.json.files` for dynamically read files and additional documentation. Review the final manifest before sharing; filename filters do not remove private content from source.

Every UI template includes synthetic `preview.json` (≤64 records and 64 KiB). A fixed `now` makes preview intent reproducible; `clock: "page-only"` explicitly limits date-query guarantees. Template data must not leak into the live instance. Inspect preview light/dark compact, expanded and phone images plus the live empty state.

The starter has separate compact/expanded modules: compact leads with a visual answer, expanded owns the full task. Preserve its `add`, `toggle` and `list` capabilities. Save a candidate, inspect the check, then activate that exact version; no turn-end promotion occurs.
