# Worka's maintained Session Controller derivative

Upstream source and its MIT license are preserved. `upstream-sha256.json` is the immutable upstream baseline, not a checksum of this edited tree. Source provenance and synchronization instructions are in README.md and the upstream receipt.

Bounded history reads classify persistence I/O failures separately from known
corrupt-session and projection-validation failures. A failed read remains local
to its requested Session; the catalog and other Session reads continue normally.

`openHistorySource` accepts an optional usage-window start. A disk cut whose
trusted `maxEventTime` is strictly earlier validates its captured revision with
a zero-length physical read and omits projection restoration. The returned
source retains its header, inheritance boundary, physical count and recovery
cursor so Worka can preserve receipts, coverage gaps and idle-session counts.
Live sources do not expose this bound. Missing/invalid bounds, exact-boundary
events, mixed-window logs and all-history reads keep ordinary restoration and
paging; no UI history endpoint changes its behavior.

## Conversation model routing

The host-only `registerConversationRouting` hook routes the existing model menu and `/model` command through the conversation owner. Prompt admission and model selection share a per-session serial lane, including host-generated prompts through `admitConversationPrompt`. No Remote method is added; the existing prompt acknowledgement has the optional routed receipt described below.

Home continuation can route a prompt before native admission. Its existing prompt acknowledgement optionally reports the accepting successor and admitted attachment refs. The original composer's pending echo retires from this durable routed receipt instead of waiting for an event in the old Session. The original Session still authorizes uploaded-file receipts; after the target queue is flushed, the original staging pins retire. Same-request retries return the target's existing message refs without another queue insertion. The build extends only the prompt result codecs in the pinned generated modules; request codecs and the upstream baseline remain unchanged.

`continueSession` creates an idempotent, fixed destination with the chosen preset and the exact fork history. A child-owned preset selection prevents inherited preset events from changing the backend after cold recovery. The caller must hold the source quiescent and persist the handoff before exposing the destination. Worka replaces only the destination's model-visible surface, preserving append-origin history for readers; see `docs/session-model-switch.md`.

## Local policy change

`Config.historyActivation` accepts `activate` or `observe`. The controller's own default is `activate`, preserving upstream behavior. Worka's replacement-entry assembly explicitly opts into `observe`.

The activation behavior change is the condition admitting promotion of a cold ordinary Session after the first snapshot. In observe mode the controller neither retains an extra promotion observation nor starts an Agent for this purpose. It continues executing the official follow loop: session creation, durable append events, assistant-stream buffering, cursor checks, child-address validation and cancellation are not wrapped, paused or reimplemented.

Observe mode also releases its complete source observation before yielding the immutable page snapshot. It clears the lease reference and does not keep a separate full event-array local during the follow loop, allowing the existing prepared-session LRU to evict entries while viewers stay open. Snapshot/page events remain immutable references; this does not add an expensive full-history clone. Activate mode preserves the original retain/promote order. JSONL and query caches still exist, so this is not a total retained-memory bound.

Explicit commands such as prompt, rename and model selection retain their official Agent-resolution behavior. Existing live Agents are never disposed just because a history viewer closes. Viewing a cold pending conversation does not itself resume work; explicit commands and the normal task owners remain responsible for execution.

## Limits and verification

This first change prevents history viewing from creating an execution owner. It does not make JSONL decoding or SessionQuery.observeSession window-bounded. Those remain a separate query/persistence change and must not be advertised as solved here.

Required conformance covers snapshot/page equivalence, default activation, observe-without-promotion, writes to an attached Session without an Agent, later explicit activation and dense event sequence, live assistant streams and reconnects, pending work, multiple readers, cancellation, teardown and subagent addressing. Packaging must retain the official module/Remote identity with exactly one installed service owner; the replacement is a normal disabled-old/insert-new plugin assembly, not runtime monkeypatching.

When updating upstream, compare new source to the recorded baseline, reapply the maintained policy and ownership edits, regenerate the packaged derivative, and run conformance against that same upstream version. Never replace the baseline hashes with edited-file hashes to hide divergence.

## Retained snapshot ownership

