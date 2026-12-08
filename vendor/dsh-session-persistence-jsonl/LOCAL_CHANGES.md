# Local changes from official rc.2

Source: `deepseek-ai/deepseek-harness`, commit
`639ed015397290b3745d163aafe02ffee4aa3f84`, package
`packages/session/session-persistence-jsonl`. All 13 source files were retrieved
from that pinned tree and verified using Git blob SHA-1 and byte length.
`upstream-sha256.json` records the original bytes before these changes;
`upstream-receipt.json` also records the installed official distribution hashes.
This is a maintained source fork, not an edit to installed `node_modules`.

## Changed surface

- `src/index.ts` adds `historyMetadata` and `readHistoryRange`. Existing create,
  open, flush, write leases, full reads and generation publication keep their
  official paths. `src/storage.ts` additionally validates row admission and
  native turn/step coordinates before appending a batch. One old-generation mutable-array assertion is replaced
  with an explicit array copy to satisfy the current TypeScript compiler.
- `src/history-index.ts` and `src/history-worker.ts` implement the new read path.
  The ordinary backend API never pretends that a sliced full restore is bounded.
- History reads have backend-owned cancellation. Disposal aborts and drains
  pending reads/workers. Worker queue admission rechecks the cache after waiting,
  so concurrent viewers do not repeat the same cold build.
- `src/history-build-queue.ts` shares preparation for the same physical path,
  compression, session identity and stat revision. A second viewer joins the
  original build instead of waiting behind an unrelated queued session. Workers
  remain serial. Viewers cancel independently; the final viewer cancels and
  drains an active worker, while an abandoned queued request starts no worker.
  Settled and abandoned entries are removed, and returned metadata is detached.

## Public paging contract

`historyMetadata(id, { signal? })` returns `header`, exact
`inheritedEventCount`, physical `eventCount`, opaque `revision`, and optional
`recoveryEvents`. Recovery is the official deterministic
`interruptedTurnClosers` result, separate from physical events.

Newly built indexes additionally expose optional `maxEventTime`, the maximum
safe, nonnegative integer timestamp across the physical events of that exact
cut. Non-monotonic timestamps are included. An unreliable event time or
recoverable incomplete tail leaves the bound unavailable. The same optional
field is embedded in the existing self-contained snapshot token; reopening an
older token never borrows the current payload's time bound. Existing v8 indexes
and tokens without the field remain readable and use ordinary paging, without
an eager rebuild or source-data migration.

`readHistoryRange(id, { offset, length, revision?, signal? })` returns a detached
page of physical events. Sequence coordinates remain the official logical event
coordinates. It never acquires write ownership, restores a Session, projects a
full message history, or appends synthetic recovery events to the original log.
The controller decides when to overlay the small recovery suffix.

`readHistorySuffix` takes the same revision and row window plus `maxSuffixBytes`.
It checks the indexed byte offsets before reading bodies, then returns the longest
suffix that fits. An oversized final row is returned alone to advance the caller.
Every returned row still goes through the normal digest and sequence checks.

The opaque revision includes snapshot identity and boundary facts, not a retained
old cache generation. Ordinary append-only growth admits an older snapshot;
replacement, shrinking, same-size rewrite, and incompatible tail repair fail
explicitly. Protocol-external mutation of arbitrary early bytes followed by an
append is outside this append-only contract; this is not a tamper-proof store.

## Storage and validation

Each write handle reconstructs turn/step state from its already validated prefix
once, then checks each candidate batch before changing the file. Unregistered
required event types are refused; registered or explicitly ignorable events and
the existing informational extension types keep their established behavior. It advances that
state only after the durable write succeeds. An invalid live batch remains in its
own writer's buffer and its flush fails; other writers continue independently.
This guard checks released V4 row admission and turn/step coordinates, not all
cross-event relationships. Full released relationship validation still runs on
cold reads. The coordinate guard is tested against the installed released reader;
upstream format changes require rechecking that equivalence.

Index workers distinguish storage I/O errors from a validated corrupt artifact;
an I/O failure is not reported as damaged user history.

