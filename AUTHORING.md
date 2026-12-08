# Note authoring contract

A note has `model.ts` (schemas/collections), `actions.ts` (operations) and `view.tsx` (React). `workbench.help` provides tool schemas; guidance cannot expand a grant.

## Complete a new functional note

`note.create` creates an empty author directory, not a background job (`lifecycle: building`, `hasCode: false`, or `status: none` / `sourceReady: false` means no implementation exists yet—continue authoring in this session). Read [starter model](templates/starter-note/model.ts), [actions](templates/starter-note/actions.ts) and [view](templates/starter-note/view.tsx) as examples, or use a suitable template. Render an empty usable form/config state when user records or config values are missing; use synthetic data only in `preview.json`. Ask only when a required decision prevents implementation. Before the first `code.save`, read [note UI](skills/workbench/references/note-ui.md) and the [component catalogue](skills/workbench/references/components.md) separately; retry truncated reads, set `worka-note.json` name to the actual note name, and write source → `code.save` → inspect images and fix blockers → `code.activate` `candidateVersion` → exercise the behaviour.

## Design brief before code

1. Composition is open: compact conveys one clear focal takeaway at a glance and expanded carries the complete task; distill signals, group repetitive items and collapse raw evidence instead of dumping raw fields.
2. Write synthetic `preview.json` records and a fixed `now`; never seed live data for screenshots.
3. Use `@/components/ui/*` for interactive controls and semantic color tokens for automatic light/dark adaptation (`style: "custom"` only when departing from semantic tokens or shared controls; legibility and clipping always apply). After `code.save`, critique the rendered screenshots for 3-second focus, comfortable line width and visual calm before calling `code.activate`.

## Host guarantees

Reuse write request IDs, check receipts before retrying unknown results, and never blindly replay external effects. `code.save` builds and previews a candidate without replacing the active version; inspect images and design issues, fix problems, then call `code.activate({ noteId, version: candidateVersion })`. Unavailable render checks stay `unchecked` and require no waiver. Activation validates code and current data; intact candidates survive restarts. The host provides the SDK, React 19, React Router, shadcn/Radix controls, Recharts, lucide-react and Zod; declare business dependencies in `package.json`.

Run `update.checks` on isolated candidate data; list `publication-validation.json` (`{ "documents": [{ "collection": "items", "id": "example", "value": { "title": "Synthetic example" } }] }`) when checks need records. `preview.json` uses the same documents plus optional ISO `now` and `config` (falling back to `publication-validation.json`, isolated and read-only; `clock: "page-only"` does not freeze worker dates). Fixtures must use synthetic public data (or researched public records for content notes) without user data, accounts, credentials or internal addresses (≤64 records, ≤64 KiB). Keep `model.ts` side-effect-free and import `actions.ts` only for types in views. Named `note.query`, `note.mutation` and `note.action` exports are references; helpers are callable. Use `useMutation` for controls, drafts for editors, collections for business data, the ID from `ctx.db.insert` or a stable caller ID, inline confirmation/undo for destructive controls, and shared dialogs instead of `window.confirm`, `alert` or `prompt`.

## Persistent content and recurring work

Choose a template only when its queries, mutations and controls satisfy the task; implement derived values in queries over persisted records, verify create → update → read and reload persistence, and report the outcome and any user-facing limitations. Store content items as collection records read through queries, load them via the note's public mutation after activation, and put researched public records in `preview.json` without hard-coding content in the view or adding dummy collections. Repeated work invokes an existing mutation on the same note.

## Smallest working example

Instantiating the [starter list](templates/starter-note/SKILL.md) (`skill.instantiate({ skillId: 'template:starter-note', desktopId, locale })`) publishes `add`, `rename`, `toggle`, and `list`, which subsequent edits must preserve or explicitly retire. Inspect `code.get({ noteId })`: [model.ts](templates/starter-note/model.ts) declares the collection, [actions.ts](templates/starter-note/actions.ts) its operations, and [view.tsx](templates/starter-note/view.tsx) loads compact and expanded modules. Submit changes with `code.save({ noteId, files, sourceVersion })` (or `edits`), inspect images and `design`, call `code.activate({ noteId, version: candidateVersion })`, and read `note.query({ noteId, name: 'list' })`. Every public query, mutation or action needs a nonempty `description`.

### Extend when needed

- **Pagination & filtering:** accept `pageInput`, return `ctx.db.page('items', { where, cursor: input.cursor })` with `note.collections.items.pageSchema()` and indexed fields, and use `usePagedQuery`; pass `{ url: true }` when the page cursor belongs in the note URL.
- **Routes & loaders:** use `defineNoteView({ compact: () => import('./compact'), expanded: () => import('./expanded'), routes: { recordKind: 'items' } })` for standard index/detail routes. Existing custom `useRoutes` trees can add only `recordKind: 'items'` to delegate host record focus.

## Routes