Each accepted assistant-stream frame invalidates the cached reconnect baseline. Previously returned immutable snapshots remain valid for their readers, while the accumulator stops retaining obsolete reply text after an end, a gap, or a replacement attempt. Repeated reads without a new frame still share one snapshot.

The client ingests list and addition projection hints into the existing per-session projection store, then retains only metadata in the session catalog and in-flight mutation replay. Whole projection values continue to merge by the original cached/sequenced rules. A later empty inbox or replacement plan therefore releases the old value instead of retaining it in catalog and render rows.

## Image authorization before assistant settlement

`session/attachment` still prefers image references in the durable Session log. It also accepts completed image blocks from that Session's current, gap-free assistant attempt, because the browser renders live chunks before the loop commits its final `assistant/message`. The history controller's existing assistant-stream map is the only live buffer; each entry now retains its exact Agent owner. Reads require both the current Agent registry entry and attached Session object to match. Foreign Sessions, replaced Agents or attempts, frame gaps, malformed indexes, stream end, Session detach and controller teardown cannot grant live image access.

A live read captures its attempt and owner identity across the asynchronous attachment-store read. If that authority expires before bytes return, the same image must now be referenced by the Session's durable log; settlement followed by idle detach may read that log cold. An abandoned or unpersisted attempt cannot preserve access. This adds no Remote endpoint, wire field, independent stream map, attachment copy or model request. The existing follow transport is unchanged.

Focused tests exercise real AgentLoop image chunks and generated Gateway attachment reads before settlement, durable reads afterward, foreign Session rejection, lifetime invalidation, stale Agent notifications, durable-reference priority, and storage reads racing end/detach with and without durable settlement. Reconnect baseline retention remains covered separately. Real browser streaming acceptance and packaged loading are separate checks.

## Build and assembly differences

The private derivative manifest uses the exact published dependency declarations from `upstream/npm-package.json`, rather than upstream monorepo workspace references. Development scripts, publication settings and source wildcard exports are removed; `workaUpstream` records its origin. No independent npm publication is required.

Before copying any generated Remote artifacts, the build verifies all 81 files of the installed official distribution against the pinned inventory. The browser client is regenerated from maintained source with the original Cordis, Gateway client and client-store module identities external. The catalog, prepared-session acquisition and live stream settlement client sources are maintained locally; other client and wire-schema edits fail the build. Remote codecs and public client declarations remain byte-for-byte upstream because their contracts are unchanged. Host JavaScript and host declarations are regenerated from maintained source. All host package imports remain external so Cordis and DSH service identities are shared.

The canonical package name and Remote protocol remain unchanged. The stock Typert loader skips file-backed entries, so the Include loader registers the verified generated host contribution through public `ctx.typert.register`, with disposal tied to its own lifetime. Real Node/Cordis loader tests verify all 19 session methods, exactly one controller, preserved original configuration and complete teardown.

The independent host TypeScript configuration resolves Zod declarations to the root version, 4.6.1. The built artifact also resolves 4.6.1 at runtime, while the installed query/projection packages retain 4.6.5. This is not runtime version unification. Conformance exercises accepted and rejected values across the actual query, projection and controller boundaries. Repeat those checks on any upstream/dependency update.

## Controller-owned Agent idle release

Worka's loader enables `idleAgentTimeoutMs: 30000`; the derivative's own default is `0`, preserving upstream lifetime. The controller retains the official `AgentHandle` from create, resume and fork. It never disposes foreign-owned Agents or uses visibility/history-reader closure as an execution signal.

A candidate must have no command/host borrow, pending inbox, open turn, active or continued user question, live owned child, active goal (whose automatic continuation authority is process-local), pending/published persistent terminal, or activity reported by the existing `workspace/session-activity` providers (including managed jobs and schedules). The official `runMaintenance` boundary claims true quiescence, since public `idle` also covers active maintenance. Within that boundary the owner checks activity, flushes through `SessionStore.flush`, then rechecks identity and all admission guards without an intervening await before starting the official disposer. Failed or missing durability confirmation preserves the owner. New commands arriving before disposal veto release; commands arriving after it starts await the complete writer/scope teardown before normal deduplicated resume.

