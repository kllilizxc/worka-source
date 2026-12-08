<a id="桌面与模板"></a>
# Desktops and templates

<a id="本地桌面"></a>
## Local desktops

The installation owner can export activity from all desktops in one file. See [usage history](usage-history.md).

A desktop owns independent note instances, groups, connections and viewpoint. Working directories remain determined by note business configuration, not bound to the desktop. Reinstalling a template allocates new note IDs and stateRefs; instance data is not shared.

Use the desktop menu to create a blank desktop, install a bundled official template or import from GitHub. Data directories use current format only; old-data migration is not run.

Switching saves layout and viewpoint, closes ordinary views and releases subscriptions. Tasks, schedules and automatic connections continue. Compact and expanded presentations share one frontend instance. Explicit cross-desktop holds can retain hidden details until released; the host applies physical admission limits before creating surfaces. On a DOM desktop, visited compact views remain resident until desktop departure or removal, rather than being evicted by viewport size or idle time. Canvas desktops use a different offscreen policy. See [surface lifecycle](architecture.md#桥和界面生命周期) and [Canvas desktop](canvas-desktop.md#现状与限制). Dirty or saving drafts are protected, but durable edits still belong in the note store.

Each desktop and note surface remembers its open conversation during navigation. Returning to a note restores its conversation; returning to a desktop selects Home when enabled, or its remembered conversation when Home is off.

When Home creates a new handoff, the host reserves an ordinary desktop conversation bubble using the same free-seat rule as a new desktop chat. Its stream link and its bubble open the same session through the same conversation opener. Sending to an existing session does not create or reposition a bubble. A removed bubble stays removed on retry. New seats allow room for expanded labels. Older nearby bubbles keep their saved positions and reveal their full labels on hover or focus. Compact views awaiting a first picture use the note identity and summary as a static overview; a slow view can still replace it when its data arrives.

Archive is a desktop-level execution switch: it releases views and prevents new automatic work without changing each note's own paused/archived flags. Running tasks may finish. Restore skips missed schedule triggers and does not replay historical connection changes.

<a id="官方桌面与导入进度"></a>
## Official desktops and import progress

Release builds prebuild the default desktop notes and optional library templates using repository-installed locked dependencies, placing portable UI, styles and backend artifacts in `dist/official`. The Worka Weekly template can be added to an existing desktop from the note library. It opens with published product changes and stores later issues and corrections under their Sunday dates. Adding an official desktop copies source and artifacts and starts backends without installing dependencies or accessing package registries. Each instance has independent source and state. Later source edits use the normal note build.

Missing artifacts or mismatched source fingerprints report explicit errors, without cold-install fallback. After source development updates templates, rerun `bun run build`; full releases must contain `dist/official`.

The import surface shows current note, actual stage and completed count. Cancellation aborts the current Git/build process, waits for exit, then deletes this import's notes, groups, connections and desktop. Browser disconnection also cancels the import request. Late cancellation cannot delete a successfully completed import. Confirming a GitHub or market preview rechecks the reviewed commit, package path and tracking policy before creating the desktop. A changed source requires another preview. Imported packages must contain verified, runnable artifacts.

Import rollback removes attachment receipts owned by unpublished notes. DSH owns the shared attachment bytes.

A terminal import error reopens the desktop menu and shows the failure reason, including when pointer interaction with the floating note-selection card closed the underlying menu. This also applies to imports opened from a market preview.

An incompatible backend returns a structured conflict with its package/version, required shared dependency and installed host version. The UI localizes those public facts and asks for an updated desktop package. Other internal exceptions remain redacted. Updating Worka source does not rewrite immutable provider pins inside a published desktop; the provider, desktop member definition and verified prebuilt receipt must be republished together, and version-selected market entries require a new stable desktop tag.

<a id="模板格式"></a>
## Template format

Put `desktop.json` in the repository:

```json
{
  "schemaVersion": 6,
  "name": "Tools desktop",
  "camera": { "x": 54, "y": 76, "scale": 1 },
  "notes": [
    {
      "key": "todo",
      "name": "Todo",
      "source": { "path": "notes/todo" },
      "initialState": { "items": [] },
      "layout": { "x": 120, "y": 130, "width": 300, "height": 260 }
    }
  ],
  "groups": [],
  "relations": []
}
```

- `source` may be omitted for the host default view; relative directories must be inside the repository. Source symlinks are not installed.
- External notes may use `{ "repository": "https://github.com/owner/repo", "path": "note" }` to follow releases, or add `"ref": "v1.2.0"` to pin one. Import records the repository, ref, commit and publication directory from the checkout. When a desktop follows a root release, its embedded notes share that release source and retain their own relative paths. A locally packaged note without an upstream receipt has no automatic update source. See [update sources](updates.md).
- Groups use `{ key, name, bounds: { x, y, width, height } }`. Layout `groupId` refers to group key.
- `relations` uses `nodeKeys` and each grant's `nodeKey` to reference note keys. Installation rewrites them to local IDs and validates authorization against activated versions. Relationships connect only instances on the same desktop.
- `initialState` is an explicit template-author initial value, stored separately in instance metadata. Later export does not read current business state.

Desktop releases accept a repository root or an explicit `/tree/<ref>/<directory>` link. A bare package follows the latest stable semver tag, or the default branch when there is no stable tag. An explicit branch follows that branch. A tag or commit pins the downloaded version. Signed-out github.com reads resolve the tag with Git and fetch the immutable archive from codeload. For private repositories the host can use the stored GitHub account or local Git credentials and can renew a rejected account using device authorization. The import panel displays any pending code.

Desktop notes may use an embedded source folder (`{path}`) or an external note (`{repository,path,ref?}`). Without a ref each new install resolves the external note independently to the latest stable release. A fixed release such as `ref: "v1.2.0"` pins that member. The desktop selection preview shows the resolved member versions and any inaccessible member. Each editable instance receives its own local author directory and update receipt. A missing external reference is reported in the import result, alongside any relations skipped because they depended on that member. Other notes can still be installed. Member discovery uses saved credentials and local Git. When a private member needs a new sign-in, open its link directly to authorize access, then retry.

Installation stages the selected notes in temporary directories before the desktop becomes visible. Startup cleans unfinished installations. Retrying an import with the same request ID reuses the desktop. After a user import, Worka automatically starts each imported note's ordinary initialization when it still needs configuration or connection verification. Notes that require no setup do not start a conversation. Shared providers reuse their desktop connection setup, and any required user input remains in the ordinary conversation; reusing an import request does not restart completed setup or override a later pause. Imported background work is enabled, while an agent import leaves automatic work paused.

<a id="api"></a>
## API

| Method | Main parameters / result |
|---|---|
| `desktop.list` | Includes archived desktops, excludes incomplete installations |
| `desktop.create` | `{ name }` → desktop |
| `desktop.update` | `{ desktopId, name?, camera? }` |
| `desktop.archive` / `desktop.restore` | `{ desktopId }` |
| `desktop.import` | `{ url, requestId, review? }` or `{ official: true, requestId }`. Confirmation passes the review key from the preview. |
| `desktop.importProgress` | `{ requestId }` → current stage, completed and total; null after completion |
| `desktop.cancelImport` | `{ requestId }` → waits for cancellation and rollback |
| `desktop.export` | `{ desktopId, includeData?, includeHandoff?, omitBase64? }` → `{ name, base64, downloadId?, preview }` ZIP (streams binary via `/workbench/desktops/export-zip?downloadId=...` when staged) |
| `desktop.source` | `{ desktopId }` → explicitly bound author project; null for old desktops |
| `note.linkPublication` | `{noteId,repository,path?,ref?}` compares the local draft and activated package with the latest stable release by default. Supply an exact tag such as `ref: "v1.2.0"` to match an older copy. Exact prerelease tags are also accepted. A match records that tag and commit as the baseline and follows later stable releases. On a mismatch it returns changed file paths and leaves the note untouched. Users and agents can invoke it. |
| `desktop.bindSources` | `{ desktopId, directory, noteIds, relationIds, expectedVersions? }` → source-directory binding and recovery record preserving instance identity |
| `desktop.background` | Global note-location catalog and active-execution summaries |
| `resources.subscribeMany` | Subscribe to independent `desktop.notes/layouts/activity/groups/sessions/schedules/triggers/notifications/runs/connections`; UI composes desktop summaries locally |

Creating notes, groups and canvas sessions requires an explicit desktop or one inherited from the caller's bound note/session. It may be omitted when only one desktop is available. `note.find` and SDK lookup support desktopId filtering; an explicit noteId can still be read across desktops.

Desktop ZIP export works offline. It embeds local runnable copies even if a previously published member has since changed or its repository is unavailable. Upstream matching and Latest/Fixed/Embed choices belong to the publishing flow. The ZIP can be unpacked and committed directly. It contains publishable layout, groups and connections, plus complete source, activated prebuilt artifacts and verified runtime dependency closure for each note. It excludes business state, sessions, run history and dependency caches. Content authors write directly into source is shared as code; unactivated drafts are not exported. Import only validates and loads bundled artifacts, without installing dependencies, compiling or patching invalid fingerprints.

Commit the bundled `.gitattributes` too, including hidden files. Publication retains original author attributes and appends byte-protection rules before fingerprinting to prevent Git newline, filter, encoding or archive conversion from altering source and artifacts; nested attributes are protected too. Windows `core.autocrlf=true` and other platforms therefore receive identical verified bytes without user Git configuration changes. Do not convert line endings or rewrite artifacts after export; rebuild and export again for changes. ZIP uses the app's compression library, not a system `zip` command.

The activated directory's `worka-note.json` determines exported source files, not a historical snapshot saved when adopting the publication definition. Pure data notes without an activated directory export only their publication definition. Strictly validate final metadata, source and all prebuilt files before export. Missing definitions, files or artifacts report the note name and specific cause and clean unfinished sharing packages.

<a id="原样往返的作者项目"></a>
## Round-trip author projects

A desktop can explicitly bind an author directory containing `desktop.json`. `notes[].source.path`, connection source directories and backend directories use stable project-relative paths. `sourceFiles` explicitly lists extra backend author source, tests, docs and root files. Notes retain `worka-note.json` and existing prebuilt checks; backends retain `worka-extension.json`. Agents own Git operations; no extra UI or desktop-update flow is added.

Author projects reuse existing declarations/publication and preserve relative paths, source bytes, template keys and connection aliases. After editing and activating a note, writable export can save generated manifests and prebuilt files to the author directory. Read-only market previews generate in a temporary export copy without changing author files. Source/activation snapshot mismatch retains edits and reports an error; never publish old artifacts with new source. Include repository `.gitattributes` in `sourceFiles` to preserve bytes through Git transport. Release sharing keeps confirmed published members as repository references. Choose Latest or fix a member to its currently matching tag. Publish changed member code first or select an embedded copy. Members without an independent publication are embedded. Local author folders remain editable in every case.

Source ownership and sharing visibility are separate. Archived, hidden or draft notes and dependent connections do not enter ZIPs; even their files explicitly listed by `sourceFiles` are excluded. Local author manifests and identity mappings remain, so restoring visibility uses original source. Shared source directories between visible and hidden objects report an explicit error for authors to separate them. Connection export uses current member identity, capability selection and enabled state; new members rebind through stable key aliases. Instance names, business state and config are not unconditionally written to the author directory. These filters or running-relationship projections change only exported `desktop.json`. Without filtering/projection and with valid artifacts, ZIP and local declaration are byte-identical.

New objects use generic default publication names and layouts to avoid automatically sharing private instance names and canvas positions; explicit author manifests remain author-controlled. Choosing **Include current note layouts** when publishing a desktop captures current note geometry, bounds and membership of groups that contain exported notes, using portable keys, and the camera position and zoom. When the live desktop has no saved camera, the export retains the view set by the template author. This applies to bound author projects as well. The snapshot leaves the author manifest intact. Source-only GitHub desktop releases allow 256 MiB, and market submissions allow 64 MiB. See [market publication](note-market.md). When placing an old hidden note on a bound desktop, its existing source snapshot can join the project after checking original fingerprint and record revision, then switching `codePath`; original files and activation directory remain. File saving provides in-process conflict detection and failure rollback, not cross-process or power-failure transactions across filesystem and database. Failed imports retain nonempty author directories. The Error's `sourceDirectory` supplies recovery diagnostics while preserving the original error and cancellation semantics; these directories are not successful desktops.

Author projects for new and newly imported desktops default to `Worka/desktops/<desktopId>` in the user's home (`~/Worka/desktops/<desktopId>` on macOS/Linux, `%USERPROFILE%\Worka\desktops\<desktopId>` on Windows). Stable desktop IDs distinguish directories; renaming does not move files. Existing targets report an error without overwrite. Existing Git projects can bind directly with `desktop.bindSources` without copying another author directory.

Manage desktop shows the source folder name. Expand it to read the full host path, or use **Copy path** to copy it directly.

Import creates note source directly in the final author project; activation snapshots, runtime data and cache remain in instance data. New instances receive new IDs, state and configuration. Connections resolve project aliases without rewriting author files. Old packages without `sourceFiles` can still import; shared or root-level source directories in old packages convert to separate instance-relative directories. New notes and connections use the bound project and register in `desktop.json`, not another editable source copy. Extra author files still use the existing `sourceFiles` manifest.

Previously installed desktops retain original paths; startup does not migrate them in bulk. Early `<dataRoot>/desktop-sources/<desktopId>` bindings remain valid. Before explicit migration, merge and check all source without deleting original author directories, activated files or recovery copies. Projects cannot use the same, parent or child root directories; new objects cannot nest inside another object's author directory.

Explicitly migrated old author projects can retain backends loaded by local DSH configuration. Export still verifies declared backend release packages but does not invent managed installation records. If the original import declared a managed backend or a managed installation record exists, backend installation version must still be checked; a missing record does not automatically downgrade to external loading.

Connections live solely in `CoreStore` and their internal `dataRoot/skill-connections/<hash>` workspaces; native-session cwd, memory and history stay in place and sessions are not recreated. Desktop manifests declare `relations[]` (`goal`, `constraints`, `subscriptions`, `links`, `enabled`) directly without maintaining external `relations/<key>` folders; legacy packages carrying `relation.source` import their reference files into the internal workspace. Export still checks note initial values and default configuration for compatibility with the current model; invalid drafts do not write back to author files.

Existing desktops join only through explicit user or agent migration. The agent first merges source and prepares a complete key → existing ID mapping, optionally pinning original author-tree fingerprints with `expectedVersions`. After checking note/connection ownership and completeness, the framework switches author paths and saves recovery information in one record commit. Activation directory, current version, business data, config and original author files remain; unmigrated desktops are unchanged. Migration itself neither builds nor activates new code or grants backend access. If note updates or external tools change author paths, export requires merging changes back into the project first. When a bound project folder or its files are moved or deleted externally, `desktop.export` falls back to packaging the live activated runtime state without failing, unbinding a missing project root on writable export, and `desktop.bindSources` (with `expectedVersions` omitted) can rebind the desktop to a restored or rebuilt folder.

After explicit merge and verification, `code.activate({ noteId, published: true })` can reuse the prebuilt loading path, validating source and complete artifacts before activation without dependency installation or recompilation. Ordinary activation still builds as before.

<a id="随桌面携带后台"></a>
## Backends bundled with desktops

A desktop needing cross-note databases, media processing, managed processes or host policy can put a normal DSH backend package in the same repository. All desktops use `schemaVersion: 6`; declare `extensions: [{ "path": "extensions/backend" }]` when a backend exists. Recipients import only the desktop, without separately installing a plugin, changing host configuration or restarting.

The backend uses ordinary `package.json` name, version, entry, `files` and dependencies. In the desktop's existing build command, call `prepareDesktopExtension(source, target, { entry, capabilities })` from `@realiz3r/worka/desktop-package` to generate a publishable directory. The framework generates `worka-extension.json`; authors do not maintain a second file or hash manifest. Worka, DSH and platform components requiring shared identity use `peerDependencies`. Publication freezes other production dependencies; import binds only peers satisfied by the current host without install scripts or network dependency repair.

Backend peers describe the interfaces that backend actually uses. Todo's session-start helper observes Agent status and session events without injecting the session controller; the general session-activity backend also reads controller history and retains that dependency. Worka's own controller integration does not make the controller a requirement of every imported backend. See [dependency cleanup verification](verification/import-dependencies-2026-11-05.md).

Import checks all files, fingerprints, platform and shared dependencies before executing the backend entry. Existing DSH loader registers the backend; the desktop owns installation records. Multiple desktops can share the exact same artifact; a different artifact pinned by an existing desktop is not implicitly replaced. Restart automatically restores after shutdown. Failed imports roll back their own ownership; the backend unloads only when its last owner is removed. Export copies only verified backends owned by that desktop, not other local plugins. Missing declared installation records report explicit errors.

Backend native files use the same [payload-derived requirements](note-market.md#backend-runtime-dependencies) as note dependencies: standalone tools require a matching platform, while addons and unclassified native libraries also require the Node ABI. Old receipts retain their original integrity and bytes when a tool remains usable on a newer Node runtime. Declared host peers and Node engine requirements still apply.

When local DSH configuration already loaded the same backend package, legacy desktop backend installation checks unique native entry, complete capability declarations, data version and package version. It freezes the original backend as a verifiable artifact before switching through that same entry to the imported artifact. Identical package name/version does not mean identical code; execution and export use the desktop-declared complete bytes. Native configuration retains independent ownership; multiple desktops share the entry, and failed import or last desktop reference removal restores the frozen original without deleting the native entry or writing the runtime profile. Restart takes over only an entry still matching original name and source; user-disabled or changed configuration is not retaken. Different packages occupying a capability name, duplicate native entries, capability/data-version changes, downgrades and plugins providing host services remain ineligible for automatic switching.

Backends are host code. Import callers must be the user or current conversation agent; agents must also pass existing native permission confirmation showing verified package name, version, capabilities and fingerprint. Note actions and schedules cannot load host code through desktop import. Packages do not grant access to recipient directories, accounts or credentials; backends obtain these via existing owner operations. Notes may retain portable roles and empty configuration while backends bind local resources per desktop.

<a id="技能库"></a>
## Skills library

`skills.list({ desktopId, query? })` projects reusable capabilities into one structure: `skillId`, source, name, description, icon, actions (name, executable-definition description and compact input summary), queries, relationships, latestRun (id, status, startedAt for latest non-dryRun), SKILL path and required configuration. Sources and IDs: desktop notes `note:<noteId>` (excluding archived, hidden and draft), bundled templates `template:<directory>` (directories under `templates/` containing `worka-note.json`), extracted templates `extracted:<directory>`, and registered plugins `plugin:<name>`. Activated notes' public actions/queries come from worker contracts published with codeVersion; private capabilities are not discovered. Unactivated source templates provide identity, purpose, description, configuration and instantiation only; do not infer capabilities from source. Discover actual capabilities after activation. Plugin commands/resources still come from plugin registration. The library is for filtering and does not return full schemas by default. After selecting a note, first discover with note.describe, then follow the desired item's read to `note.interface({noteId,kind,name})` for complete individual constraints before calling. Listing and documentation generation do not import or execute note code. `query` splits on whitespace; each term must match a name, description, currently available action name/description or query name. Capability matching precedes runtime metadata reads; nonmatching notes do not read runs. Read run summaries/details on demand via run.list, run.get and run.detail. UI subscribers to the same resource retain the compatible recentRuns structure for the five latest runs.

Each native turn also receives a discovery snapshot from the note catalog. A note session sees other notes sharing a non-archived connection; a connection session sees its members. Entries include note and connection skill descriptions and public query/action names, but no guide bodies or schemas. For a connected reference note, the host calls its public `resources` query using the session's existing authorization and adds at most three valid registered resource entries, each with title, root and entry path. The snapshot points to `resources` for the complete list and advises using local file tools only where the session permits, with the public document interfaces as a fallback. A denied or unavailable query adds no resource entries and does not block the turn. Other notes are represented only by a fixed `skills.list` pointer; user chat and unconnected sessions receive that pointer without resource entries. Separately, an unbound desktop conversation receives unresolved failure summaries scoped to the desktop's non-archived notes, with run detail pointers and object-access guidance; these diagnostic summaries are not a note catalog. The snapshot changes discovery, not authorization.


`note.extractTemplate({ noteId })` copies the active source's `worka-note.json` publication manifest; if absent, generate one from the source directory (`generated-manifest` warning). Initial values come only from template initial values, not business state. Output is `<dataRoot>/extracted-templates/<name>-<8 random characters>/`, a new directory each time immediately listable and instantiable as `extracted:<directory>`. Sanitization checks do not modify files; they return `warnings`: `absolute-path` (personal directories, Windows drive paths, `~/`), `email`, `token` (common platform key formats, JWT, Bearer and quoted password/secret/token assignments, with excerpts masked), and `sample-data` (nonempty collections/nested values in initial or default config; top-level scalars are treated as labels).

`skill.instantiate({ skillId, name?, config?, near?, desktopId?, initialDocuments? })` creates a note and copies its source. Templates, extracted templates and plugin templates copy publication manifest files; note sources copy activated source directories excluding dependencies/builds and business state. Bundled templates with official artifacts activate those; otherwise build normally. `initialDocuments` commits validated collection records with the creation receipt after activation; failure rolls the creation back. `config` overrides publication default configuration. Still-missing `config.required` fields are returned in `missingConfig`; the note is created normally and setup starts only when configuration is complete. Activation failure without initial records does not delete the note; `activation` contains the result. Plugins can register a `template` directory containing `worka-note.json` to enable instantiation.

Template instantiation accepts `locale`, a BCP 47 tag for the requested note interface language. Agents must supply the original requester's language or an explicitly requested language, falling back to the interface language only when unclear. The selected language is stored with the new note and supplied to its live views and diagnostic renders; when no locale is supplied by a direct user call, views follow the current interface language. Templates display their available message packs and fall back to their authored default when a pack is unavailable. Stored content is never translated. See [template language verification](verification/template-request-language-2026-11-07.md).

The starter list can be instantiated directly for short text lists and logs, with `items` records containing `title` and `done`. Its `config.kind` selects task completion, log count and latest entry, or brief summary; omitted kind is inferred from recognizable names and otherwise retains task behavior. Initial log records should include ISO `createdAt` values in chronological order. It supports adding, renaming, toggling, archiving and restoring items. Archived items remain in the public list query, but are hidden from the default view and summary; adding stops at 50 items and titles are limited to 120 characters. Skill search includes template scenarios and localized names and summaries as well as capability metadata. See the [starter guide](../templates/starter-note/SKILL.md), [persona verification](verification/simple-note-creation-2026-11-07.md), and [list semantics verification](verification/list-semantics-2026-11-07.md), and [Maya archive verification](verification/maya-scan-archive-2026-11-07.md).

Bundled template views display the actual note name from host metadata, with their localized catalog name as a fallback. A single-note Home handoff asks the worker to use the same name in its conversation, note and result link; a handoff may still involve other objects and does not rename an existing note. See [template identity verification](verification/template-note-identity-2026-11-07.md).

<a id="验证边界"></a>
## Verification limits

Historical focused and browser checks are recorded in [desktop verification](verification/desktops.md). Their measurements describe the behavior at the time and are not current performance guarantees. End active host CSS transitions before switching so `transitionend` arrives before element removal; this prevents React Aria transition records from retaining old canvas nodes.

<a id="官方桌面内容"></a>
## Official desktop content

The default contains Todo, weather and knowledge, plus candidate preview and feature progress in the Delivery group: five notes in total. Todo owns items, sources and native-session associations without creating a separate execution desk; material and full progress belong in item details. Verified work can move from in progress to completed through progress writeback, with a reachable result, and users can reopen it. The template-owned default category follows the note view locale; user-authored categories remain unchanged. The manifest starts empty, without personal projects or run history.

Feature progress uses the bundled Feature Tracker, retaining feature ledger, PR and CI/CD queries. Each note has a separate data directory and does not require an organization plugin. Initial configuration is empty; discover-repo can identify Git and CI/CD from a specified workspace, and configuration templates accompany the component. Todo and knowledge handle explicit delegations; preview and feature progress observe actual results of their linked sessions. Ordinary edits do not trigger work. Older desktops retain official update artifacts for their separate execution desks; default-desktop changes do not rewrite them automatically.

`worka:design`, `worka:memory` and `worka:memory-example` in knowledge initial values are fixed host-resource entries, bound through initial-state projection on desktop import, `skill.instantiate` and `note.config.update` to the runtime design directory, local memory index and bundled instructional document. Template initial values retain these identifiers; exports carry no personal directories or real memory. The example is not written to the memory directory.

Desktop chat icon auto-hide is presentation-only. Group membership and group moves use all placed chat sessions, including currently hidden icons; only visible icons enter drawing and hit-testing. Hiding does not detach a chat from its spatial group or move unrelated chats.
