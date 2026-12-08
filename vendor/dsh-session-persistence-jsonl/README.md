# Worka's maintained JSONL history read extension

This private source fork adds genuine bounded history range reads to official
DeepSeek Harness `@deepseek-ai/dsh-session-persistence-jsonl@0.2.0-rc.2`.
Execution and authoritative persistence remain owned by DSH.

See [LOCAL_CHANGES.md](LOCAL_CHANGES.md) for the API, compatibility and cancellation
boundaries, disposable storage policy, one-time indexing/migration costs, and
focused test commands. [upstream-receipt.json](upstream-receipt.json) records the
pinned source provenance and official distribution hashes.

The host build must place `history-worker.cjs` and official `worker.cjs` adjacent
to the built `index.js`, with host packages external so service and error-class
identities remain shared. Do not publish this vendored package independently.

## DSH 0.2.1-rc.2 compatibility

The installed host dependency is now 0.2.1-rc.2. Existing maintained source
continues from the 0.2.0-rc.2 commit recorded above; its pristine source hashes
remain unchanged. Distribution receipts, where present, independently verify
the new installed package and do not claim a source rebase. Installed-profile and browser acceptance must be reported separately
from type checks, isolated regressions and packaging.