The host-only `holdAgent(id)` returns a disposable borrow with `resolve()`. It adds no Remote method and carries no second execution loop. Known Worka asynchronous operations, waits, and model-override subscriptions use that lifetime. Callers must retain the borrow for their whole Agent use and release it afterward. The old bare `resolveAgent`, Typert Agent/Session/context resolvers, and staged-upload resolver have no downstream release contract, so exposing one conservatively pins that Agent for the rest of its lifecycle. Persistent extensions using their own activity or subscriptions must participate in existing activity admission or keep a host borrow; they must not retain a naked registry lookup across asynchronous work. This is intentionally a safe partial reclamation policy, not a claim that every idle Session can be evicted.

Focused acceptance uses real Cordis, AgentLoop and JSONL in disposable synthetic profiles, with an in-process model fixture only. It covers durable release/resume and concurrent resume, active maintenance, pending inbox, managed-activity vetoes, live idle children, flush failure and racing input, unbounded legacy borrowers, approvals, blocking and continued questions, scope-disposal races, forks, and slow prompt admission. History stays observable without reactivating execution; no personal model/profile or installed-package mutation is part of these tests.

The generated Typert Gateway regression exercises the real Host scope/lookup dispatch: ordinary `session.create/prompt/follow/projections/control` calls remain reclaimable; `userQuestions.attachWait/answer` and the legacy `fileReferences.list` demonstrably pin the Agent even after the answer or query settles. This is a documented conservative exception. The direct Host timed-question test proves the question state veto and later release, not reclamation after a browser Remote answer. No Host lookup/context owned-value release contract exists in the pinned API; the similarly named owned-value helper is Client-only.

## Bounded observer history

`historyActivation: observe` now uses the page-native JSONL metadata/range interface instead of `sessionQuery.observeSession` across `page`, `follow`, and `projections`. The browser protocol, event grouping, max-message/turn-window cuts, authorization and follow subscriptions remain unchanged. Reads scan bounded event blocks; live snapshots are bounded slices, and cold snapshots or projection baselines do not prepare execution or retain full-log query observations. A matching browser-only registry extension incrementally restores wire projections from independently persisted wire summaries. Synthetic interrupted-turn closers keep their official deterministic semantics and never become durable checkpoints. The explicit `activate` compatibility policy retains the upstream observation/promotion path.

Goal state is checked through the official projection; PTY state uses the public `terminals.hasOwnerActivity(agent)` seam, including unpublished spawns, on the root/Agent service and the public `agentPresets.serviceFor(agent, "terminals")` isolated preset service. Releasing a persistent shell would lose its cwd/environment even when no foreground tool is active, so any owned terminal vetoes release until explicitly closed. An installed older terminal service without this proof also vetoes release.

Idle release is not conversation removal. During the exact owned Session's sleeping disposer, the controller suppresses `api-session/removed`; the preceding official `agent/disposed` notification still upserts the durable summary with `agentAvailable: false` and `running: false`. The marker spans the complete handle teardown and compares Session object identity, not only the id. Genuine external disposal retains the original removal event. Production browser ClientSessions/SessionManager acceptance checks catalog membership, an open/non-removed composer, repeated wake, input queued during scope disposal, and real external removal.

## Finite SessionId-addressed file candidates

`finite-file-reference-protocol.ts` defines a separate strict `finiteFileReferences/list` Remote descriptor, shared directly with the maintained native reference picker. Its plain `{ sessionId, query }` input has no Agent lookup or context resolver. The generated legacy codecs and `fileReferences/list` remain unchanged.

`finite-file-references.ts` keeps a controller borrow until both the validated, path-only result and the provider's actual drain settle. Caller cancellation ends the UI wait promptly, while accepted work remains joined during service shutdown. Providers must explicitly implement the versioned symbol in `file-reference-lifetime.ts`; unknown providers invoke the same composed legacy service after conservatively exposing the Agent. Invalid lifetimes and drain failures also retain it. Malformed promises are observed without retrying or adopting asynchronous factories.

