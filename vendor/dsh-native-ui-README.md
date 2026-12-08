# Native UI maintenance

The renderer, model selection, and client module registry use MIT-licensed source from DeepSeek Harness `639ed015397290b3745d163aafe02ffee4aa3f84` (0.2.0-rc.2), matching Worka’s other native extensions. Each maintained directory retains the license, published package identity and an inventory of original source hashes. Right sidebar, deliverables and opening controls use the pinned stock packages.

The root renderer waits for the session adapter during startup and plugin replacement. Withdrawing the adapter unmounts its children; restoring it binds a fresh tree without destroying the React root. Explicit scoped rendering still rejects a missing adapter. Sidebar readiness failures are reported while a view is live; releasing that view cancels its pending open.

File metadata distinguishes a missing workspace file from failed reads and missing Session coordinates. Missing files have localized feedback without native-open actions. GET metadata reads report an expected missing state; invalid coordinates, permissions, transport failures and explicit failed opens retain their errors.

The client module registry archives withdrawn immutable scripts and maps in a compressed temporary directory until its host lifetime ends. Recomposition does not evict resources still named by an open document, and historical bodies do not accumulate in memory. Shutdown removes the archive.

A source map first requested after its bundle was replaced falls back to the captured generated source rather than reading a newer map from disk. File-backed server extensions also retain their own package manifests so the scanner cannot attribute them to Worka’s parent browser package.

The build copies the pinned, installed DSH frontend assets into the package, removes source-map directives, and gives the result a content-addressed URL prefix. A dedicated webserver route serves the inventory independently of Worka’s application services. The original DSH HTML uses those assets through the webserver’s public index transform. The pinned shared Markdown anchor receives an optional Worka owner hook for internal object identities; the build fails if that anchor is missing or ambiguous. Without the hook, native links retain their upstream behavior. Release assets do not include source maps.

`build-native-ui.ts` emits canonical file-backed package manifests and browser factories. `NativeUiLoader` mounts one public Include subtree after disabling the corresponding stock entries, preserving their configuration. Shared browser platform modules stay external. Run the targeted native-UI regressions and `tsconfig.native-ui.json` after changes; verify a packed disposable profile before release.

## DSH 0.2.1-rc.2 compatibility

The installed host dependency is now 0.2.1-rc.2. Existing maintained source
continues from the 0.2.0-rc.2 commit recorded above; its pristine source hashes
remain unchanged. Distribution receipts, where present, independently verify
the new installed package and do not claim a source rebase. Native theme font
roles and terminal labels follow the new client contracts. Queue reference text
retains the original MIT-licensed projection locally after its primitive export
was removed. Installed-profile and browser acceptance must be reported separately
from type checks, isolated regressions and packaging.

The maintained module controller now carries the 0.2.1 `releaseChange` observable
and dismissal API. Graphs and rebuilds from another host release remain paused
until reload, as in upstream. This restores the native Settings release prompt
without changing Worka's retained bundle archive or source-map lifecycle.
The module controller, conversation text providers and reference additions record
copied source provenance separately in each `upstream-additions.json`, which is
included in the built native package.

During managed module synchronization, the renderer keeps its React root
subscribed while a layout temporarily withdraws its `root` registration.
It waits only while the module controller reports `syncing`; cold boot and a
settled graph without a layout still raise assembly errors. Unrelated module
synchronization does not unmount the layout. Focused DOM regressions cover all
three cases, and isolated-browser checks exercise two real layout replacements.

## Steering message placement

The bridge composition entry adapts the public Chat flow slot for standalone
and embedded conversations. Steering echoes are anchored at send time and
merged between native rows instead of appended after every later output.
Durable inbox receipt IDs reconcile consumed messages and reconstruct admission
order when history is reloaded. A process group spanning a human input exposes
its original members so that later output does not move above the input.

The installed flow still renders every node and pending bubble. Display-only
pending seats are provided through a per-view keyed-hook overlay, never through
synthetic Session events or writes to the native Chat store. Normal controls,
queued prompts, attachments, copy actions and running status retain their native
implementation. No private ui-chat source import or additional native stylesheet
is bundled. See [verification and limits](../docs/verification/steering-message-order-2026-11-15.md).