Use routes (`/notes/<noteId>/*`) via built-in `NoteRoutes`, `usePageState(recordKind?)` and `useRouteSearch()` from `@dsh-workbench/react` instead of copying local route helper files. Render `<RelatedRecords recordId={id} />` for host-owned record links; it owns lazy reads, target note metadata, navigation and errors. Use `NoteDialog routeOwned` for focus, back and unsaved changes, `noteHref(noteId, path)` for links/notifications, and `withSession(href, sessionId)` to preserve parent drafts. Use `useUi` as the single localization and `Intl` formatting hook (`useUi(ui)`, `useUi(messages)`, or `useUi().format`).

## Data & portability (Minimal SDK)

Every note's data model uses three orthogonal declarations in `defineNote({ state, collections, bindings })` plus `query` / `mutation` / `action`:

- **`state: { schema, initial, scope?: 'content' | 'cache' }`** — Single-instance note state/preferences. `initial` is mandatory so `await ctx.state.get()` is never `null` on cold start or fresh desktop import. Update in mutations with `await ctx.state.put(value)` or `await ctx.state.patch(partial)`. Defaults to `scope: 'content'` (exported with data); use `scope: 'cache'` for transient sync state.
- **`collections`** — Multi-row structured tables (`scope: 'content' | 'cache'`, optional `defaults` and `indexes`). `db.find(collection, { where?, search?, sort?, select?, limit?, scanLimit? })` performs bounded multi-page filtering, text search and sorting inside the worker; `db.page(collection, { where?, orderBy?, select?, cursor? })` streams pages (`{ items, revision, next? }`); `db.get(collection, id)` returns a record or `null`; `db.count(collection, { where? })` counts on the host; mutations use `insert`, `put`, `patch`, `delete`.
- **`bindings` (`import { binding } from '@dsh-workbench/runtime'`)** — The sole primitive for external host dependencies (never hardcode `/Users/...` paths in source or block read-only views behind required path configs):
  - `binding.path({ kind: 'dir' | 'file', landmarks?: [...], optional?, multiple?, description? })`: local folder/file path; read with `await ctx.bindings.get('repo')` in queries or `await ctx.bindings.require('repo')` / `requiresBindings: ['repo']` in actions; write via `await ctx.bindings.set('repo', path)` in mutations. Bundle note-owned scripts inside the note directory and resolve them via `ctx.note.asset('scripts/run.py')` instead of path config.
  - `binding.note({ interface?, optional?, multiple?, description? })`: sibling note reference; desktop export/import deterministically rewrites sibling `noteId`s in `bindings` and `initialDocuments`—never write manual `reference-migration.ts` files.
  - `binding.secret(credentialRef, { optional?, description? })`: host-managed credential reference.
  - `binding.service(name, { statusResource?, connection?, optional?, description? })`: host provider/extension capability (`worka-source.json` capabilities stay synchronized automatically).
- **Operations & views:** `query` reads `state`, `db`, `bindings` and published `resources` without side effects and never blocks on unbound external paths; `mutation` updates `state`/`db`/`bindings` and may emit events or schedule work; `action` performs external I/O via `ctx.runQuery` / `ctx.runMutation`. In views, read `useNote<typeof import('./actions')>().bindings` (or `useBindings()`) for `{ values, missing, ready, openSetup }`, and pass `{ prepare, pollIntervalMs, hasContent }` to `useNote().useQuery` or `usePagedQuery` for snapshot-backed queries.

## Background and long work

`note.triggers` declares install, interval and event handlers as named mutations or actions. Mutations atomically enqueue with `ctx.scheduler.runAfter` or `runAt`; see [background work](docs/note-background.md). Declare `idempotent: true` on read-only sync `note.action`s so timeouts and host-restart interruptions settle as retryable failures instead of fencing schedules into manual review. For low-latency batch classification/triage in `connection.ts` or `note.action`, call `ctx.decide({ rules, input, items: [{ id, choices: ['actionable', 'skip'], fallback: 'actionable' }] })` (uses OpenAI Decisions API when configured, falls back to lightweight host inference, and degrades to `fallback` with `confidence: 0, degraded: true` without throwing when offline). Use `ctx.jobs.runAgent` or `ctx.jobs.infer` with `agentCompletionInput` (`{ taskId, result }`). Optional `dedupeKey` and `cooldownMs` suppress duplicate admission persistently; `output: schema` validates a completed result before invoking the callback. Check `ctx.jobs.result(taskId)` for managed tasks and `ctx.host.agent.result(runId)` for native runs.

## Drafts and collaboration

Use `useMutation` with `draft: { key, source: query.draftSource(...) }` for edits and `draft: { key, value }` for creation. Discover note skills and cross-note capabilities via `note.describe` and `call`. Same-desktop sessions may read queries and call actions regardless of visibility; session grants can narrow tools. `/worka` is a read-only virtual tree for native read, glob and grep.

## References

- [Note UI](skills/workbench/references/note-ui.md) · [Localization](skills/workbench/references/localization.md)
- [Background work](docs/note-background.md) · [First use](docs/note-first-use.md) · [Sharing](docs/note-sharing.md)
- [Providers](docs/providers.md) · [File memory](docs/file-memory.md) · [Updates](docs/updates.md)

Official source templates are in {{templates}}. Check current methods with `workbench.help`. Use ABI 4 and verify before activation; ABI 3 is not adapted.