During cold validation, synchronous row reads reuse one byte buffer. The parser owns the resulting strings. The worker computes plaintext row digests incrementally and only scans for synthetic recovery events if a validated turn is still open.

Current uncompressed logs keep only byte offsets and per-row SHA-256 digests.
Page bodies come directly from the original JSONL, with the official
`decodeSeqRanges` restoring compressed source-event coordinates. No second
plaintext transcript is retained.

Zstd logs keep one disposable canonical JSONL page body plus offsets and per-row
SHA-256 digests. This avoids repeatedly decoding a historical append frame that
may contain an arbitrarily large batch. Checksums are verified only for requested
rows on the warm path, so same-length valid-JSON cache damage cannot silently
change returned events.

Each session has one `.worka-history-v1/latest.json` pointer and one current
payload directory. Uncompressed current logs use 3 files total; zstd and migrated
historical logs use 4. A successful replacement removes the previous directory,
including its metadata; no revision/file-count history accumulates. Construction
may temporarily require an additional payload. Cache schema participates in its
key. All these files may be deleted; the authoritative session generations are
untouched and the next access rebuilds them.

The first access to a current physical revision streams the source, validates
its rows with the official released codec, and runs the official relationship
validator and recovery logic over a disk-backed event view. Only iterator,
entries, at, length and positional lookup are supported; unsupported array
operations fail rather than materializing history. The decoder retains one
incomplete record and one decoded event, not an artifact-sized event array.
Released relationship validation still owns its necessary scalar/reference and
open-lifecycle state; a single large event or large in-flight operation remains
indivisible. This is not a claim of constant memory for arbitrary event shapes.
The validator performs multiple bounded-memory passes, so first indexing costs
more I/O and CPU than an ordinary full read. Changing the physical revision
invalidates the index and requires validation again.

Historical format migration is an explicit exception: the first old-generation
read uses the official necessary cross-session migration, which may temporarily
retain a full migrated graph. That exact result is written incrementally to the
same disposable page format without sending a second full copy to a worker.
The backend immediately evicts its cold-log memo; settled migration preparation
promises are removed by the official path. Subsequent pages and process reopens
seek the derived index. A corpus revision invalidates it when related historical
sources change. Browsing never obtains a write lease or publishes a current
session generation.

## Focused verification

Run after the maintained host build:

- `bun scripts/build-session-history-extensions.ts`
- `bun test vendor/dsh-session-persistence-jsonl/tests/history-index.test.ts`
- `bun test tests/integration/session-history-build-queue.test.ts`
- `tsc --noEmit -p vendor/dsh-session-persistence-jsonl/tsconfig.history.json`
- Optional model-free measurement:
  `bun vendor/dsh-session-persistence-jsonl/tests/history-benchmark.ts`

The 21 focused tests cover real official-written none/zstd artifacts, actual
built service/worker loading, legal turn/step/message sequences, exact seed cut,
interrupted tool recovery, torn rows/frames, checksum and relationship failures,
append/reopen/replacement, per-page bytes, detached aliases, same-size cache
corruption, schema upgrades, bounded file count, v3 migration without publication
or retained full-log memo, concurrent cold opens, and disposal during construction.
No model route, personal profile, or full repository test suite is used.

## Runtime regression corrected before final packaging

The initial implementation passed Bun 1.4.2 but failed three multi-append zstd
assertions under the supported Bun 1.3.11 toolchain. A separate Node 24.19.0 probe
confirmed a real decoding defect: a concatenated-frame `ZstdDecompress` stream
returned only the first body frame. The implementation now structurally locates
and streams each complete frame through its own decoder. This still avoids
buffering a large frame or building an artifact-sized frame array. The cache
schema/token changed to invalidate any earlier incomplete derived index.

After rebuilding, all 21 focused tests / 107 assertions pass under Bun 1.3.11.
`node vendor/dsh-session-persistence-jsonl/tests/runtime-zstd-probe.ts --node` also checks
multiple frames, a later append, valid/invalid four-byte tail magic, corruption
in a later frame, and the bundled
backend's actual worker on Node 24.19.0. The same probe passes Bun 1.3.11 and 1.4.2.
Node 24.21 was not available in this workspace and was not claimed as tested.

