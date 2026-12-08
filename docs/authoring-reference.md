<a id="作者参考"></a>
# Author reference

This page supplements the [authoring guide](../AUTHORING.md) with host internals, capacity settings and less common capabilities. For new notes and default API combinations, start with the guide's [smallest working example](../AUTHORING.md#smallest-working-example), not a compatibility example.

<a id="执行存储容量"></a>
## Execution storage capacity

Configure execution storage's operating capacity through the plugin's `executionStorage`; the host fixes its storage path and worker. Defaults are `maxInputBytes=1MiB`, `maxResultBytes=1MiB`, `maxMetadataBytes=128KiB`, `maxPayloadBytes=256MiB`, `payloadTtlMs=7 days`, `maxMetadataRows=5000`, `maxActiveRows=32`, `maxReceipts=10000`, `maxDetailBytes=64KiB`, normal queue `maxQueue=64/maxQueueBytes=16MiB`, and critical write queue `maxCriticalQueue=32` (also 16MiB). Detail expiry removes only large payloads; metadata and receipts remain available for reconciliation. `maxMetadataRows` is a historical convergence target rather than an admission cap: active executions, per-note retained entries and protected references can increase the stored count without rejecting new runs. Compact receipts for accepted requests remain to prevent duplicate execution; completed receipts do not use pending capacity. At `maxReceipts` pending receipts, new executions are rejected with a capacity error. Exhausted queues likewise reject new writes rather than turning pressure into unbounded host memory growth.

<a id="http-客户端"></a>
## HTTP clients

HTTP clients obtain the address, token and `protocolVersion` from local `connection.json` and send that version with each POST. Incompatible versions receive 426; refresh or upgrade the client before continuing. Current HTTP RPC uses protocol 4. All built-in methods validate fields, nested structures and caller type at entry, rejecting undeclared fields. See the [RPC contract](rpc-contract.md) for migration and new-method procedures.

<a id="视图与接口的源隔离"></a>
## View and interface origin isolation

Note views and the Workbench interface use **different origins**. The interface is fixed at `127.0.0.1`; views are served from the separate loopback alias `localhost`, whose entry redirects to `127.0.0.1` with HTTP 302. The isolated alias receives `sandbox allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox`; the canonical alias retains an opaque sandbox. Embedded pages retain their own origin, so localStorage, cookies and forms work, while note code cannot read the interface origin or token. A note navigating itself back to the canonical alias receives only the sandboxed version. Embedding requires no candidate declaration; the browser decides whether loading is permitted. Use the new-tab entry for pages that cannot be embedded or need login.

<a id="展示模式与状态归属"></a>
## Presentation mode and state ownership

One note version uses one frontend iframe in a host window. Expanding or collapsing updates only `useNote().mode` and the actual `layout`: it does not rerun `mountWidget` or rebuild `RuntimeProvider`, data subscriptions, or the editing/navigation bridge. `mode` is a live presentation parameter, not note identity. Do not cache it at module initialization or use it as the root component's `key`; mode-dependent effects must include it in their dependencies. Theme, language, name, item focus and navigation protection retain their existing interfaces.

Declare `recordKind` on `defineNoteView` to route programmatic record targets to the standard detail path, including repeated targets. Custom presentation positioning may still read `useNote().focus` and include `focusRequestId`; do not read URL `focus` only at mount. Each explicit navigation has a new request, even for the same target. Host mode, name and language changes do not replay consumed requests. The host can replace or clear the target in place. `undefined` means no target, not permission to discard local selection or drafts. If the target is hidden by archive or filters, show its group, clear obstructing filters, scroll to it and mark it clearly. Initial mount still supports the URL parameter; afterwards host notifications are authoritative. The host performs close checks and navigation admission; focus is a presentation request already admitted.

- The host owns note/version identity, iframe lifecycle, presentation mode, available dimensions and interactivity. `mode` is not visibility and does not authorize handling Escape while hidden.
- Use `defineNoteView` for new views. Each branch loads only when first opened; React Activity retains an opened branch's local state and DOM and pauses presentation subscriptions and ordinary effects while hidden. Filters, drafts and scroll need not be lifted to the root solely for mode changes. Use a common owner only when both branches truly share an editing session.
- `defineNoteView` isolates branch render and effect errors by default and displays “Retry view”. The other visited branch, bridge and Runtime remain alive; authors need no extra error class or configuration. Retry remounts only the failed branch; the mode becomes ready only after a real successful commit. Runtime retains unfinished `useMutation` draft edits and accepted saves so a remounted editor with the same key can continue, without replaying the save. Ordinary React local state in the failed branch still follows unmount rules and is not guaranteed to recover. Compact/expanded entry loading failures, root errors and protocol incompatibility still use the host's overall recovery. Errors from a component's own `React.lazy` cannot reliably be distinguished from render errors and remain local errors; React's cached load rejection may not be recoverable through Retry view. Branch errors retain the React console stack and bounded host mode/version/error fingerprint record without being treated as fatal startup evidence for the whole frontend. Older compiled artifacts need rebuilding with the newer SDK for this behavior.
- React still determines subtree identity by component type, position and key. An old hand-written `mode === 'compact' ? <Summary /> : <Editor />` unmounts the editor. Migrate to `defineNoteView`; do not create another hidden/keep-alive framework. Stable editing owners must still handle real unmounts caused by business filters, dynamic field types or list key changes. Array indexes are not stable object identities.
- Native collections own persistent business facts; note config owns instance configuration. Do not write local drafts into business collections merely to retain input across modes. Browser refresh, version activation, note release or host restart can still destroy the whole frontend; a single instance does not promise in-memory persistence across those boundaries.

An existing bundle built before the update does not gain live mode support from a host-page refresh. Rebuild and activate with the matching new SDK. The artifact separately declares its presentation capability version; old bundles receive an explicit rebuild prompt. This does not change the iframe message protocol version, clear business data or automatically overwrite unactivated source. A single-instance host cannot restore state that existed only in an unmounted expanded subtree. After a view change, actually check expand → edit → collapse → expand, including retained content, focus, scroll and dirty/saving protection. A root that did not remount does not prove all substate survived.

<a id="按用途保存记录"></a>
## Purpose-built persistent records

