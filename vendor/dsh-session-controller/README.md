# Maintained native session-controller source

This directory maintains Worka's derivative of `@deepseek-ai/dsh-api-session-controller`
**0.2.1-rc.2**, based on [DeepSeek Harness commit
`d1b9c0406783051f53587719372489aa0a9d76ac`](https://github.com/deepseek-ai/deepseek-harness/commit/d1b9c0406783051f53587719372489aa0a9d76ac),
`packages/api/session-controller`. The MIT license and upstream package identity
are retained. The update merges the new upstream source with Worka's existing
routing, history observation, finite file-reference operations and client ownership.

## What is pinned

- `upstream-sha256.json` records pristine release source hashes before local
  edits, including locale data, metadata and the relocated English README.
- `upstream-receipt.json` records source paths, Git blob hashes, byte lengths,
  the release commit and the independently verified npm distribution.
- `upstream/npm-package.json` is the exact published package manifest.
- `src/`, `locale/` and build metadata contain the maintained source; local
  behavior is documented below and in `LOCAL_CHANGES.md`.

## Registry verification and limits

The official npm 0.2.1-rc.2 tarball was checked against registry SHA-512 integrity
and SHA-1 shasum. All 81 regular files match the installed package byte-for-byte.
The tarball SHA-256 is `abf9c880844aa2b6f1a49d1e655ee4d61e8f36e3cb8626acef094d7b4c455e6c`.
The source archive comes from the exact official commit. Source and distribution
are verified separately; the publishing build was not reproduced and no publisher
provenance attestation is claimed. The build retains exact official remote codecs
and client declarations and rejects changes to protected source contracts.

## Keeping the derivative maintainable

1. Keep local changes small and documented here, with focused regression tests.
   Preserve the native controller's package identity and MIT attribution. Do not
   overwrite the installed package or run two active owners of the same native
   controller identity.
2. For an upstream update, choose an exact official release version and commit;
   fetch only this package subtree, package metadata, and root license. Verify
   every downloaded file against the Git blob SHA and size, and verify the
   official registry tarball integrity independently.
3. Reconstruct the old pristine base from the pinned commit and the source
   hashes. Compare **old upstream → new upstream** and **old upstream → local
   derivative** as separate diffs, then reapply/review the local extension. Never
   regenerate `upstream-sha256.json` from already modified derivative files.
4. Update the commit, original-source inventory, registry receipt, npm manifest,
   and any changed dependency pins together. Preserve unmodified upstream
   attribution and record exactly which local files differ from the new base.
5. Run the smallest applicable source-integrity, type, controller behavior, and
   packaged-host loading checks. Verify original exports, transport, client
   module identity, and exactly one active controller owner. Compilation alone
   does not establish installed-host behavior.

Before local source edits, the imported source can be checked from the Worka
repository root with:

```sh
python - <<'PY'
from pathlib import Path
import hashlib, json
root = Path('vendor/dsh-session-controller')
manifest = json.loads((root / 'upstream-sha256.json').read_text())
for name, expected in manifest.items():
    assert hashlib.sha256((root / name).read_bytes()).hexdigest() == expected, name
print(f'{len(manifest)} upstream files verified')
PY
```

Once derivative edits begin, mismatches must be the documented local change
set; the original-source hashes remain the upstream base for review and sync.

## Local prompt admission change

`src/commands.ts` checks the existing archive gate before admitting a new prompt,
including after asynchronous attachment admission, and declares the host error
`session/archived`. Request/response schemas and client sources are unchanged.
Previously the controller acknowledged insertion before
the pre-step gate consumed and blocked the message. Archived sessions and their
descendants now reject before insertion; an existing request receipt remains
idempotent. Restoring the same session permits retrying the rejected request ID.
Regression coverage: `tests/core/prompt-archive.test.ts`.

## Fixed-destination continuation

An empty inherited history receives an explicit inherited seed boundary before
the destination's model selection. Retrying the same continuation while that selection remains pending leaves its
history unchanged; a different selection still
appends normally. `tests/integration/session-query-error-classification.test.ts`
covers the empty source, identical retry, changed selection and conflicting
source using the native controller.