## Opening metadata in disposable index schema 8

The existing validation pass folds `conversation.hasMessages` with the adapter's
exact human-user/assistant predicate and the latest `session/title` value.
`historyMetadata` returns this small summary. Warm conversation preparation
therefore avoids a complete query restore or event-payload read. Current and
migrated indexes carry the same summary; pending empty artifacts report no
messages. Schema 8 validates the summary shape and rebuilds older disposable
indexes without modifying original session artifacts. Initial index validation
and historical migration retain their existing costs.

## Recommendation event compatibility

The current encoder marks only Worka's informational `suggest-prompt/request`
and `suggest-prompt/suggested` records `ignorable: true`. The pinned public
`Session.append` API cannot set that envelope marker. This lets native readers
retain the extension payloads and reopen sessions after restart; it does not
relax validation or classify any other unknown required event as safe to omit.

## Extension event registration in workers

History indexing and current-generation verification copy the host's registered
`KNOWN_SESSION_EVENT_TYPES` into each worker before reading the log. Worker module
state is isolated: without this transfer a registered Relay activity event is
accepted by the host but refused after a cold open. Both worker requests carry
the same registration snapshot; this also changes the upstream
`migration-verifier.ts` and `worker.ts`. Original upstream hashes remain intact.
No event is relabelled ignorable, no source log is rewritten, and unregistered
required events still fail closed.

## Historical index dependencies

Read-only historical indexes track the source generation and the membership and
physical revisions of its direct child sessions. An unrelated active session can
append while the index is built without invalidating it. Related child changes are
still checked before serving the index; the original generations are not rewritten.


## Catalog discovery latency

Listing reuses one generation enumeration for current headers and historical
corpus revisions. One backend-owned queue bounds catalog filesystem/header work
to eight across concurrent listings, including disjoint scans. Concurrent readers
of the same physical path, format version and stat-derived revision share one
in-flight header decode. Each caller receives detached metadata and can cancel
independently; the last caller cancels and drains abandoned work. Backend disposal
aborts and drains listings and refuses new scans.
At most 512 validated headers are retained, guarded by device/inode/size and
nanosecond mtime/ctime; no event payload or complete result list is cached.
Every listing discovers directories and stats selected generations. Returned
headers are detached, changed files are revalidated, and cancellation drains
in-flight reads. Pending-create visibility, duplicate identities, unsupported
formats, encoding refusals and historical corpus revision inputs keep their
existing semantics. Sixteen focused none/zstd tests cover overlapping and disjoint
scans, independent and last-caller cancellation, disposal, in-flight revision
replacement, subsequent reads, unchanged-header reuse, append, replacement,
addition/removal and detached metadata. The former per-list budget repeated 24
unchanged header reads 72 times for three cold callers and admitted 24 concurrent
reads for disjoint scans; those regressions fail against the prior build and pass
with the backend queue. No authoritative log is rewritten for this optimization.

## Per-export historical discovery scope

Usage-history export now opens an explicit read-only catalog scope. One generation
enumeration and header discovery is shared across old-generation metadata,
migration, and bounded suffix/page reads. The scope is propagated through the
native source's open and read closures, not installed as a process-wide or
time-based cache. Unrelated readers still use live discovery. Directory/header
work is O(corpus) for capture and end verification, not O(old sessions × corpus)
from repeated historicalChildrenRevision, prepareStoredMigration and findLog calls.

The scope captures selected generation paths and direct-child physical revisions
when the conversation source begins. Each session still takes its physical event
cut when historyMetadata opens it, and indexed pages keep their existing
digest/revision checks, append-only allowances, required-event validation and
read-error failures. Before ending the conversation source, a fresh full catalog
discovery checks all direct-child membership and identities for historical
parents actually inspected. A related child added, removed, replaced or changed
during the scope causes a fatal error, not a partial successful archive.
Unrelated session writes do not affect that check. The catalog is released on
completion, failure or cancellation; no original files are modified.

