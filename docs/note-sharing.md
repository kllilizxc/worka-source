# Note publication and sharing

A reusable publication delivers reviewed source, static assets and public defaults without exporting instance configuration, business records, credentials, user layout, sessions or grants. `worka-note.json` declares the name, extra `files`, optional onboarding, provider prerequisites and sharing scope. Declare configuration schema, public defaults, native collections and data version in `defineNote`; see [AUTHORING](../AUTHORING.md) and official templates.

Desktop templates preserve portable definitions and relationships, create new instance identities on installation, and pause unofficial imports by default. Desktop export starts from definitions; users may explicitly include public content or layout in the preview and download its frozen bytes. A desktop can carry verified provider artifacts but not accounts or business caches.

## Live guest data

Live sharing requires `sharing` in `worka-note.json` and an owner grant. `sharing.state` is `"all"` or public top-level fields; `statePaths` selects nested fields and `*` selects array members or map values. Use `sharing.document` and `sharing.records` with explicit `statePaths` for read-only native collection projections; see the [candidate preview template](../templates/candidate-preview/worka-note.json). Record projections are read-only, and `stateResources` permits only declared, argument-free status resources. `writable: true` lets the owner allow top-level state patches within the grant; code version or sharing changes require renewed authorization, and related previews require `previews: true` and owner permission. Guests receive a restricted preview without process, command, workspace or host RPC access; shared views inspect `metadata.access` while the backend enforces authorization, and `defineNoteView` prerequisite gates do not read the owner's local connection configuration.

The share dialog lists active links first. Creating or replacing a link focuses its copy button in the first row, next to its granted permissions and its stop and replace actions. Expand the stopped shares to share one again with the selected permissions.

Choose an annotation recipient from the scrollable list in the dialog. Conversations with the same displayed title include their session IDs, both in the list and beside links that send annotations to them.

<a id="执行台原视图共享"></a>
## Execution desk sharing

The current [execution list publication](../templates/execution-list-note/worka-note.json) field allowlist does not let guests query native task collections, and its view queries are not exposed through the sharing bridge. Do not claim guest sharing for the task list view or expose task sessions, private configuration or host operations.

## Adding from the market

Market notes and desktops use pinned sources and verified artifacts. Adding one creates a separate instance with recipient-owned configuration, data and pause state; see [updates](updates.md).
