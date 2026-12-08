# Maintained native reference picker

The three source files originate from DeepSeek Harness commit `639ed015397290b3745d163aafe02ffee4aa3f84`, `packages/client/ui-reference`, under the included MIT license. Immutable source hashes and the inspected pinned `0.2.0-rc.2` distribution inventory are recorded alongside them.

Worka mounts the additive, strict `finiteFileReferences/list` contract and sends `{ sessionId, query }` to it. No Agent lookup or scoped Host context is used. File and session ordering, quote handling, drill/pick behavior, paste grammar, candidate cancellation, retained Client Session ownership, and file opening remain upstream behavior. The legacy `fileReferences/list` Remote remains registered for compatibility.

The shared protocol source is `vendor/dsh-session-controller/src/finite-file-reference-protocol.ts`. Host registration and browser mounting consume that same descriptor; it is not a handwritten alteration to the pinned generated codec files. The picker registers its source in a child scope that injects the mounted finite namespace, so the lookup remains available under normal plugin isolation.

## DSH 0.2.1-rc.2 compatibility

The installed host dependency is now 0.2.1-rc.2. Existing maintained source
continues from the 0.2.0-rc.2 commit recorded above; its pristine source hashes
remain unchanged. Distribution receipts, where present, independently verify
the new installed package and do not claim a source rebase. Installed-profile and browser acceptance must be reported separately
from type checks, isolated regressions and packaging.

The 0.2.1 file/folder text rules and inline renderers are also ported from
`d1b9c0406783051f53587719372489aa0a9d76ac`. Their registration extends the existing
finite-file candidate picker and preserves session-authorized file opening.
`upstream-additions.json` records these additive sources separately from the
maintained baseline.