The two discovery sweeps are not an atomic filesystem transaction: a change
made and undone between them may be invisible, and an update after the final
conversation check belongs to a later export. The CoreStore session scan and
each source's event boundary retain their own existing semantics. This is not a
promise of a globally simultaneous snapshot.

Focused synthetic acceptance is in
tests/integration/session-history-export-scope.test.ts, together with
tests/usage-history-conversations.test.ts and tests/usage-history-http.test.ts.
Run bun scripts/build-session-history-extensions.ts first; no full suite or
personal data is required.

## Narrow v3 Relay Claude activity admission

The pinned DSH v3→v4 migration has a fixed released-v3 event vocabulary and
preserves *unknown ignorable* events as namespaced, opaque v4 records. It must
continue rejecting unknown required events. Relay Claude v0.2.4's public
claude-adapter.js (tag v0.2.4, activityPayload/normalizeActivity/appendActivity)
registered relay-claude/activity and wrote its v1 object via Session.append().
The pinned DSH Session.append creates a required log-only envelope (without
ignorable or sourceEventSeqs/surfaceOp). Its activity object contains Claude-owned
session/turn/item identifiers, started/completed phase and bounded printable
tool details; it carries no DSH event-sequence reference. The plugin does not
read these activity events to restore session ownership or execution.

src/v3-relay-claude.ts validates only this audited v1 payload, the phase/status
contract, and the absence of event-sequence/surface metadata. For v3 sources
only, the parser supplies an *in-memory* ignorable marker to the official restore
before the official v3→v4 migration. The official stage then retains the complete
payload as plugin:relay-claude/activity while renumbering only its envelope seq.
Existing ignorable events and current v4 events are untouched; unknown required
events and unrecognized Relay Claude schema versions still fail. No original
generation is rewritten. This same narrowly scoped restore is used when reading
v3 direct children to supply parent catalog facts, including supported subagent
descriptors. It does not loosen native source/prefix verification, index checks,
required-event validation, or snapshot invalidation.

Usage-history projection includes the session's normal user/assistant/turn/tool
events under existing privacy rules, but does not export the opaque activity's
input/output/tool-body strings. A different Relay Claude producer version with
a different event schema needs separate documented evidence, not a guess.

Focused checks (after the maintained native build):
- bun test vendor/dsh-session-persistence-jsonl/tests/v3-relay-claude.test.ts
- bun test tests/integration/session-history-relay-claude.test.ts
- bun test vendor/dsh-session-persistence-jsonl/tests/history-index.test.ts
- bun test tests/integration/session-history-export-scope.test.ts
- bun test tests/usage-history-conversations.test.ts tests/usage-history-http.test.ts
- tsc --noEmit -p vendor/dsh-session-persistence-jsonl/tsconfig.history.json

## DSH 0.2.1-rc.5 compatibility

The active derivative manifest and verified official distribution target
`0.2.1-rc.5`. Every published file except `package.json` is byte-identical to the
recorded `0.2.1-rc.2` inventory. `upstream/npm-package.json` is the exact rc.5
published manifest; the original `0.2.0-rc.2` source receipt, baseline hashes and
`upstream/package.json` remain unchanged. This is a distribution compatibility
refresh, not a source rebase.

## Legacy summary-less Relay Codex compaction recovery

Commits between `7a0414916` and `f725d8833` wrote a synthetic 3-event sequence
(`compaction/start` with `turn: null`, `user/message` with `source.kind =
"compact-checkpoint"` and the exact automatic-checkpoint placeholder text, then
`compaction/end` without `compaction/summary` or `error`) into live v4 session
logs. `LegacySummarylessCompactionNormalizer` marks only that exact triplet's
`compaction/end` with `error: "external-codex-compaction"` during row decoding in
`SessionLogScanner` and `buildHistoryIndex` without modifying raw session files,
while keeping genuine summary-less compactions failing closed.
