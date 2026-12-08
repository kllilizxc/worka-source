# Maintained local file-reference provider

This private derivative retains the `@deepseek-ai/dsh-file-reference-local`
0.2.0-rc.2 package identity. The TypeScript source is from the official
[DeepSeek Harness release commit](https://github.com/deepseek-ai/deepseek-harness/commit/639ed015397290b3745d163aafe02ffee4aa3f84),
under `packages/context/file-reference-local/src`. The MIT license and DeepSeek
copyright notice are retained in `LICENSE`.

## Local changes

- `src/search.ts` adds an operation with independent `result` and `drained`
  promises. It captures the exact shared or replacement generation synchronously
  when the query starts. Cancellation can finish a caller's wait before the
  underlying scan settles; stale-index results remain immediate.
- Search disposal closes admission synchronously, aborts accepted work, and
  waits for actual accepted queries and scans, including legacy `list` calls.
  Directory `lstat` and `readdir` cannot be force-cancelled, so disposal waits
  for them rather than dropping dependencies after a timeout. Repeated disposal
  returns the same promise; later work is rejected.
- `src/index.ts` explicitly opts into the versioned finite-operation symbol
  shared with the maintained session controller. Provider shutdown drains
  accepted operations and detached agent search disposals before releasing
  remaining state and prompt fibers. Agent disposal events need not be awaited
  by their emitter. Repeated close returns one promise.
- A narrow optional `FileSearchIO` constructor seam permits deterministic tests
  of delayed directory reads and metadata reads. Production uses the unchanged
  Node filesystem calls. Search routing, exclusions, ranking, limits, stale
  cache behavior, path safety, grammar exports and system prompt are preserved.

The focused regression suite is `tests/runtime/file-reference-lifetime.test.ts`.
It compares representative selections directly with the pinned installed
provider and gates real ownership boundaries without probing private fields.
This directory does not modify installed packages; the Worka build and loader
own distribution assembly and ensure exactly one provider identity is active.

## Provenance and upstream sync

- `upstream-sha256.json` records pristine source and license SHA-256 hashes,
  before local changes. Never regenerate it from the modified derivative.
- `upstream-receipt.json` records the source commit, original Git blob IDs and
  byte lengths, and every installed official distribution file's SHA-256.
- `upstream/npm-package.json` is the unmodified published manifest. The local
  manifest adds `private` and `workaUpstream` maintenance metadata and removes
  publish-only configuration, development dependencies, and source exports.
- The original distribution README files are preserved in `upstream/`.

The supplied TypeScript inputs were verified against their pinned Git blobs.
The complete installed distribution inventory is checked during builds. This
receipt does not claim an independently downloaded registry tarball, a
publisher provenance attestation, or a byte-reproduced upstream publishing
build. Upstream tests and unrelated monorepo packages were not imported.

To update, select an exact official source commit and package version, verify
both the original TypeScript blobs and the installed package inventory, and
compare old upstream to new upstream separately from old upstream to this
local derivative. Reapply the small lifetime extension, update receipts and
the published manifest together, then run the focused lifetime, type, loader
and packaged-host checks. Keep immutable upstream hashes as the review base.

## DSH 0.2.1-rc.2 compatibility

The installed host dependency is now 0.2.1-rc.2. Existing maintained source
continues from the 0.2.0-rc.2 commit recorded above; its pristine source hashes
remain unchanged. Distribution receipts, where present, independently verify
the new installed package and do not claim a source rebase. Installed-profile and browser acceptance must be reported separately
from type checks, isolated regressions and packaging.