The opt-in factory must synchronously capture its immutable workspace address, then never use Agent/Session/scoped services asynchronously. Cordis disposes siblings concurrently, so the borrow cannot guarantee child-before-parent whole-host shutdown. The maintained local provider owns and drains its independent filesystem operations. The native loader preserves configuration, leaves custom providers untouched, and refuses to relocate a stock provider across loader groups or isolation/interception boundaries.

Focused tests cover the real Host Gateway, built Client Gateway/reference picker, cancellation, stale refresh, concurrent resume, unknown/broken providers, shutdown drain, selection parity and isolated Node/Cordis loader assembly. They do not claim browser/WebSocket visual end-to-end acceptance. Streams, uploads, questions and the existing reclamation guards are unchanged.

## Read-only opening metadata

The host-only `openingMetadata` capability reads exact indexed opening facts,
without a complete query observation. Live reads use bounded slices. It is not
a Remote method and does not change generated codecs or client declarations.
The Worka adapter prefers this capability while preserving the original
`inspect` path for older hosts. Absence remains distinct from storage failure.

Derived wire-checkpoint writes run independently of a valid first snapshot; the existing cache still owns their
write queue and shutdown drain. Interrupted synthetic suffixes remain excluded
from durable checkpoints. See `docs/conversation-opening.md` in the Worka source.


## Prepared opening without full catalog arrival

The maintained `ClientSessions` has an optional Worka-only
`retainPreparedSession(id, options)` capability for an ordinary identity already
resolved by authenticated Workbench preparation. It uses the existing Session
reference, history transport and scope lifetime. The native workspace takes its
normal reference before the temporary reference is released. The host still
checks existence, archives and permissions on follow. Actual retained ownership
is available immediately in `byId` for native input bindings; no host membership
is added to `ids`, and no Agent is created. The pinned public ISessions declarations and generated Remote
codecs remain unchanged; Worka detects this optional capability structurally.
Explicit child addresses continue through their parent's projection lookup;
callers await its replacement if connection setup supersedes the current read.
Catalog requests receive AbortSignal cancellation on generation replacement and
Client disposal. The runtime list snapshot also preserves the manager's pull
`state` and `error`, so a failed first request is observable while arrival remains
pending. Catalog waiters can report that original failure immediately instead
of manufacturing a ten-second timeout. These optional runtime fields do not
change pinned public declarations or Remote codecs.


## Session-local model selection for host runs

The host-only `selectModelForRun` delegates to the same native selection owner as the UI command, with global-default persistence disabled. Worka no longer installs one-shot prompt/request routing overrides. Native pending selection, assembly, durable headers and failure handling therefore keep one route, including the host’s existing retry path. This adds no Remote method, model fallback or retry policy.

Session selection resolves the exact provider and model through the LLM adapter without requiring the model to appear in the discovery catalog. The adapter still validates request controls; the catalog supplies suggestions, not a routing requirement.

## Independent tool messages during a live response

A tool-only assistant envelope with an empty stream may be appended independently while an AgentLoop assistant stream is live. Publish that envelope immediately rather than holding it as the stream settlement, and preserve normal retirement if its sequence is later named as the actual settlement. This prevents independent tool events from remaining stuck in the pending map across turns. Other empty assistant messages and attempts retain the upstream settlement path. This changes no Remote schema. Focused client tests cover interleaved text, independent tool messages, ordinary and interrupted empty settlements, and the next attempt.

Home model preference preparation runs before the conversation serial admission lane so existing model selection/maintenance cannot recursively wait on that lane. The optional host preparation callback may return a successor identity; ordinary admission validation then runs inside the resolved lane. Native prompt routing preserves request identity and delegates original-session upload ownership and durable routed acknowledgment to the existing prompt command. Existing-request repair admissions explicitly skip model preparation.

## DSH 0.2.1-rc.5 compatibility

The active derivative manifest and verified official distribution target
`0.2.1-rc.5`. The original `0.2.1-rc.2` source commit, receipt and baseline hashes
remain unchanged. Comparing every published file with the recorded rc.2
inventory found only `package.json` and documentation in
`lib/types/client/sessions/service.d.ts` changed. Generated JavaScript, Remote
codecs and other declarations are byte-identical. `upstream/npm-package.json`
retains the exact rc.5 published manifest.
