# Providers and first use

DSH providers own connections, accounts, protocols and shared sync; notes own business data, actions, queries and views; Worka manages artifacts, consumers and lifecycle. Organization providers are installed separately; `worka-wechat` reads a local account.

<a id="便笺选择连接"></a>
## Choosing a connection

A note saves connection aliases in `config.connections`, referring to existing provider connections rather than credentials:

```json
{ "connections": { "work": { "provider": "example-service", "connectionId": "work" } } }
```

The backend supplies an alias; the host resolves its binding and passes `caller.providerConnection`, or a resource's `scope.providerConnection` and `scope.caller.providerConnection`:

```ts
const result = await ctx.host.extensions.request('example-service', 'search', { query: 'release' }, { connection: 'work' });
const status = await ctx.resources.read({ name: 'extension.example-service.status', connection: 'work', input: {} });
```

The alias must belong to the provider and selects a connection, not a grant: providers check note membership, account and service, and reject conflicting parameters such as `input.account`. Notes may share a connection while keeping separate data, queries, grants and pause states. Views read the note's public query, not aliases; resource reads follow the local projection contract without installing, signing in or syncing.

Published provider resources isolate snapshots by authorization principal (`cacheScope: 'caller'`) by default so per-caller authorization never leaks across distinct sessions or agents, while request/command provenance and `iframe`/`user` entry differences share the same reader identity. Resources whose authorization depends only on the owning note and connection declare `cacheScope: 'note'` so actions, scheduled/triggered runs, views and authorized agents on the same note share one snapshot; public connectionless resources declare `cacheScope: 'workspace'`. Notes declaring `resources` in `defineNote({ resources: [...] })` automatically retain background resource holds while unpaused and release them on pause or unload without custom provider `pause`/`resume` state machines. Setting `durable: true` persists bounded last-good snapshots in host storage and restores them on restart as `stale: true` without initiating provider I/O on cold queries; simulated `dryRun` and `replay` calls remain isolated and never persist.

Providers may publish a `defineProviderContract({ extension, scope, queries, actions })`. A mounting note calls `contract.bind(note, scope)` to create ordinary typed `note.query` and `note.action` operations; the binder fills scope/fixed fields and reads the extension resource. Actions may declare `invalidates: ['queryName']` for unparameterized query snapshots. After a successful provider write, the binder revalidates those snapshots; a readback failure does not reverse or misreport the committed write. Scope fields remain unavailable to operation input.

<a id="依赖与连接前提"></a>
## Dependencies and connection prerequisites

A note declares `providers` in schema-version-2 `worka-note.json` with package, compatible range and an immutable HTTPS Git commit. Verified installed versions satisfying the range are reused without reinstalling on restart; provider releases do not auto-update notes, and provider installation has no GitHub-host allowlist. Schema-1 backend receipts retain their implicit first data contract after integrity verification; explicit versions must be positive integers matching the package.

`prerequisites` lists registered provider `status` resources required for use (`{ "prerequisites": [{ "name": "extension.example-service.status", "connection": "work" }] }`). Status and initializer use the same binding and verify in note scope; optional capabilities do not block local work. Desktops may supply `initialConfig.connections` or template defaults, while ZIP/GitHub exports omit per-installation `initialConfig.connections` so recipients supply their own binding.

Desktop setup calls `extension.invoke({extension, method, input})` with host-supplied `caller.providerConnection` (`provider`, `connectionId`, `desktopId`); key desktop-specific settings by `[desktopId, connectionId]`. Describe shared setup methods and parameters in `worka-note.json.onboarding`. Setup has no `noteId`; configuration methods verify host binding and write authority, then each note joins and verifies a real read through its initializer (`note.initialization.start`, deduplicated via `SharedWork`). Providers that store authoritative local business records outside `NoteDocuments` (for example file-backed ledgers) may implement optional `exportContent` and `importContent` hooks on `Extension` so `desktop.export({ includeData: true })` and `desktop.import` carry sanitized content while excluding rebuildable snapshots, runtime state and local paths. Enter secrets through the host; see [first use](note-first-use.md).

<a id="制品与生命周期"></a>
## Artifacts and lifecycle

DSH's native loader verifies provider artifacts, dependency closure, integrity, host peer version and new permissions before installation or update without running install scripts. During host startup grace and active plugin reloads or provider switches, `extension.<provider>.*` resource reads and local queries wait for the target provider to register instead of failing immediately with `Unknown resource`, while explicit unmounts outside a reload fail at once. Claims share a loaded version; pause and archive do not uninstall, and deletion releases only that note's claim. Uninstall stops admission, cancels and drains work, then awaits `close`. Failed upgrades retain the current version; see [updates](updates.md).

On restart, restore requires the committed note version's exact owner and range claim and checks installed package identity, integrity, version and data version without downloading or remounting; otherwise the pinned HTTPS source is downloaded and verified without switching provenance. Missing claims or invalid artifacts leave the published view available, record the provider failure and prevent automatic backend setup. Explicit compatible upgrades can recover a committed installation whose native entry could not restore, restoring the original receipt if candidate startup fails. Consumers cancel independently (`leave` for one connection, note pause for all its requests); shared I/O stops only when its last consumer leaves. Public releases exclude private login tools, endpoints, accounts or credentials; WeChat requires a verified read runtime and real key configuration, retaining unacknowledged batches and bodies until host admission.

<a id="桌面验证"></a>
## Desktop verification

Desktop artifacts pin versions and verify peer dependencies; test activation, conversation, cancellation and shutdown in a disposable packaged profile before release. Internal Desktop builds may supply separately verified extensions and non-secret deployment defaults through local release configuration; external builds discard them.


## Recoverable local authorization

A provider status may report `recoveryRequired: true` while keeping `ready: true` for an already verified connection. This preserves cached/published note content while offering an inline **恢复** action. Merely observing readiness does not run recovery. A direct click runs only affected initializers through the existing command receipt; cancellation stays in provider status rather than launching an Agent or a global failure notification. Automatic continuation is stamped with background origin and cannot silently acquire a new interactive directory grant. The built-in WeChat provider's directory grant and restart behavior are documented in `providers/wechat/README.md`.
