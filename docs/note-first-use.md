# Note first use

Native conversations prepare notes and shared connections. Notes own UI, queries and actions; providers own connections and real reads. Import activates independent notes with ready local data; users can open setup to request a real read. Configuration or installation alone does not prove a connection works; a successful empty read can.

Setup goals are host-authored native messages showing the shared loading skeleton until the turn produces a question, reply, or ends, then collapsing to the native turn summary. Native source identity preserves user-typed text, and continued question answers render selected choices rather than raw JSON.

## Readiness facts

`note.readiness.initialization` reports `required` (missing config, capability or connection), `unverified` (no verified real read for current inputs), `available` (no required setup blocks the view), or `verified` (declared reads succeeded or the Agent recorded verification for the same inputs).

`sessionId` reopens the setup conversation without reading execution history or interrupting active work; reusing the ordinary conversation cannot change readiness. Commands use durable receipts. Optional connections remain visible without blocking local content or replacing verified status; temporary failed observations retain earlier admission for matching inputs, and mounted views survive later readiness failures.

Compact startup and first reads use the shared loading skeleton until actual data arrives; a status-only resource snapshot does not end loading. If the first SDK readiness check fails, compact keeps the skeleton and its live subscription. Later successful snapshots reveal the content without remounting; a failed refresh with accepted readiness keeps the existing compact content. Expanded shows the failure and manual retry. Confirmed missing configuration or capabilities still show setup guidance. Ordinary stale/background refresh state adds no badge over the note.

## Connection prerequisites

Declare status resources in `worka-note.json.prerequisites` (`{ "prerequisites": [{ "name": "extension.example-service.status", "connection": "work" }] }`), referencing aliases in `config.connections` (`{ "connections": { "work": { "provider": "example-service", "connectionId": "work" } } }`). The host resolves the saved binding for status, initialization and background calls. Aliases grant no access and hold no credentials; status does not install, sign in or sync. Set `optional: true` to show local content while import prepares the connection. Declare package dependencies separately; see [providers](providers.md).

## Setup, repair and retry

Within a desktop, `note.initialization.start` shares setup for the same `{provider, connectionId}`. While status is `{ready:false, configured:false}`, one conversation collects input; **Continue setup** reopens it and the agent saves answers via `extension.invoke` (or recovers the latest failed turn with no output/tool calls using its original receipt). On failed read, a note's repair entry sends the error to its agent while local content stays accessible. Notes without provider prerequisites record verification with `note.initialization.complete({noteId, verification})` without clearing pause intent.

## Input and business UI

Use native conversations for login, system permission, path selection and unknown resource choices (searching local candidate paths first and offering them in plain Q&A). `session.input.request` sends `secret` to host credentials (never persisted unsubmitted in the browser). `defineNoteView` handles required config and connection prompts by default (`prerequisites: {configurationInView: true}` opts out). UI calls public note queries while the backend uses aliases; distinguish empty results from failure without erasing verified data, and expose public stable-ID lookup by name and detail queries using the UI's source.