To keep prose or structured content, create or reuse a note with a model suited to the task. For content notes, follow the [content-note rule](../AUTHORING.md#persistent-content-and-recurring-work): store items as collection records, expose queries and mutations, and reuse the note for repeated updates instead of rebuilding it for each occurrence.

The compact view should preserve the content hierarchy and significant whitespace that the user's task requires, including at narrow widths. Follow the [authoring guide](../AUTHORING.md) and [starter note](../templates/starter-note) for the usual source, model, query, mutation and view structure.

<a id="激活耗时与取消"></a>
## Activation duration and cancellation

`code.save {noteId, files?, edits?, sourceVersion?, deleteFiles?}` is the ordinary edit entry. It saves source, builds and checks an isolated candidate, and returns `candidateVersion`, `sourceVersion`, `design` and preview images. It never changes the active version. Supply either full `files` or `edits: [{path, oldText, newText}]` for exact-match all-or-nothing replacement. A missing or ambiguous match rejects the whole edit before writes. `sourceVersion` rejects edits based on a stale author tree.

`code.get` returns `sourceVersion` over all author files and binary assets, excluding dependencies and managed builds. Its index omits binary, private and over-budget bodies but they still participate in version checks. Read a file with `{noteId,path}`; continue with `file.nextOffset` and the same `sourceVersion`. Each page contains up to 4000 Unicode code points and follows existing source grants.

`code.activate {noteId, version, sourceVersion?, retire?}` validates and promotes the exact built candidate. It does not implicitly build current source or select the latest candidate. Render checks report problems for the author to fix, without a separate activation gate or persisted waiver. An unavailable check stays `unchecked`; intact candidates remain usable after a host restart. Legacy `acknowledge` input is ignored. `style: "custom"` in the manifest downgrades only literal colors and hand-built controls; contrast and clipping retain their severity in the report. A missing check is not a visual pass. Published-artifact installation is a separate internal path.

A note without an active version shows a static incomplete state and an entry to continue its conversation. An existing active version stays live during an update. Ending the conversation never promotes a candidate. `code.get` reports the actual source operation through saving, compilation, preview and activation; `progress.stage`, `elapsedMs` and `logTail` belong to that one operation. A second independent edit is rejected while it owns the note, even from the same conversation. `code.cancel` aborts the whole operation, including preview validation, and waits for its task to settle. Cancellation and failure preserve the current publication and existing candidate pointer; a successful save or explicit activation replaces the corresponding pointer. Conversation progress remains on the conversation.

To explicitly remove a published capability, save a candidate then call `code.activate({noteId, version: candidateVersion, sourceVersion, retire: {codeVersion: activeVersion, actions: ['oldWarmup'], queries: ['oldView']}})`. Fill only categories actually retired. Retirement requires note-operation authorization, a published model-update contract, nonempty lists and exact source/running versions. The listed names must belong to the old category and disappear from candidate exports; all other capabilities remain. Data/configuration/model checks still apply, and this one activation does not grant a permanent exemption.

<a id="连线目标与判断"></a>
## Connection goals and judgment

Connection goals and constraints record the user's agreement. The agent has a durable native session, working directory and current public interface tools. Repeated work can be captured as scripts or Skills, edited and used directly. The responsible note executes business tasks, retaining ownership of tasks, sessions and artifacts.

<a id="连线配置与事件细节"></a>
## Connection configuration and events

`connection.create` saves agreements, members and subscriptions. `connection.update({id?,revision,change})` changes agreements, members, event subscriptions and enabled state. Revision prevents overwriting concurrent edits; it does not lock native-session tool use. subscriptions replaces events only for listed members; other members keep their subscriptions. `connection.open({id})` opens the same native session; manual conversation does not depend on automatic work being enabled.

Nodes export named note.event declarations and publish factual events in mutations. An event key identifies the same publication; the host validates the current public schema. Exclusive events require one authorized recipient. Successful publication is not business completion. Connection delivery records retain native input receipts; after restart, check those receipts rather than replaying historical work with unknown results.

Use `note.find({})` to discover current-desktop notes as needed, `note.describe({noteId})` for the public capability catalog, then `note.interface({noteId,kind,name})` according to the target item's read entry for the exact schema. Do not guess capability names. `call({noteId,kind,name,input?,requestId?})` queries or executes a public interface. Identity, current node version and default call ID come from the host; business-object revisions and other parameters follow the node schema. Same-desktop public interfaces require no per-interface grant; private, archived and other-desktop interfaces cannot be called.

`connection.event({eventId,path?})` reads the original event on demand; path is a JSON Pointer. `connection.history` provides native execution and old records. bindingLink stores object references, read through the `bindings` query of a member note `connection:<connection ID>`; it does not create a second set of business item state. Use native questions for new questions; old questions and answers retain traceable entry points.

The working directory has no eventScripts, mandatory TODO, examples or version lifecycle. The host processes optional `connection.ts` events before the agent. See [task routing](task-routing.md) and [note Skills](note-skills.md).

Archive, stop and delete scope follows business identity. A shared repository or similar title does not establish object identity. Local files and source messages are material; public queries return business facts.

<a id="持续委托合入与候选预览"></a>
## Ongoing delegation, merging and candidate previews

`templates/execution-list-note` stores tasks and progress by record; the host generates notifications from registered sessions.

Merge proposals are defined on native `tasks` records with id/summary/evidence and operations. Each operation uses `kind:'git-merge'|'pr-merge'`, repository/targetRef/expectedBase/head; PRs add url and candidate workspaces can add worktree. Query the actual commits. An approved field in ordinary state does not confer authorization.

The owner calls `proposal.apply {noteId,delegationId,proposalId}` through native tools. The host requests native user approval, checks versions and executes. `proposal.get` returns the host's durable record and per-repository results. Ordinary actions, HTTP requests and source state cannot answer approval. After restart, reconcile merges that already occurred; verify an unknown result before retrying and do not blindly repeat it with a new requestId.

In the execution desk template, one `proposal.id` is immutable review material. Create a new ID when commits, operations or evidence change. Put post-merge explanation in the finish result's summary/evidence; resubmitting the original proposal must not change an approved hash. `proposal.get` can also take `hash` to check historical receipts, but it cannot execute an old proposal. UI state is projected from host receipts; writing state does not replace native approval.

Runnable candidates use a v3 preview project with isolation and acceptance hooks. Register and manage them through the candidate preview note, configuring repository roles and commits. See `docs/preview-adapters.md`.

For a candidate with an `adapter`, always start, stop, forget or archive through the candidate preview note's `start/stop/forget/archive` actions; the host calls project hooks internally. Do not assemble `preview.start` commands or invent keys, which disconnect process records from candidates. Use `forget` to remove a record or `archive` to fold it reversibly; `stop` only stops processes. Add repeatably detectable preview problems to the project's isolation/check/verify and existing runbook. For fixes involving permissions or external effects, retain diagnosis and manual steps. See `docs/preview-adapters.md` for the adapter contract.

Note views and the Workbench interface use **different origins**. The interface is fixed at `127.0.0.1`; views are served from the separate loopback alias `localhost`, whose entry redirects to `127.0.0.1` with HTTP 302. The isolated alias receives `sandbox allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox`; the canonical alias retains an opaque sandbox. Embedded pages retain their own origin, so localStorage, cookies and forms work, while note code cannot read the interface origin or token. A note navigating itself back to the canonical alias receives only the sandboxed version. Embedding requires no candidate declaration; the browser decides whether loading is permitted. Use the new-tab entry for pages that cannot be embedded or need login.

<a id="委托提示与主对话"></a>
## Delegation prompts and main conversations

Keep prompts brief and focused on goals, available material and capabilities. Do not prescribe the sequence of planning, delegation or tool calls.

A direct note conversation targets the source note by default, switching when the user explicitly names another target. Delegations and subtasks follow their specific goals. On resuming a session, load note context by durable noteId; versioned injection is idempotent and does not wake the session.

<a id="便笺主对话身份"></a>
### Main note conversation identity

`sourceSessionId` records only creation provenance. `mainSessionId` identifies the note's direct conversation; delegations remain identified by delegationId. `note.conversation.open({noteId})` and `session.prepare({noteId})` share backend main-conversation creation. The UI does not select a related task by activity state. Creation saves the binding and nativeCreationPending before creating the native session; only records confirmed not to have finished initial creation may retry it. If an established native session cannot be read, return an error and retain the binding rather than replacing it with an empty one.

A direct note conversation follows actual work on the note: when a user speaks in a bound conversation or a delegation executes there, that becomes the current conversation. The canvas bubble and `note.conversation.open({noteId})` both return to it. Merely opening or creating a conversation does not change the main binding. Every execution-desk conversation is a Workbench-dispatched delegation, not user typing, so delegation execution promotes it; the desk follows the work it is running. Child sessions and connection-scoped deliveries do not participate, nor do ordinary scheduled/background prompts sent to non-delegation sessions or task-role notes. The note's conversation list includes bound sessions with messages and the current main conversation even if empty; old or migrated main conversations may remain empty.

When an old note lacks conversationVersion, migrate only the session referenced by the original sourceSessionId and explicitly owned by that note to main; retain the original field. Sessions owned by other notes remain creation provenance only. Missing records or old pointers without ownership are marked for reconciliation and prevent automatic replacement. Migration is idempotent and deletes no history.

Canvas bubbles show only conversations with messages. An empty conversation merely opened on the canvas is absent there and from Recent conversations. The lower-right canvas control manages connection visibility: by default only the selected note's relationships are drawn; Show all connections draws all registered relationships.

<a id="任务用途与资料发现"></a>
## Task purpose and resource discovery

`note.create({name,conversationRole:"task",...})` creates a note to host external business investigation or delegation; the default `note` role maintains the note itself. Purpose is durable context shared by first start, native reopen and API continuation, not a title inference or one-turn prompt.

`workbench.discover` accepts optional query, offset and includeArchived and returns at most 25 candidate references, total and nextOffset. It searches registered note names, purpose, cwd, skills, relationship endpoints and read entries. When a query is supplied, the reference provider also searches accessible registered file names and text, including hidden directories, within bounded limits; the scope reports incomplete searches. Results reference documents but do not include their text. It excludes note state bodies and execution history. Candidates do not confer authorization, and no results do not prove there are no database objects.

Read material with `note.read({noteId,path?})`, using JSON Pointer for path. Read execution-desk tasks with `note.query({noteId,name:"task",input:{delegationId,path?,offset?,limit?,contentVersion?}})`, which includes full source text, evidence and feedback. When path selects a long string, start with offset:0 and limit:4000, then continue text using nextOffset and contentVersion (Unicode code points; reread from the start if the version changes). `/delegations/<id>` on the board is only a summary. `note.read` returns body state, version and task metadata, not component code; reserve `note.get` / `code.get` for note editing. Native `glob` / `grep` resolve relative paths in the session working directory and search it when no path is supplied. Host permissions govern file access.

`useNote().host` supplies `openNote(noteId,itemId?)`, `openSession(sessionId)`, `copyText(text)` and `openExternal(url)`. Notes run in isolated iframes; clipboard writes and external links go through the host. Item focus is temporary presentation selection, not a business-state change. Keep task results separate from source relationships so a result update does not trigger the same source delegation again.

External links open in new tabs and must not navigate the note iframe or Workbench page. The host-injected runtime intercepts http(s) links in note documents, except clicks already `preventDefault`ed by the author or using modifiers/middle click, and opens them through the host. Existing `<a href target="_blank" rel="noopener noreferrer">` links need no rewrite. For code-triggered opens (buttons, after `await`, or `window.open`), use `openExternal(url)`. The host accepts only http/https and rejects protocols such as `javascript:` and `data:` with an error. Built-in views render bare URLs in note content as clickable external links; authors need not build another view.

<a id="工作台级组件"></a>
## Workbench-level components

Use `host.components.register` for persistent assistants or global tools that share state or sessions across desktops; do not assign a fake `desktopId` to an ordinary note. The frontend accesses its backend through `createWorkbenchComponentClient` in host-only `@realiz3r/worka-runtime/internal`. A component's React entry can use internal `useWorkbenchContext` for the current window's desktop and busy state.

See [Workbench component SDK v1](design/workbench-components.md) for interfaces, lifecycle and installation. A runnable minimal standalone DSH plugin is the [timer example](../plugins/workbench-timer/README.md). The full assistant implementation is maintained separately and is not distributed with Worka source. V1 is a global overlay with one instance per component type; it does not change the ordinary note data model.

<a id="工作台组件的画布坐标"></a>
### Component canvas coordinates

Component `placement.space` is `screen` (default) or `canvas`. `canvas` uses canvas world coordinates for a bottom-right anchor and follows the current desktop camera's pan and zoom. Component state remains Workbench-wide and is not copied on desktop switch. `presentation.move` increments remain screen pixels; the host divides by current scale before saving world coordinates. `presentation.resize` changes only the expanded area, not the anchor. Old screen positions are not directly interpreted as canvas coordinates. An animation alone causes no displacement; the plugin must call the movement interface.

<a id="组件空间上下文与平滑移动runtime-012"></a>
### Component spatial context and smooth movement (runtime 0.1.2)

For canvas components, `client.context().scene` supplies current desktop note rectangles, the component's bottom-right anchor, visible viewport and scale, all in canvas world coordinates. Only canvas components have scene; `animatedMovement` indicates host support for timed movement.

`client.moveBy(dx, dy, durationMs)` always takes displacement in screen pixels; multiply world-coordinate differences by `scene.scale`. Omitting duration retains drag semantics. Animated movement is bounded to the viewport, rendered frame by frame and saved at the end. A new move request, including `moveBy(0, 0)`, cancels the previous move. Choosing note targets and stopping points is component business logic; the host only renders and persists position.

<a id="组件通知与失败快照runtime-013"></a>
### Component notifications and failure snapshots (runtime 0.1.3)

`ctx.activityFeed.snapshot()` supplies notification metadata and failed-session records within Workbench retention. Notifications include stable ID, creation time, short summary and current handling state. Session failures come from failed agent/subagent executions; a native failed session with no execution record is supplemented from the session record. Ordinary tool failures do not count as session failures. Read failure details with `ctx.activityFeed.readFailure(id)` using `execution:<id>` or `session:<id>`; it includes current record state, related sessions and existing errors. This capability is read-only. Components must explicitly report it unavailable on older hosts. Component event subscriptions also support `sessions`.

<a id="计划模型"></a>
## Schedule model

Schedules support `modelSelection: { provider, model, reasoningEffort? }`; `null` inherits the host default. Omitting the field preserves the existing selection, and note background re-registration does not overwrite user settings. `schedule.models` returns the host model catalog. A schedule fixes its selection at the start of a run and passes it to model calls through the action's trusted caller. Extensions calling `app.send` directly should preserve `scheduleModel` and `scheduleId`. Delegation to another task does not automatically inherit the entry model. The execution record's `modelSelection` records the model actually called; changes affect later runs only.

<a id="单项交办与独立出口"></a>
## Individual delegation and independent outputs

Source events carry stable object IDs and revisions through public contracts. A Skill checks and handles the object through current public interfaces. Use a stable `operationId` for one business operation and reuse the original receipt on retry; a successful request alone does not prove business verification passed. When another node must continue, call its public same-desktop action or let it publish a follow-up event. Do not reuse removed `connection.invoke/sourceItemId` parameters.

<a id="执行历史与幂等收据"></a>
## Execution history and idempotent receipts

When an action is accepted but cannot return a usable result, the SDK throws `CommandOutcomeError`, which remains compatible with `Error`. Detect it with `isCommandOutcomeError(error)` from `@realiz3r/worka-runtime` and read `executionId`, `status` and `detailExpired`. `failed`, `ambiguous` and `cancelled` preserve host terminal states. `completed` with `detailExpired: true` means the host confirmed execution finished but the result is unavailable. The Promise still rejects; do not treat it as successful `undefined`. `useMutation(actions.save).error` retains that error instance. Preserve these facts when wrapping business messages. Do not attribute host terminal states to ordinary subscription/transport errors or local `AbortError`. No error state authorizes replay; reconcile unknown results by execution ID and authoritative business data first.

Use `useMutation(actions.create, { key: input => input.targetKey })` for a create button. It returns `mutate/status/data/error/retry/reset/statusFor`; use read-only `outcomes` when individual domain reconciliation is needed. Include the business target, project or data generation in the key. Different Runtimes, actions and keys do not consume each other's receipts. Without a query, `receiptConfirmed` means only that a completed command result was obtained. `stateConfirmed/viewCurrent/currentMatches` do not become true automatically; authors still judge business fields such as `accepted`.

`mutate(input)` for the same key reuses an in-flight or pending-reconciliation intent. Calling again after completion starts a new business operation. On navigation failure retry only opening `data` or the saved result, not mutate. `reset(key)` dismisses a result; it does not unlock an unknown intent. For unknown results, `retry()` checks the original command receipt read-only. Subscription or read failures retain the intent. Ordinary Error, AbortError and ambiguous do not prove non-execution; only structured host failed/cancelled pre-admission rejection permits a new intent. Ordinary bound records live only within the Runtime and are not promised to survive iframe reconstruction; use draft mode below to recover edits and creation results. Background business idempotency may reuse trusted `ctx.caller.requestId`; do not treat creation and downstream writes as one transaction.

IDs generated by the host for ordinary action calls and each schedule trigger are for execution history only. Internally they use `retainReceipt: false` and do not consume long-term receipt capacity after history cleanup. Input budgets, active execution capacity, result pagination and post-crash unknown-result protection remain. The schedule's durable dispatch marker prevents automatic replay of unconfirmed execution. This attribute cannot change after admission.

Actions whose caller explicitly supplies `requestId`, and agent and connection deliveries, continue to retain long-term receipts by default. Retries must reuse the same business request ID instead of generating a new one each time. Actions without requestId have no cross-call deduplication guarantee: retaining a receipt for an internal random ID cannot identify another call as a retry. Existing receipts remain until their original expiration and are not bulk deleted by ID prefix. If old receipts fill capacity during upgrade, increase local capacity for the transition until they expire naturally; this does not change receipt rules for new executions.

<a id="草稿与对话框的完整语义"></a>
## Draft and dialog semantics

Automatically saved content needs no close marker. The host mounts the view context and `RuntimeProvider`, which owns one editing/navigation bridge per iframe. It OR-aggregates dirty and saving across editors; removing one does not clear another’s protection. Close protection sends status, not draft text. Automatic recovery separately sends the host a bounded checkpoint containing the draft and accepted commands/results.

Use `useMutation` draft mode for forms with a save button. Do not independently maintain dirty state, submitted versions, request IDs or global postMessage. A static creation form can stay simple:

```tsx
const mutation = useMutation(actions.create, {
  draft: { key: 'new-item', value: '' },
  input: value => ({ title: value }),
  receipt: () => ({ value: '' }),
});
const draft = mutation.draft;
// draft.value / draft.set(value or previous => next)
// mutation.mutate() -> Promise<boolean>; true only after save and source reconciliation
// Save or source errors are in draft.error; action results are in mutation.data
// After await mutation.mutate(), mutation.getData() can be called synchronously
// draft.reset() explicitly discards the draft/result and adopts the verified source; dirty / saving drive button state
```

For an existing resource object, use the `source` adapter in `draft` and write the field projection once. It delegates source cursors and post-save causal refresh to the SDK. Choose either `source` or handwritten `value/revision`:

```tsx
const { actions, useQuery } = useNote<typeof import('./actions')>();
const item = useQuery('item', { id: itemId });
const mutation = useMutation(actions.update, {
  draft: {
    key: itemId,
    source: item.draftSource(data => ({
      value: data?.title ?? '',
      revision: data?.revision,
    })),
  },
  input: (value, context) => ({
    id: itemId, patch: { title: value },
    baseRevision: context.revision,
  }),
  receipt: saved => ({ value: saved.title, revision: saved.revision }),
});
const draft = mutation.draft;
```

Pass the typed action from `useNote().actions` directly as the first `useMutation` argument; do not wrap it in another closure. The SDK identifies the Runtime and command from that action and attaches requestId automatically. The cancellation signal only stops local read waiting and is not passed to a submitted write. `input(value, context)` projects business input only; `receipt(result, value, context)` projects confirmed values and revision only. Neither may navigate or cause other side effects. When a business idempotency field needs requestId, input can also use `context.requestId`, but putting it only in business input does not replace command binding.

If an accepted action response is lost and the component/Runtime is rebuilt, another `mutation.mutate()` checks the original command receipt read-only; it does not replay the action. Matching source content alone does not prove this operation succeeded. Unknown, expired or missing results remain unverified; editing a new value does not automatically unlock another write. Only after the host explicitly returns a failed/cancelled terminal state indicating non-execution is the original request obligation released, allowing a user to correct and explicitly save a new intent. Local input validation failure was not submitted and can be corrected and retried. The backend remains responsible for business idempotency and side-effect boundaries.


After success, `mutation.data` retains the action’s business result. `mutation.getData()` reads it synchronously after await and rejects access from an old key or unmounted instance. A source-free creation form retains its recovery checkpoint with the result, even when clean, until explicit reset or the next submission, so the created object can be opened after recovery. A clean save in a source editor clears its checkpoint. Repeated mutate on the same clean, confirmed form reuses the result; editing new content or explicitly resetting creates a new intent. Retry opening a saved object using data only. Reset discards local draft and result; it cannot undo or prove non-occurrence of an accepted external write.

The source adapter automatically revalidates after the save receipt when needed and merges new stream values by epoch/version; business revisions are compared only for equality. An unread or failed source cannot be saved as an empty record. Edits made during saving remain dirty and use only the CAS baseline confirmed by this receipt; they do not silently adopt an independent remote revision. `receipt` can return `{ value, revision }` with server-normalized results.

If refresh fails, `conflicted` / `dirty` remain true and close protection remains. Another `mutation.mutate()` retries source reconciliation only, not the confirmed save. Without a source adapter, retain that state when source and receipt order cannot be determined. Arrival time alone cannot establish “latest”; release protection only after observing this receipt in the ordered source. Use a source adapter when versioned saves return no revision. New edits without a known new CAS baseline remain until explicit reset, without silent rebasing. Reset does not bypass unresolved source-order conflicts.

The SDK displays automatic-recovery warnings on the shared note surface; authors need not explain recovery capacity or add another notice. `recoveryWarning` is separate from save/source `error`. When a large checkpoint does not fit, the same recovery store retains a small identity record with the original request ID and action name; the current edited value stays on the live page. A new view explicitly says the body was not restored and checks only the original receipt. It never submits omitted values or invokes the business receipt projection on them. Typed writes wait for host-page confirmation of this identity record; if even that cannot be stored, no business write is sent. Legacy custom CAS saves retain best-effort checkpoint behavior. Recovery read failures or unreconciled drafts from another code version remain blocking; do not treat them as ordinary warnings and continue saving.

The key identifies a business target and generation. Include the project/document generation if target IDs can be reused. The SDK does not guess identity; the backend must still validate generation and CAS. Within one Runtime, multiple mounts such as compact / expanded can share a draft under the same key; different keys are independent. Each new save uses the actual caller’s command (or custom save). Joining an in-flight save does not change its accepted command, requestId, submitted value or baseline.

After a true component unmount, the old mount’s set / reset cannot change the shared draft and old save waiters return false. A new mount with the same key can continue the same in-flight result. A request that has not yet called the action or custom save is cancelled when its caller truly unmounts; a new mount does not automatically submit it. The SDK reconciles accepted results only through a still-live source. Failures await explicit retry and writes are not replayed.

A shared entry exposes unfinished edits without a visible mount: expand them, select and copy their contents, or confirm discard. Explicit discard immediately clears local edits and close protection but cannot undo an accepted write. Failure to clean up a recovery copy after a confirmed business save shows only a warning and can be retried from the shared entry; it does not make the form unsaved or block closing. The same Runtime does not restore an old copy awaiting cleanup, but it may reappear if the Runtime is destroyed. A clean draft with no unfinished obligation or creation result is released immediately. Runtime shutdown releases local drafts; the host may retain bounded recovery checkpoints but does not cache editing history.

Key changes, reset and true unmount isolate responses from old mounts. AbortSignal cancels only local waiting and does not undo a server-accepted write. Values are compared as immutable JSON structures; specialized editors can provide isEqual. The host saves bounded checkpoints in the current tab’s sessionStorage, isolated by connection, instance profile, note, code version and form key. An iframe rebuild or page refresh can restore the latest accepted draft, creation result and original request identity without replaying writes. This is neither business autosave nor cross-device sync; recovery is not promised after closing the tab, clearing browser data or process crash. Unavailable or over-budget storage uses the shared recovery warning. Typed writes are not sent without confirmed recovery identity; an over-budget body can be remounted within the same Runtime.

Use the shared component for internal dialogs, preserving the original className/style:

```tsx
<NoteDialog open={open} onOpenChange={setOpen} label="Edit name">
  <NameEditor />
</NoteDialog>
```

`NoteDialog` owns native modal behavior, topmost registration, Escape/host back, focus restoration and internal draft protection. Put editing hooks in dialog children so their scope belongs to the dialog. Save or explicitly reset dirty drafts first. Closing is blocked during saving; wait for success or failure before deciding. A delayed controlled close callback remains topmost, so one back action does not pass through to the parent. Retained but inactive iframes do not handle back. A blocked close offers explicit discard and keep-editing actions. Explicit dialog discard releases all dialog-scoped drafts, including failed upload queues, fences late receipts, and retains a cleanup warning if host recovery storage is unavailable. Saving still blocks closure.


Mutation input / receipt are pure projections; compatible custom saves only persist business data. Do not await openNote, openSession or call an onCreated that switches editors inside them. Await mutation.mutate(), read the creation result with mutation.getData() on success, then navigate from the editor still visible. Hidden, unmounted or retargeted mounts cannot take over the page. The SDK synchronously publishes final dirty/saving before the Promise resolves, so host admission does not depend on another React render. If another draft blocks navigation, the save still succeeded: offer a separate “open saved object” retry from mutation.data without repeating creation. Explicit reset can release the result after opening; a remount can open the same object while it is retained.

After changing this section’s API or example templates, run `bun run typecheck:note-surfaces` as well as the root typecheck. It checks migrated real author entry points and imports, not just transpiled examples.

<a id="名称与图标细节"></a>
## Names and icons

`name` in `worka-note.json` is the default instance name at creation. Optional `scenarios` describes in one or two sentences who the note helps and when (for example, someone with many tasks who forgets to follow up). The skills library and desktop agent use it to recommend templates. Once an instance is renamed, build, upgrade and rollback do not overwrite its name. For a default icon, prefer extracting an existing identifying SVG. The host collects the icon from icon.path automatically; it need not be repeated in files:

```json
{
  "schemaVersion": 1,
  "name": "Todo",
  "icon": { "type": "svg", "path": "icon.svg", "monochrome": true }
}
```

The SVG must be a file inside the note directory, not a symlink, at most 64 KiB. It must be self-contained, without external fonts, styles or images. `monochrome: true` uses a mask inheriting current text color, appropriate for monochrome icons using `currentColor`; omit it or set false to preserve multiple colors as an image. `{ "type": "emoji", "value": "🌤️" }` is also supported. Old notes without an icon use the default.

The host saves an icon snapshot on successful activation and updates it on version switch and rollback. The note library shows icons without starting views. Source changes require reactivation; installed notes are not automatically overwritten by the template.

`useNote()` provides read-only `metadata`: `name` is the instance name and `icon` is resolved. An SVG `src` is an image data URI, not raw HTML. The SDK also supplies `NoteIcon`:

```tsx
import { NoteIcon, useNote } from '@realiz3r/worka-react';
function View() {
  const { metadata } = useNote<typeof import('./actions')>();
  return <header><NoteIcon icon={metadata.icon} size={18} />{metadata.name}</header>;
}
```

The note chooses whether, where and how large to show its icon or name; the host inserts no title bar or visibility switch. Open views receive instance-name updates. Views built before the upgrade must be rebuilt for the new parameters. Weather and other graphics that vary with state remain view content; the metadata icon represents note identity only.

<a id="数据查询订阅与命令细节"></a>
## Queries, subscriptions and commands

Queries, mutations and actions are named exports; references cannot be called directly. Queries read native collections, configuration, published provider snapshots or per-resource declared local `query` projections only. Mutations own transactions. Actions do external work and enter this note's data boundary via `runQuery` / `runMutation`. See the [authoring guide](../AUTHORING.md#smallest-working-example) for the complete starting path.

`useQuery` returns `data/loading/stale/error/refresh`; `usePagedQuery` manages the current page and bounded cursor history. `QueryState` distinguishes loading, stale data, failure and an empty business result. Lists use static field projections in `db.page`, excluding history, logs and evidence bodies. Database reads in helpers still record dependencies. After collection/config/published-resource reads, the host invalidates queries based on the actual read set. Clocks, raw network and file reads, and third-party SDKs are not automatically tracked dependencies and should not be placed in queries.

Providers own centralized access, ingestion and snapshot publication. If a resource explicitly registers `query: {load, subscribe?}`, `ctx.resources.read` can read the current local projection under the original caller and note scope. The host invokes only this local hook; it does not automatically invoke ordinary `load/subscribe/refresh/poll`. A provider can read its already-running local service through a read-only interface, but a query cannot start it; report unavailable if it is not running. Undeclared resources still read only published snapshots and do not connect to the network when missing. Every dependency of a cross-resource local query must also declare `query`. Local database read sets and subscriptions handle invalidation; distinguish read failures from empty business results. See the [provider contract and example](repository-plugins.md#local-resource-queries). Query refresh only revalidates these reads. Use an explicit action for remote ingestion; do not add frontend warmup wrappers, polling, SSE or recovery timers. A query without a presentation subscription does not proactively recompute.

Access mutations and actions via `useNote().mutations` and `useNote().actions`, respectively, and use `useMutation` for UI receipts. Separate business input from `{requestId,signal}` and reuse requestId for the same intent. Collections, configuration, schedules and events commit only after mutation output validation succeeds. External action side effects are outside that transaction; reconcile unknown results instead of blindly resending. Check business constraints such as edit baselines in the mutation; do not overwrite merely because a newer version was read.

The page contract is `{items,revision,next?}` with no default total. An empty page with next must offer continuation; do not claim the full set is empty. Filtering the current page is not full-text search. Complex queries require model or provider support, not silent full-table loading.

<a id="compact-点击契约"></a>
## Compact click contract

On desktop and mobile, unconsumed compact clicks expand the note by default. On mobile (host viewport width ≤768px), the host also hides the card handle and the entire upper-right toolbar; desktop retains the toolbar. A note should not restore a floating toolbar on mobile, add a transparent click overlay or send duplicate expand requests.

Prefer `button`, `a`, form controls or editable areas for business interaction. The host preserves clicks on these elements and their children without replacing default link, input or selection actions. An `onClick` on a plain `div` alone does not mean the browser event was consumed; the host does not inspect React's private event data.

If a custom click on an ordinary element performs its own action, call `event.stopPropagation()` or `event.preventDefault()` **synchronously** in the handler. Consume asynchronous actions before `await`. Use `stopPropagation()` when only host bubbling must stop; do not casually cancel link or form defaults. `event` is the current click, not cancellation of `pointerdown`. Do not indiscriminately block all clicks on the compact root, which removes the default expand entry from empty space.

```tsx
// Prefer semantic controls for business actions; the host does not expand for their clicks.
<button type="button" onClick={() => void refresh()}>Refresh</button>

// For an existing custom click area, consume this click before the async action.
const handleItemClick = async (event: React.MouseEvent<HTMLElement>) => {
  event.stopPropagation();
  await openItem();
};
```

At delivery, verify desktop and mobile dimensions separately: clicking compact whitespace or ordinary text expands exactly once; buttons, links, inputs and custom clicks perform only their own action without expanding; vertical scrolling and desktop drag do not accidentally expand; and desktop toolbar actions remain usable. If browser verification is unavailable, say so; a build does not replace click acceptance.

<a id="状态与数据库细节"></a>
## State and database

Use only native collections for business persistence. Collection schemas define business fields; system IDs are supplied separately. The host binds `db.get/page/insert/put/patch/delete` to the current note and execution transaction. `db.page` accepts only an object argument and supports scalar equality where, single-field orderBy and top-level select. See the [authoring guide data section](../AUTHORING.md#data) for the full signature, schema derivation and budgets. There is no store, state-array, db.write/list or generated state.summary bypass.

Configuration is a separate record with an object schema. `read()` returns a read-only value; `update(partial)` performs a top-level merge inside a mutation. Use explicit host-managed capabilities for deletion, reset or external credentials; do not pass a function as a config patch. Ordinary row updates do not invoke arbitrary side-effect functions.

Reads and writes occur in a host transaction session. The host handles concurrency checks for read-then-write mutations, output validation, data commit, durable task/event enqueueing and receipts. Exceptions do not commit that business write. Do not bypass these rules with direct action database writes. A local database cannot roll back external side effects.

<a id="后台能力细节"></a>
## Background capabilities

Background work uses the same named mutations/actions, with no separate background/reconcile handler. `note.triggers` declares targets for install, interval and event. A mutation's scheduler.runAfter/runAt enqueues in the same transaction as data; do not store background work in module scope, React effects or Promise closures. Install identity is noteId+triggerId; upgrades do not reinstall. Change the ID explicitly only when reinitialization is required.

An interval turn includes directly submitted managed tasks and completion operations. Unknown results pause new turns while read-only reconciliation may continue. Cross-note derived events and actions are separate durable intents retaining cause and billing relationships. Events use source locator and event name, passing payload directly to the target function. A provider source requires authorized durable event ingestion; arbitrary resources cannot be turned into watchers. Resource requirements do not keep idle note processes alive.

```ts
import { agentCompletionInput } from '@realiz3r/worka-runtime';
export const completed = note.mutation({ input: agentCompletionInput }, async (ctx, input) => {
  await ctx.db.put('results', input.taskId, { result: input.result });
});
export const inspect = note.action({}, async ctx => {
  await ctx.jobs.runAgent({ prompt: 'Inspect the current project and report the result' }, { onComplete: completed });
});
export const triggers = note.triggers([
  { id: 'inspect-periodically', on: { type: 'interval', everyMs: 60_000 }, run: inspect },
]);
```

The example requires a results collection and corresponding business schema in the model. The host saves the task/version/completion-reference relationship before releasing the original worker; a returned task ref is not completion evidence. Reconcile managed tasks with `ctx.jobs.result(taskId)`: `result` is the agent run fact, while `outcome` appears only after the completion operation settles. To save a failure reason before rejecting business completion, call a mutation from an action and then throw `OperationRejectedError`. Ordinary transport exceptions remain unknown and do not authorize replay.

An action invoked by a schedule may return `{ managedTaskId: task.id }`. The host waits for the managed task and completion operation before settling and recovers through the original action receipt. Do not put a business requestId or task.id in `runId`. `ctx.host.agent.result(runId)` is only for read-only reconciliation of an existing native run. Providers or bounded task systems own long connections, connectors and continuously running processes; they still count toward resource budgets.

Update notifications under a stable business key; do not write a new timestamp to simulate a change when nothing changed. Use host previews capabilities and show ready only when actual state reaches ready. Queries display published resource snapshots only and do not start, wait for or perform other external operations.

<a id="试跑与回放"></a>
### Dry runs and replay

The same action may run as a dry run or replay; its code need not branch to behave correctly:

- **Dry run** (`ctx.caller.dryRun` or `dryRun: true` on `action.invoke`): SDK state updates are checked along the host dry-run path without committing real state. Notifications, schedules, subprocesses, previews, agent runs and external writes throw a dry-run-does-not-execute error. The run ends at that step and the result is shown honestly.
- **Replay** (a disposable `scripts/replay.ts` copy): writes to the copy's own data work normally; subprocesses, previews, agent runs and external-system writes are rejected.

`ctx.replay` is `true` in both cases. When it is true, plugins calling external services must read only and must not write. Actions should not swallow those errors; let the run record show where execution stopped.

<a id="代码与恢复"></a>
## Code and recovery

Author directories can use ordinary third-party npm dependencies. Each activation copies source to an isolated build directory, installs dependencies and generates frontend assets and a Node ESM backend; identical dependencies reuse the resolved lockfile. A failed candidate retains the existing activation record. An old version can continue only if compatible with the current host; host-upgrade compatibility must be checked separately. Replacing running code manages old listeners and in-flight actions but does not undo file changes that already happened.

`note.pause` pauses follow-up work and disables background bindings; check or stop already-started executions separately. `note.resume` restores background bindings and schedules paused by the note. `note.archive` also stops the note's triggers, requests cancellation of its runs and releases the code process. `note.restore` restores bindings and schedules paused by archive/note; missed schedules are calculated from now, not replayed. Schedules manually paused through `schedule.upsert` with `status: "paused"` stay paused until separately set to `status: "active"` through `schedule.upsert`. Collapsing does not delete material; read-only library viewing does not resume tasks.

After restart, listeners are rebuilt and native executions reconciled. Arbitrary function call stacks cannot resume. An execution without reliable completion evidence shows “needs reconciliation” and is not automatically repeated. Continue business work based on actual files, runId and state.

Ordinary recovery does not redeliver a schedule awaiting reconciliation. Only a safe `reconcile` action may call `schedule.retry {scheduleId}` after checking the original runId, durable dispatch and external effects and confirming schedule state `ambiguous`. It reschedules that schedule only; it is not a general agent/action or external-side-effect retry and does not replace business deduplication.

<a id="便笺性能"></a>
## Note performance

Notes often share the canvas with several widgets. Aim for timely opening, smooth scroll and input, and no pointless idle work or requests; do not impose an optimization framework on every note.

- **Pay for the scope used.** A compact summary need not preload every detail. Load and render heavy Markdown, maps and charts on demand. Dynamic import reduces initial download only if the build actually splits the asset; network records can confirm it.
- **Limit change to relevant content.** Loading indicators, read times and host layout changes should not reparse unchanged text or rebuild charts. Stable data and callbacks and component boundaries reduce repetition; use memo, caches and virtual lists when beneficial. Cache versioning and invalidation must match business needs; do not trade correctness for speed with stale content.
- **Bound work tied to page size.** Segment, paginate or virtualize long lists and large documents as appropriate. Do not unconditionally recompute everything on each append. Subscriptions and observers need cleanup boundaries; mounting a view should not create duplicate polling. Existing background tasks still follow host lifecycle.
- **Base delivery on actual pages.** Observe opening, scrolling, switching and rereading with representative data; look for repeated requests, long tasks and unnecessary DOM updates. Compare the same scenario before and after optimization, not only empty data, a passing build or impressions. State limits when actual verification is unavailable. Simple components do not each require a full performance audit.

The reference note separates body and loading state and loads Mermaid by visibility. It is a reusable example, not a required pattern for every note.

<a id="小组件内容与尺寸"></a>
## Widget content and dimensions

The canvas and expanded surface display your React view directly. On desktop, compact retains a drag bar and the expanded toolbar floats vertically to the right without using top height. Narrow expanded views retain a top toolbar; at phone widths (≤480px) it becomes a menu button beside the input, and the system back gesture closes expanded view. Both use the default click-to-expand behavior above. Do not design another shell for view type, code version or readiness. The component chooses whether it needs a business title and implements content with shared shadcn/Radix UI and Tailwind utilities. Design compact and expanded separately using mode, rather than truncating a long report into a thumbnail.

<a id="实时布局约束"></a>
## Live layout constraints

`useNote()` returns actual available `layout.width` and `layout.maxHeight`, the fixed content region's available height in the current viewport (CSS px). They update with window changes, not content. Use width:100%, box-sizing:border-box and min-width:0 on the root; height:100dvh or layout.maxHeight can fill the fixed region. Compact shows a bounded summary; truncate overflow and expand for details rather than relying on internal scrolling for necessary actions. Expanded content scrolls in the iframe or an explicit inner region; avoid double scrollbars. CSS can also use var(--widget-max-height). The host does not receive content-height notifications.

Scroll expanded long content in the iframe document or an explicit inner region. Limit compact summary rows and do not hide key actions behind scrolling. Wide tables use local overflow-x:auto; do not widen the root or cross it with negative margins. Allow toolbar wrapping and column reordering in narrow windows. Do not hide inaccessible content with overflow-x:hidden.

<a id="透明-compact-外壳"></a>
## Transparent compact surface

For irregular outlines, tilted paper cards or transparent margins, a defineNoteView view declares `compactSurface: "transparent"` to turn off host background and shadow during compact display; `"card"` is the default. Older views without defineNoteView can still call `setCompactSurface("transparent")` through `useNote().host` after compact mounts. This belongs only to the current compact view, does not affect other notes or expanded mode, and resets to default on view-version switch.

```tsx
// defineNoteView (recommended): declarative, without an effect
export default defineNoteView({ compact: () => import('./compact'), expanded: () => import('./expanded'), compactSurface: 'transparent' });

// Older form (still supported):
const { host: workbench, mode } = useNote<typeof import('./actions')>();
useEffect(() => {
  if (mode === "compact") void workbench.setCompactSurface("transparent").catch(console.error);
}, [mode, workbench]);
```

The document itself should remain transparent. Reserve iframe margins for rotation and shadow or they will be clipped. The iframe remains a rectangular interactive region and does not provide per-pixel click-through. In a transparent container's `onClick`, call `stopPropagation()` only for `event.target === event.currentTarget` to avoid expanding on transparent corners. Preserve paper clicks for expansion and the actions of inputs and buttons.

<a id="一次性推理"></a>
## One-shot inference

Submit tool-free tasks such as classification and summaries with `ctx.jobs.infer({ prompt }, { onComplete })`; this creates no session. Submit tasks needing tools with `ctx.jobs.runAgent` and handle results through a registered completion operation. Use `ctx.jobs.result(taskId)` for read-only reconciliation. Do not wait for models or retain long-lived Promises in the note worker, or bypass task ownership with host.agent.run/infer/followup.

<a id="便笺-skill-与公共类型"></a>
## Note Skills and public types

Optional `SKILL.md` uses YAML `name` and `description`; its body describes both how the note runs and how external callers use it. Find the current native skill name through `skills.list`, then load it with the host skill tool. Alternatively read guidance or declarations with `note.contract.read({noteId,path?,offset?,limit?})`. Instances sharing a name use distinct host skill names. Loading another note's guide does not change session ownership.

`note.describe({noteId})` returns note identity, current codeVersion, optional purpose and a capabilities catalog containing names, purposes, bounded top-level input/output summaries, object metadata and read entries. Summaries are not complete validators; do not guess nested fields, enums or other constraints from them. Read only the capability you intend to call, for example for the label note above:

```json
{"method":"note.describe","input":{"noteId":"label-note"}}
```

After selecting an actually returned capability, call its read entry:

```json
{"method":"note.interface","input":{"noteId":"label-note","kind":"actions","name":"saveLabel"}}
```

Details return just one `capability`, including full inputSchema/outputSchema, plus note identity and version; they do not include the catalog, documents or health. After checking, call under existing authorization:

```json
{"method":"action.invoke","input":{"noteId":"label-note","action":"saveLabel","input":{"text":"Todo"},"requestId":"label-save-intent-1"}}
```

These IDs illustrate structure. Use the discovered noteId and a stable requestId for the current intent. For queries or events use kinds queries/events; an event's outputSchema describes its payload. `note.interface` in the owning note conversation can read that note's private definitions. A connection conversation can discover public capabilities of non-member notes on the current desktop; those public interfaces define same-desktop call boundaries. Private interfaces are not exposed to connections.

Runtime structure and purpose come from `note.action` / `note.query` / `note.event`. Put additional field semantics in standalone JSDoc lines immediately next to the declaration. Use `NoteState<typeof note>` or `z.infer<typeof schema>` for durable types rather than maintaining handwritten copies. The build generates `references/api.d.ts` and referenced declaration files; link them relatively from the guide. Documentation generation does not import or execute note code. `.d.ts` aids reading; executable schemas perform runtime validation. Use unknown for dynamic remote fields only where constraints truly cannot be expressed, and explain discovery in the guide. Do not maintain a second parameter structure in Markdown or JSON.

Publication automatically collects `SKILL.md`, its local Markdown references and type dependencies. Add only material that static analysis cannot discover or extra files to `worka-note.json.files`. The guide links only to Markdown and generated type declarations inside the note; never embed credentials, current business content or fixed instance IDs. The host supplies instance identity at load. Guides and declarations publish with the code version; author drafts do not take effect externally in advance. Missing guide/type documentation or generation failure alone does not block activation; reads report the missing files. Missing or invalid executable capability definitions do block activation; do not treat an old contract as a new interface.

<a id="首次使用与空数据"></a>
## First use and empty data

Use the [first-use contract](note-first-use.md) for implementation and acceptance of external data and local resources. This section describes existing presentation and readiness interfaces.

For a new or changed integration path, check first use in an installation without personal configuration or history. Worka presents first-use compact state, expanded entry and conversation consistently outside the business interface. Notes implement their normal business UI; simple local notes need no extra initialization.

- `worka-note.json.onboarding` can declare `{title, description, steps: string[]}` for store preview and as material for the initialization agent. The host's Get started no longer presents it to users as operation steps. Include publishable general requirements only, not personal paths, accounts or credentials.
- Worka handles first use outside the business iframe. `worka-note.json.prerequisites` lists provider status resources requiring preparation. A note with offline content can set `optional: true` on an explicit connection request and continue local use while waiting. It declares no setup callback or execution sequence. Ordinary agents can call existing actions and queries even before UI mount.
- `defineNoteView` provides local configuration checks, so notes need no extra first-use UI layer. `configurationInView` is only for optional settings actually managed by the business view; it does not bypass host-declared required connections.
- Host `readiness` provides missing configuration/capabilities, note/desktop pause, initialization conversation and provider verification facts. Complete configuration does not establish authorization or successful synchronization. The owning agent calls `note.initialization.complete` after actual operations pass. The host record is not written to note state or template; no mirrored `onboardingDone` marker is added.
- `EmptyState` (formerly `NoteGuidance`) provides a title, explanation, primary and optional secondary action for confirmed empty results and business error recovery. `useNote().host.openSetup()` opens the host first-use entry for the current note. Initialization reuses an ordinary session; passwords/tokens and host paths are handled within the native Chatbox.
- With an explicit existing connection, `openLinkedNote(key, 'source' | 'target')` navigates only to a unique enabled target; do not guess relations by note name. Configuration should reuse existing entries and native sessions. Provide UI directly for simple frequent actions and agent assistance for complex setup; credentials stay in secure host entry points.
- Distinguish unread, unconfigured, unauthorized, successful empty, no filter matches, failure and stale data. Show an unknown count as “not read” or “—”, not a successful zero. An empty local Todo is not “all complete”. Show pause independently; saving configuration must not automatically unpause or enable delegation.

Choose acceptance by affected behavior: check empty configuration, setup entry and first valid result for integration paths; retries must not repeat side effects; preserve and mark stale data on error; allow setup guidance without the backend; retain pause choices across configuration changes. For UI changes, check actual compact size, expanded view, narrow screens and light/dark themes as applicable. A static build or mock success does not establish real account authorization; report them separately.

Official note builds reject templates missing `onboarding` or with empty steps. Third-party publication can omit this presentation guidance, but executable notes must use ABI 4; ABI 3 is not adapted. `readiness.links` uses real connection and note IDs/names; when sources are missing or multiple, enter settings to choose rather than guessing by title.

<a id="数据界面与生命周期契约"></a>
## Data, interface and lifecycle contracts

The following on-demand reference was consolidated from the old long author guide. For daily work, start with AUTHORING.

<a id="文件与清单"></a>
## Files and manifest

```ts
// model.ts
import { defineNote, z } from '@realiz3r/worka-runtime';
export const Label = z.object({ text: z.string().max(100) });
export const note = defineNote({ collections: { labels: { schema: Label } } });

// actions.ts
import { Label, note } from './model';
export { note } from './model';
export const saveLabel = note.mutation({ input: Label }, (ctx, input) => ctx.db.put('labels', 'main', input));
export const label = note.query({ description: 'Read the label, returning an empty label when missing', output: Label },
  async ctx => ({ text: (await ctx.db.get('labels', 'main'))?.text ?? '' }));
```

- Handler signatures are `(ctx, input)`; registered capabilities are references that cannot be called directly. Put shared business logic in ordinary helpers; actions invoke references through runQuery/runMutation.
- Use explicit Zod schemas for input/output and infer TypeScript types. Runtime input and output are parsed once each. Omitted input accepts only an empty object; omitted output accepts only undefined and sends null. JSON Schema provides the discoverable contract; describe business semantics it cannot express. A mutation does not commit on output-validation failure; an action output failure still requires reconciling possible external effects.
- Custom `note.query` is public by default; public capabilities require a description of business meaning and actual scope. Actions and events default to private; use `visibility: 'public'` when connections need them. Public means discoverable and callable by same-desktop connections, not a substitute for external-service permissions. Mark queries private only for actual credential, unauthorized-resource or internal-presentation needs and explain why; do not broadly prohibit agents. Visibility of existing published contracts and standard collection queries does not change automatically.
- Views may reference the backend only as a type: `useNote<typeof import('./actions')>()`. Do not import handlers at runtime.

`worka-note.json` covers publication: `name` (default instance name), `icon`, `scenarios` (one or two sentences on who and when, used for skills-library recommendations), and `onboarding`. The host collects entries, code/type imports, static assets and guide references automatically; new local imports do not require manual `files` maintenance. Add only dynamically read files that cannot be statically discovered or extra material to `files`, retaining existing explicit entries. Review the final publication manifest and contents before sharing. Data schemas, defaults and update rules belong in `defineNote` in `model.ts`, not duplicated JSON. Do not use real state, machine paths, accounts or credentials as defaults.

Icons use `{ "type": "svg", "path": "icon.svg", "monochrome": true }` (a file in the directory, at most 64 KiB, with no external resources; `monochrome` inherits text color) or `{ "type": "emoji", "value": "🌤️" }`. A view uses `useNote().metadata` and SDK `NoteIcon` to show name and icon; the host adds no title bar.

<a id="数据"></a>
## Data


The [authoring guide data section](../AUTHORING.md#data) is the source for the data API. Lists use native collection `db.page`; explicitly named queries return the fixed page contract. Field constants supply both database select and pageSchema, with id included automatically and no chained query builder. Read full details by id; do not fabricate empty values for unread fields.

For editing, use a query draftSource and `useMutation(mutations.save, { draft: ... })`; use actions for external work. Omitted input means no arguments; omitted output permits no business return value and sends null on the wire. Schemas can be reused; arbitrary TypeScript does not generate runtime validators.

Configuration read returns a Partial value; update(partial) merges inside a mutation. Ordinary business content belongs in collections. Standard pages do not compute total; current-page data and cursor history are bounded.

<a id="界面"></a>
## Interface

Follow [note UI](../skills/workbench/references/note-ui.md); explicit user requirements and taste preferences take precedence. The framework facts below supplement it:

- **Size:** compact defaults to 300×210 and expanded to 1040×900, both fixed height. Content does not grow the host. Change dimensions with `{"method":"note.updateLayout","input":{"noteId":"…","height":300}}`, passing only changed fields; CSS alone does not change host size.
- **Mode changes do not rebuild the iframe:** for on-demand loading, default-export `defineNoteView({ compact: () => import('./compact'), expanded: () => import('./expanded') })`. Details import and mount only on first expansion; collapse retains opened state/DOM and pauses presentation queries and Effects. Drafts and accepted saves remain owned by the note lifecycle. Branch-local React state is not shared automatically; pass selection through existing focus/shared context. Additional defineNoteView options: `prerequisites` (gating enabled by default; pass `{ configurationInView: true }` for a built-in configuration UI, or `false` to disable) and `compactSurface: 'transparent' | 'card'` (declarative replacement for a manual `setCompactSurface` effect).
- **ABI 4 views use queries only:** there is no `useNote().state` or `state: 'legacy'`. Manually update and rebuild old bundles; there is no ABI 3 adapter, and compatibility options cannot hide data-model differences.
- **Managed embedding:** `<ManagedEmbed embedKey="stable-key" target={previewUrl} title="Preview" />` reuses host preview-target authorization and obtains capacity before creating an iframe. Hidden embeds remain resident and count toward the limit. Content that cannot reliably recover is not automatically cleared; at capacity, show waiting/retry. Do not automatically restore every instance from historical keys.
- **Focus requests:** when the host navigates to an item, read `useNote().focus` and depend on `focusRequestId` in the effect. When a filter or archive hides the target, clear the filter, scroll and mark it.
- **Record links:** edit structured declarations with `connection.update({id, revision, change: {links: [{source: {noteId, recordId}, target: {noteId, recordId}, label}]}})`. The host validates member endpoints and atomically publishes the connection and its read-only projection. Omitting `links` preserves the existing publication; `links: []` removes only this connection’s declarations. Multiple connections may declare the same relationship; removing one source preserves the others. Activation never parses or executes `connection.ts` to find metadata, and existing projections remain readable. The SDK’s old `links` field/export remains readable for compatibility, but changes to that field do not publish navigation. Structured links import/export in the desktop relation with endpoint note IDs rebound to the imported members. Notes read links only: `useLinks(recordId)` subscribes to the current record; `useNote().navigation.open(link.target)` opens the target with its record ID, and the target uses `useLocation()` to respond. An address grants no extra target permissions.

```tsx
import { useEffect } from 'react';
import { useLinks, useLocation, useNote } from '@realiz3r/worka-react';

function RecordCard({ record }: { record: { id: string; title: string } }) {
  const note = useNote<typeof import('./actions')>();
  const { links } = useLinks(record.id);
  return <section className="record-card">
    <h2>{record.title}</h2>
    <div className="record-card__links">
      {links.map(link => <button key={link.id} className="record-link"
        onClick={() => void note.navigation.open(link.target)}>
        <span aria-hidden="true">↗</span>{link.label}
      </button>)}
    </div>
  </section>;
}

function TargetRecordView() {
  const { recordId, requestId } = useLocation();
  useEffect(() => {
    if (!recordId) return;
    document.querySelector(`[data-record-id="${CSS.escape(recordId)}"]`)
      ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [recordId, requestId]);
  return <div data-record-id={recordId}>Current focus: {recordId ?? 'none'}</div>;
}
```

```css
.record-card { padding: 1rem; border: 1px solid #d8dce5; border-radius: 1rem; }
.record-card__links { display: flex; flex-wrap: wrap; gap: .5rem; margin-top: .75rem; }
.record-link { border: 0; border-radius: 999px; padding: .4rem .7rem; color: #283d66; background: #eaf0ff; cursor: pointer; }
.record-link span { margin-right: .4rem; }
```

Each `useLinks(recordId).links` entry also provides `link.interface`, a client for the target note’s existing public interface. Its catalog, documentation, schemas and calls use the same contract as connections:

```ts
const directory = await link.interface.describe(); // Like note.describe: current codeVersion and compact catalog
const detail = await link.interface.read({ kind: 'actions', name: actionName }); // Like note.interface
await link.interface.action({
  name: detail.capability.name,
  input: documentedInput, // Follow the actual method docs; the SDK does not guess the recordId field
  requestId: savedIntentId,
});
const result = await link.interface.query({ name: queryName, input: documentedQueryInput });
```

The SDK does not invent interfaces, infer archive methods, inject `id` / `key` parameters or automatically operate on linked items. Read the actual catalog and method docs and arrange interactions according to their contract. For example, to archive related items too, show confirmation choices and call each target’s public action after user selection. Retain each result and report partial failures; failed or unknown results must not appear as complete success. Cross-note actions have no automatic transaction or rollback guarantee.

`action` requires a stable `requestId`: reuse it for retries of one intent and change it for a new intent. The host reuses the existing call receipt; unknown results only reconcile the receipt, without reexecution. When a link source changes, do not rewrite the old intent through a different connection. Every request rechecks the current relationship, source membership, same-desktop target and current public interface, and pins the authorized target code version. Interface privatization, link revocation and target removal return failures through the Promise; do not swallow them or bypass permissions.

Notes expose no link-writing interface. An ordinary note agent can create a connection draft with existing `connection.create`, then author and activate it under the connection documentation. That is separate from consuming `link.interface`, which cannot directly modify the link projection. `recordId` is an opaque address, not authorization.
- **Host entries:** `useNote().host` provides `openNote(noteId, itemId?)`, `openSession(sessionId)`, `copyText(text)`, `openExternal(url)`, `openSetup()` and `setCompactSurface('transparent' | 'card')` (defineNoteView views prefer declarative `compactSurface`). Use `<a href>` for external links; the host opens clicks in a new tab. Use `openExternal` for code-triggered opens; it accepts http/https only.
- **First use:** `onboarding: { title, description, steps }` in `worka-note.json` appears in store previews and is supplied to the initialization agent as material. defineNoteView gates prerequisites for both branches by default, showing setup guidance when configuration or backend capabilities are missing; a note with its own configuration UI passes `prerequisites: { configurationInView: true }`. Use `EmptyState` for empty states. Distinguish unread, missing configuration, successful empty, failed and stale data; show unknown counts as “—”, not a successful 0.

<a id="后台"></a>
## Background

See [background capabilities](#后台能力细节) for the model for background and long-running work. Query/mutation/action responsibilities do not change by entry point: triggers, scheduler and task completion callbacks store function references, and execution uses the same validation, authorization, transaction and receipt entry. Do not blindly resend an external action with an unknown result by changing requestId or restarting the worker.

The host owns long connections, persistent processes and event ingestion. There is no resident setup, background or automatic collection/resource side-effect listener. Explicit events deliver business facts; resource snapshots support presentation dependencies.

<a id="激活与恢复"></a>
## Activation and recovery

<a id="工具查询验收"></a>
### Tool query acceptance

The host enforces the same-desktop boundary before invoking a provider. Same-desktop agents can discover and call declared actions and queries and manage note configuration, models, files, private DB, source and lifecycle through standard tools. Caller identity remains Agent. Visibility describes the preferred interface. Providers need no controller check of their own; external effects go through the host’s single outbound gate. Do not add blanket rules requiring a click, requiring a connection or prohibiting all native tools. Task sessions and automatic connections retain their actual task scopes. Temporary cross-note operations use host authorization; sustained automatic collaboration uses a connection.

When creating or extending a note, choose verification according to user requirements and affected data/call boundaries, using the owning agent's real tool entry. For connections, use the coordination entry to check public interfaces, subscriptions and receipts. An existing stable ID can be read directly without rediscovery.

1. **Discover objects:** when locating one among several without knowing its ID, a public list or search must find its stable ID by the user's name. Lists include only currently accessible scope. Connected objects with no new event or handling record must still be visible. A single-object note may offer a detail query without an ID.
2. **Read details:** use the query-returned ID to read current body, state and revision, not UI cache, event logs or screenshots. Business projections of external resources and private DBs also need queries; they cannot exist only in React or outside general state.
3. **Confirm access:** queries distinguish unconfigured, unauthorized, paused, read failure, successful empty and existing data. Automatic-processing switches do not substitute for read health or object connection status.
4. **Read back actions:** after the user-requested action, verify its actual result with the same query. Providers enforce necessary business restrictions; document real prerequisites without banning an authorized capability merely because its caller is an agent.

For changes to object discovery or detail reads, add behavioral regression coverage including connected objects without new events. Typechecks, builds and screenshots establish only their own checks. Report the actual verified path, result and limits; a partial pass does not establish overall usability. Explain the basis and authorized alternative for each private exception; “UI-only” is not a reason.

`code.save` saves, builds and previews a candidate; it never activates. Pass the previously read `sourceVersion` to reject stale source, inspect the images and blockers, then call `code.activate` with the exact `candidateVersion`.

After direct author-directory edits, `code.activate` copies the latest draft to an isolated directory, installs dependencies and builds frontend and backend; repeated calls for one note share a build. Dependency installation is limited to 5 minutes, each compile command to 2 minutes, and backend initialization to 30 seconds. Inspect `code.get` `progress`; `code.cancel` cancels only the build. Failure retains the previous active version. After activation, return to the UI and check desktop and phone compact/expanded screenshots and the issue list; `note.preview` can be rerun.

`note.pause` stops follow-up work and background bindings; `note.archive` also stops owned triggers and runs. `resume` / `restore` restore them without replaying missed schedules. Executions without reliable completion evidence after restart show “needs reconciliation” and are not automatically redone. Use `schedule.retry` for a confirmed failure or an outcome that remains ambiguous after reconciliation. Subsequent clock occurrences can run independently where no note-action fence applies.

<a id="跨便笺协作"></a>
## Cross-note collaboration

A connection contains the user agreement, members' public tools, event subscriptions, automatic-work switch, durable native session and ordinary working directory.

`note.describe` supplies public capabilities. `connection.create({nodeIds,name,goal,constraints?,subscriptions?})` saves the agreement; subscriptions is an array of `{noteId,events,boundEvents?}`. `connection.update({id,revision,change})` changes agreement, members, subscriptions and enabled state; `connection.open({id})` opens the native session. Same-desktop public interfaces are directly callable; membership alone does not subscribe to events.

<a id="连线目标与判断-1"></a>
### Connection goals and judgment

goal and constraints are the user's agreed goals, division of work, trigger scope and limits. Connections coordinate across notes; business tasks, execution sessions and artifacts belong to the responsible note for traceability. Agents choose methods. Repeated work can become scripts or Skills; ordinary file edits are used directly without a publication or trial-run gate.

A source note defines and publishes events in its `events` object:

```ts
export const events = {
  changed: note.event({ visibility: 'public', name: 'issues.changed', description: 'Issue content or status changed',
    payload: z.object({ itemId: z.string(), revision: z.string(), summary: z.string() }),
    objectRef: '/itemId', objectLabel: '/summary', revision: '/revision' }),
};
await events.changed.publish(ctx, { itemId, revision, summary }, { key: stableEventKey });
```

A publication receipt means the event was registered. `note.describe` and `call` provide current public interface tools; the host supplies session identity, node version and call ID. Reconcile unknown results with the same requestId. `connection.event({eventId,path?})` reads the original event; native tools handle questions and files. bindingLink stores object references, read by a member note's `bindings` query. The responsible note supplies business progress; native conversations and history remain traceable. See [task routing](task-routing.md).

**The note's own SKILL.md** (optional): provide YAML `name` and `description`, and explain operation and external calls in the body. The build generates `references/api.d.ts` from schemas; link it relatively instead of maintaining parameter structures in Markdown. Put field semantics in JSDoc adjacent to declarations. The guide and statically referenced type sources are collected automatically; list only material that cannot be discovered in `files`.

<a id="性能"></a>
## Performance

Many notes often share the canvas: open promptly, scroll smoothly and avoid idle work. Compact does not preload details; load Markdown, maps and charts on demand. Loading indicators or layout changes should not reparse content or rebuild charts. Paginate or virtualize long lists. Inspect representative data and compare the same scenario, not only empty data or a successful build.

<a id="常见坑"></a>
## Common pitfalls

- **Background action failures must throw**, not return an empty result. The scheduler checks normal return; `{total: 0}` is recorded as success and can overwrite prior data with empty data. Preserve old state and record the reason when fetching fails.
- **`ctx.host.subprocess` `spawn` does not expose output** and suits persistent processes only. Use `exec` for a result: it returns `{exitCode, stdout, stderr, timedOut, truncated}` and does not reject on nonzero exit, so check and throw yourself. Do not bypass host constraints with `node:child_process`.
- **Do not inline Python/Shell into TS template strings:** `\n`, `\\` and `${}` are interpreted by JS first. Builds output only `actions.mjs`; adjacent scripts depend on build layout. Use Node when possible.
- **View iframes lack popup and top-level navigation permission:** `window.open` does not work and direct navigation replaces the note. Use `<a href>` or `host.openExternal`.
- **Use the fixed height:** do not measure natural height or send resize. Loading placeholders and content share one container and fill its background.
- **Verify your verification method:** searching only for `button` misses `span`; reading immediately after a state change can return the previous render. Distinguish “not seen” from “does not exist”.

After changing API examples or templates, choose minimal verification for the affected content: check current SDK/RPC contracts, documentation links and release manifests, and compile or run executable examples. `bun run typecheck:note-surfaces` checks only `templates/feature-progress/feature-create.tsx` included by `tsconfig.note-surfaces.json`; it does not validate Markdown examples or all templates. A pass does not verify all author guidance.

Managed note attachments accept up to 20 MiB per file. Use `NOTE_FILE_MAX_BYTES` from the runtime for local validation; the SDK, RPC admission and HTTP/WebSocket request capacity use the same limit (including base64 overhead). The Todo note accepts at most 20 files per task.
