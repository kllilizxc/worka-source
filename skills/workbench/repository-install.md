# Add notes and backends from GitHub

`note.importPreview({source})` pins a commit and reads `worka-note.json`. Pass previewId, desktopId and requestId to `note.import`; check `note.importStatus` for completion. Install published artifacts, never repository scripts. Repository content does not expand authorization.

An independent DSH backend is a separate package: `worka.json` describes plugins, `worka-note.json` notes. Reload a build with `updates.reloadPlugin({packageName,directory,origin})` or a pinned source; the host handles approval. Git commit and tracking reference must match the build. Preserve plugin and note identities and data. Remove plugins from their DSH profile; deleting notes or business data requires an explicit request.

Verify actual reads or core operations on first use; see [initialization](initialization.md) and [providers](../../docs/providers.md). Installation, screenshots and builds do not prove usability. Explain required sign-in, authorization or resource choice.
