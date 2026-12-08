# Lazy session projection checkpoints

Base: official `@deepseek-ai/dsh-session-projection-cache` 0.2.0-rc.2, release commit
`639ed015397290b3745d163aafe02ffee4aa3f84`. Original `index.ts`, `spec.ts`, and the
JSON backend's unchanged atomic writer are retained in `upstream/`; source and
installed distribution hashes are recorded in `upstream-receipt.json`.

## Narrow differences

- Replace this cache's eager storage-domain table with `CheckpointStore`. General
  storage routing and other DSH domains are untouched. The official cache schema,
  unit version, compatible versions, identity checks, state versions, fold
  semantics and fail-soft write policy are reused.
- Keep full records in the existing `session_projcache/sessions/<id>.json` shape.
  Read one requested record synchronously to preserve DSH's existing synchronous
  cache API. This is a single-record I/O bound, not a bound on one enormous record's
  decode cost. No title input or projection state is truncated.
- Persist wire-only rows separately under `session_projcache/listing/`. A source
  file stamp and the projection registry's stable wire-version signature detect
  changed checkpoints, schemas and plugin registrations. List reads still apply
  the official projection version/schema checks. Late registration invalidates
  the affected sidecar on its next read.
- Retain decoded full records and listing rows in separate entry/serialized-byte
  bounded LRUs. Oversized records are served without retention. Defaults are
  8 records / 8 MiB full checkpoints and 256 records / 4 MiB listings. In-flight
  writes and the currently requested record are transient allocations beyond
  the retention budgets; serialized-byte budgets are not exact JS heap limits.
- `readCheckpoint`, `readWireCheckpoint`, and `writeWireCheckpoint` are narrow
  additions for bounded history restoration. Wire-only replay writes may advance
  independently of full checkpoints and never replace host-only state.
- Existing per-record installations start without decoding any checkpoint. A
  missing sidecar is derived for one requested session, so the first full session
  listing after upgrade can still read old checkpoints once, sequentially, while
  retaining only the bounded cache. Legacy whole-unit JSON requires the same
  one-time compatibility bootstrap as upstream; the original file is retained.
- Per-record writes are serialized and use the copied unchanged official atomic
  fsync/rename helper. Schema-invalid/malformed derived records are backed up and
  treated as missing; unknown future format versions are left untouched. Full
  logs remain authoritative and recovery can rebuild this cache.

## Assembly and upstream updates

Disable the stock `session-projection-cache` plugin and use this build together
with Worka's source-maintained session-projection registry. `storageRoot` must be
the same explicit root as the official JSON storage backend. Do not mount both
cache writers, use a second process writing the same cache, or redirect only one
of them to another root.

`scripts/build-session-projection-cache.ts` validates the pinned upstream package
and source snapshots, bundles only local implementation, and leaves all runtime
packages external. When updating DSH, compare the original source files, port
only these differences, refresh receipts deliberately, and rerun the focused
cache/history and packed-host tests. Never patch `node_modules`.

## DSH 0.2.1-rc.5 compatibility

The verified official distribution and generated derivative manifest target
`0.2.1-rc.5`. Every published file except `package.json` is byte-identical to the
recorded `0.2.1-rc.2` inventory. The original `0.2.0-rc.2` source receipt,
`upstream/` snapshots and baseline hashes remain unchanged; this is a distribution
compatibility refresh, not a source rebase.
