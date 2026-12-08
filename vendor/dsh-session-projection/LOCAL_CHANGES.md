# Local changes

Pinned upstream rc.2 service implementation; browser-only checkpoint selection and bounded incremental restore are additive. Existing full/live restore semantics remain unchanged. Public projection map and Context types retain the installed official package identity. No client or wire protocol changes.

## DSH 0.2.1-rc.5 compatibility

The active derivative manifest and verified official distribution target
`0.2.1-rc.5`. Every published file except `package.json` is byte-identical to the
recorded `0.2.1-rc.2` inventory. `upstream/npm-package.json` is the exact rc.5
published manifest. The original `0.2.0-rc.2` source receipt and baseline hashes
remain unchanged; this is a distribution compatibility refresh, not a source
rebase.

## Live projection publication after synchronous reads

A snapshot or host state read can fold a committed event before its event observer runs, including when another projection's change listener reads the whole snapshot. Folding no longer consumes the pending change-feed publication. Each cell retains its last published raw view independently, applies each event once, and publishes the cursor of the actual reflected state. Unchanged wire views stay silent, and an initial historical read remains a baseline for later unrelated events.

This fixes answered native questions remaining pending in Worka's question cache even though the native projection already contains the answer. There is no polling, second question owner, or client status override. Public types and wire payloads are unchanged. Focused regressions in `tests/session-projection-feed.test.ts` use the real Cordis registry and Session event dispatch; native question-cache and current-status tests remain separate.
