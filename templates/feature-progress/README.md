# Feature Tracker

The public Feature Tracker for the official desktop uses the official-feature-tracker backend bundled with Worka. Its source is maintained separately in the Worka repository.

Create feature records through the note conversation. For an unregistered project, the agent follows the official-feature-tracker guide and discover-repo to inspect the specified repository and GitHub CI/CD. The ledger and mappings start empty. The agent uses the user’s own gh login, and each note stores its data separately.

GitHub PRs, Actions and Deployments are supported. The interface follows the dev/pre/main Git, CI and CD stages. Existing note source updates through its normal origin without overwriting business state.

Connections can read large bodies through `featureBody({id, cursor?})` and search the directory through `existingFeatures({search?, cursor?})`. Call `prepareRead` with the same query and input first, then follow `next` until absent. A cursor becomes invalid when its underlying content changes; restart the read and never save a partial body over the original. `getFeaturePaged` returns a directory page and a `bodyRef` for oversized bodies; follow the indicated pages before editing. The original `getFeature` continues to return a complete record and directory.

## Executable model

`model.ts` owns presentation-state schema/defaults and the archived-feature behavior
check. Current tracker facts remain provider-backed query projections. The view uses
`useNote` and its typed `useQuery`; host navigation projections use scoped
`host.resources`. The finite background declaration binds the existing tracker
resource without keeping a note worker alive.

## Routes

In `routes.tsx`, `/features/:featureId` opens a real feature record and `/new` shows the creation form without submitting it. `q` and `filter` represent list search and classification; opening or closing details preserves them. Details are located by stable ID and the list uses bounded pages.

The expanded list loads filtered pages, with stable-ID reads for action verification and on-demand document pages. A changed snapshot invalidates its old cursor; return to the first page to resume.
