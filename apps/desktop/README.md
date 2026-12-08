# Worka Desktop (macOS Apple Silicon and Windows x64 preview)

Worka Desktop owns an isolated DSH Web instance and opens Worka directly. Node, Bun, pnpm, DSH, Worka and the Codex / Claude relay plugins ship with the app; the Codex / Claude agent runtimes (native binaries) are downloaded on demand from the model connection dialog. Codex follows the official `latest` release while Claude uses the version pinned for its platform in `runtime/agents.json`. At startup Worka checks previously installed clients and repairs a missing executable if its installation receipt is still present. On the first startup after an App update, those downloads start only after the candidate passes its health checks; the running host retains its previous agent binary until the next restart. Existing CLI/Web installations remain separate.

Quitting or restarting while work is active asks before stopping it. If the work finishes while that confirmation is open, the confirmation closes and the requested operation continues; an unreadable activity state is not treated as idle.

No separate DSH installation is required. When replacing the App, an older self-installed Worka that requires the previous DSH generation is backed up and superseded by the verified bundled Worka, provided protocol and data versions match. Compatible self-updates remain selected; newer incompatible versions are never silently downgraded. Data, settings and unrelated extensions are retained, and an interrupted selection resumes on startup.

## Bundled package layout

Preparation keeps `.runtime/worka` and its npm package link so locked installation and edition configuration share the same editable staging input. Distribution contains one real `runtime/node_modules/@realiz3r/worka` directory beneath the application's resources directory (`Contents/Resources` on macOS), with no second `runtime/worka` directory. Windows skips the staging alias before materialization; macOS preserves links through it until the package replaces the alias. Host startup, update selection and final App/DMG/ZIP verification use the canonical package. User profiles and preparation inputs are not rewritten by packaging.

Size reports distinguish actual regular-file bytes and each alternative installer from avoided duplicate-copy bytes. The existing Node, Bun, npm and pnpm runtimes are still bundled. See [canonical package verification](../../docs/verification/desktop-canonical-package-2026-11-12.md) for tests, limitations and native acceptance still required.

On macOS, the App retains Electron's `en`, `en_GB`, `zh_CN`, and `zh_TW` locale resources, matching Worka's English and Chinese language choices. The DMG uses LZFSE (`ULFO`); the update ZIP uses maximum Deflate compression and preserves framework symlinks. See [the macOS packaging measurements](../../docs/verification/desktop-locale-compression-2026-11-12.md) for the measured build and remaining acceptance work.

## Build

From the repository root, choose one command. Both commands run on Apple Silicon macOS and native Windows x64.

| Local build | Command |
| --- | --- |
| External | `bun run app:build` |
| Internal | `bun run app:build:internal` |

The internal App opens the local workspace directly on first installation and still prompts for first-use model setup. It hides connections to other computers, phone continuation/pairing and note sharing. Previously saved remote sources remain in the profile but are omitted from the internal App's desktop directory; external builds retain the normal connection features.

Install Git and Node 24+ with npm once on the build machine. Windows also needs Python 3. The build uses Bun 1.4.4+ when available, or downloads a pinned and checksum-verified build Bun if it is missing or older. The build also downloads and verifies a pinned Go toolchain when compiling the connection client; an audited connection-client bundle for the native target avoids that step. For an internal build, provision the [private release profile](../../docs/release-scripts.md#app-公司内版与公司外版) outside the checkout once. Without a system Bun, run the command as `node scripts/build-desktop-app.mjs` (add `--edition internal` for internal builds).

Both editions embed their update source by default. External builds use the existing external release repository. Internal builds use the trusted private `publication.appRepository` in the local build profile. On macOS, the external build pins the existing release's public key. Keep the internal update public key in `app-update-internal-public.pem` beside the local profile, or set `WORKA_UPDATE_PUBLIC_KEY_FILE`. An explicit Developer ID identity with notarization credentials selects native macOS signing unless `WORKA_CUSTOM_UPDATER=1` is set. Use `--preview` for a build without an update source.

The command selects the native target, installs the locked build dependencies, checks the Electron binary, then prepares and audits the installer. Later builds reuse the installed dependencies when their inputs and toolchain match. The final `APP_READY` line gives the installer path. macOS writes the App, DMG and checksums under `artifacts/desktop/<edition>/`.

The build command rejects a second build in the same checkout while it is preparing shared files. Use separate checkouts to build editions concurrently. To preview the steps, append `--dry-run`. On a clean checkout this prints the plan without installing dependencies or validating the release inputs.

### Windows x64

Run the same command in a native Windows terminal. The build uses Windows binaries and platform-specific npm packages. WSL cannot produce this installer. For a checkout on a UNC/network path, the command mirrors the current source and Git metadata to a local build directory, then copies the completed artifacts back to the checkout. The local directory is reused across runs to retain dependencies and verified downloads. This avoids network-filesystem lock, symlink and `cmd.exe` lifecycle-script failures without requiring Developer Mode or administrator privileges.

The command creates a per-user NSIS installer, a portable ZIP, the unpacked App
and `SHA256SUMS.txt` under `artifacts/desktop/<edition>/win-x64/`. The installer
lets the user choose its directory without administrator privileges and retains
App data on uninstall. Runtime binaries, command wrappers and the owned connection
client use the Windows x64 target. The client audit verifies PE architecture,
embedded Go settings, source receipts and dependency notices. Junctions used in
the writable profile require neither Developer Mode nor administrator privileges;
the prepared runtime keeps its local package links until all edition configuration
and manifest changes are complete. Packaging materializes those links in the final
resources and verifies the Worka package actually loaded by the profile.

Setup extracts its embedded 7z archive once, into a staging directory on the
installation volume. After the extractor succeeds and the expected App files
are present, setup switches directories by renaming them. It keeps the old
installation until the new one is registered. Rerun setup with the same
destination to recover an interrupted switch. User profiles live outside this
transaction. Setup uses the 7za executable bundled with electron-builder's
7-Zip toolset. Its license notices are installed under
`resources/installer-7zip`. [7-Zip source](https://www.7-zip.org/download.html)

To exercise installation and rollback on Windows x64, run
`node apps/desktop/tests/windows-installer.native.test.mjs` after installing
the desktop build dependencies. The test builds small real installers and uses
a unique installation, registry identity and profile for each run.

Windows preparation selects `runtime/agents-win32-x64.json` for on-demand Codex (`latest`) and Claude (pinned to the dependency lock) `.exe` downloads.

Windows builds use the NSIS updater by default and produce `latest.yml` alongside the installer. `release:local` publishes these artifacts. `release:all` remains macOS-only.
See [local two-platform release](../../docs/release-scripts.md#local-two-platform-app-release-no-actions-no-npm).

The bundled WeChat local
reader still targets Apple Silicon macOS; it is not a Windows reader. On Windows,
instance data lives under Electron's `%APPDATA%/Worka` directory, or the explicit
`WORKA_DESKTOP_DATA_DIR` selected for isolated verification.

Before modifying the prepared runtime, preparation validates the frozen Worka file-dependency snapshot. A stale snapshot fails explicitly.

Windows finalization removes source maps, normalizes permissions and audits the prepared runtime. It retains dependency declarations. The shared packaging copier removes non-authoring declarations and preserves the note-authoring types needed by packages such as date-fns and React. This also keeps the date-fns declaration files available to its bundler.

Preparation downloads fixed runtime archives, checks their hashes, builds Worka, and installs the frozen production dependency graph. Network access is needed on the build machine. `runtime/package-lock.json` pins transitive dependencies; the DSH family overrides prevent incompatible prereleases being selected by caret ranges. To intentionally change dependencies, update the runtime manifest and regenerate its lock in the prepared runtime before rebuilding. The packaged app does not install core packages at startup.

Preparation also verifies duplicate Zod installations against their exact lock version,
integrity and installed file bytes. macOS shares byte-identical copies through relative
links inside the runtime. Windows instead hoists identical direct scoped-package copies
into their scope's ordinary `node_modules` directory, so installed Apps need no links or
Developer Mode and retain the same Node resolution. The shipped locks record these moves.
Node consequently loads one module per shared installation. Different versions or file
contents remain separate. This is a packaging default and adds no note SDK configuration.

### Owned relay client

Preparation also builds the production `worka-tunnel` client into `.runtime/bin/worka-tunnel` for the App's selected `darwin/arm64` or `win32/x64` target (`worka-tunnel.exe` on Windows). The source-only `connection-client/` directory contains the small Worka adapter, its production tests, exact Go module locks and the upstream MIT license. `source-lock.json` records Git blob IDs and SHA-256 for every imported file and pins the public `tiann/tunwg` fork at `7d13cc77ae8a489cae5f1d86d86091d27764fee2`. Relay servers and relay overlays belong in the separate platform repository and are not bundled here.

The helper checks source integrity, runs the client tests on the build host, verifies downloaded modules, cross-compiles with CGO disabled, and checks the target Mach-O or PE architecture and embedded Go build information. By default it downloads the pinned official Go 1.26.0 archive, verifies its checked-in SHA-256 on every use and extracts it into a temporary build directory. The archive is cached under `apps/desktop/.cache`; no system installation or PATH change is needed. `WORKA_GO_BINARY` explicitly selects a Go 1.26+ compiler instead, while Go's automatic toolchain downloads remain disabled. Go archive and dependency downloads require network access or populated caches. Unset `GOFLAGS`, `GOEXPERIMENT` and `TUNWG_TEST_LOCALHOST` before preparation. Test-tag source is deliberately absent; production clients reject `TUNWG_TEST_LOCALHOST` before relay registration.

The prepared runtime includes `connection-client.json` with the binary hash, source-lock hash, compiler/build information and dependency license hashes, alongside the source lock and notices. `release.json` binds this receipt to the App. Release audit checks the prepared binary's embedded metadata, architecture, hash and notices, and rejects missing, modified or test-tag artifacts. Packaging removes the binary from the App and stages the exact audited bytes as a versioned release asset. The packaged receipt and source evidence remain auditable without the binary.

On first remote connection Worka downloads the asset from its configured App release source, verifies the SHA-256 and size from the packaged receipt, and caches it under the desktop's optional components. A private source uses the existing App update authorization. Offline or authorization failures are shown in the connection settings and may be retried; later connections use the verified cache. These are integrity checks, not a signing/notarization claim. No executable is committed to the source repository.

```sh
# Focused packaging checks; no dependency downloads or relay connection
node --test apps/desktop/connection-client/packaging.test.mjs
# Production client only, including its Go tests; does not start the relay
node apps/desktop/scripts/prepare-connection-client.ts
# Audit the complete prepared runtime, or pass the packaged runtime directory
node apps/desktop/scripts/audit-release.mjs apps/desktop/.runtime
# For a prepared Windows runtime, allow verified in-runtime build junctions:
node apps/desktop/scripts/audit-release.mjs apps/desktop/.runtime --prepared-windows
# Packaged Windows resources use the strict portable audit (no build junctions):
node apps/desktop/scripts/audit-release.mjs artifacts/desktop/external/win-x64/Worka/resources/runtime
```

### Transfer a prebuilt client without installing Go

A builder can export the prepared client as a small, self-contained directory. The
export command copies only the binary, receipt, source lock and dependency notices;
it does not copy the rest of the Desktop runtime or any relay service/configuration.
These commands use Node 24+ and this source checkout, with no npm install or Go
compiler needed for import/export/audit. The checkout's pinned source lock must
match the bundle. Use a trusted build output: the receipt verifies integrity and
production metadata, not publisher identity or a signature.

```sh
# On the builder, after preparing the production client:
node apps/desktop/scripts/connection-client-bundle.ts export \
  --from apps/desktop/.runtime --to artifacts/worka-tunnel-darwin-arm64

# Transfer the entire exported directory, preserving executable permission.
# On the recipient, audit before use; no executable is run by this command:
node apps/desktop/scripts/connection-client-bundle.ts audit \
  --from /absolute/path/worka-tunnel-darwin-arm64

# Desktop preparation can explicitly reuse that bundle instead of running Go:
WORKA_CONNECTION_CLIENT_BUNDLE=/absolute/path/worka-tunnel-darwin-arm64 \
  WORKA_APP_EDITION=external bun apps/desktop/scripts/prepare.ts

# Or install just the client for an existing standalone DSH/Worka host:
node apps/desktop/scripts/connection-client-bundle.ts install \
  --from /absolute/path/worka-tunnel-darwin-arm64 \
  --to "$HOME/.local/share/worka/connection-client"
```

For a standalone host, set the Worka plugin's `remoteConnectionBinary` to the exact
absolute path printed in the command's JSON output. Retain its adjacent receipt,
source lock and notices. This only installs the client; open **Connect phone**
and explicitly connect through the official Worka service. The receipt declares the target (`darwin/arm64` or `win32/x64`). Desktop preparation
rejects a bundle for the other platform; standalone handoffs preserve that target.

Only explicit local paths are accepted; these commands do not download an artifact,
set credentials or alter the host configuration. The full Desktop preparation still
needs its documented runtime downloads, dependency checks and a Mac for native
packaging/acceptance. A missing or invalid explicitly selected bundle fails closed
rather than falling back to a compiler. Import and export both audit copied bytes
before replacement, publish the receipt last, and restore the prior client if a
replacement step fails. Stop the host before replacing a client in use. An interrupted
installation retains `.connection-install` in the destination, with any prior resources
under `previous`; inspect and recover it before retrying rather than deleting it blindly.

```sh
# Focused handoff, fail-closed and rollback checks with non-executable byte fixtures:
node --test apps/desktop/connection-client/bundle.test.mjs
```

A Linux cross-build is not native Mac or Safari verification. On Apple Silicon, preparation additionally checks that the built client rejects the test-TLS environment before making a network request. Release acceptance still requires a native packaged-App launch and an authorized end-to-end owned relay → Mac gateway → Safari check, including authentication, disconnection/reconnection and streaming. Listener registration alone does not establish browser reachability.

The build renders the existing `WorkaMark` component with the light theme tokens into the desktop icon. Windows windows and packaging use a larger transparent rendering of the same mark; do not maintain a separately drawn or recolored logo.

Artifacts are under `artifacts/desktop`. With `build.mac.identity: null`, the packaging command first finishes the unpacked App, checks the edition inputs against the prepared runtime, then applies a local ad-hoc signature to seal its final resources. It runs `codesign --verify --deep --strict` before creating the DMG from that same prepackaged App, verifies the image, and checks the App again on a read-only mount, including byte-for-byte market, authorization, agent manifest and plugin archive comparisons. The mount is detached even if verification fails; any failed verification or cleanup stops packaging. A configured non-null signing identity retains electron-builder's signing path and is never replaced by the ad-hoc step.

Ad-hoc signing checks bundle integrity; it does not establish a Developer ID or notarization. This preview is not notarized and macOS may still block downloaded copies or require explicit approval in Privacy & Security. Successful strict verification does not establish Gatekeeper acceptance. Do not disable Gatekeeper or remove quarantine attributes as part of packaging or verification.

To repeat the mounted App signature check on an existing image, run `node apps/desktop/scripts/verify-dmg-signature.mjs /path/to/image.dmg` on macOS. It uses the same read-only mount and strict signature verification as packaging, and attempts to detach even after a failed mount or check. This standalone check does not compare edition inputs against a prepared build or establish notarization.

## Use

On a genuinely new App profile, first choose where Worka runs: this computer, a cloud desktop (where enabled), or another computer. Choosing this computer opens the model connection dialog after the local desktop becomes readable, even when an existing CLI login would otherwise supply an automatic model. Dismissing that dialog returns to the desktop without repeating the first-use prompt; Model settings remain available at any time. Restarting before choosing a connection keeps the chooser; upgrades and existing profiles resume their previous desktop without replaying onboarding. No working-directory or model setup is required before choosing the connection. The model connection dialog offers official DSH model settings and existing official Codex / Claude Code client logins. Official settings open directly on Models through the public settings navigation contract; DSH owns provider discovery, configuration and credentials, including Kimi Code subscription keys. Returning refreshes the available models before choosing the default for new conversations. The top-right personal/settings menu retains its Model entry on Desktop and Web so accounts and configuration can be adjusted later. Existing conversations keep their selections. Provider authentication methods depend on the installed DSH version; an adapter's OAuth capability does not imply its Models UI exposes a sign-in button.

Default working files go to the instance's `workspace` directory under `~/Library/Application Support/Worka`, so a fresh installation can start without Documents-folder access. Existing selected working directories are retained. Closing the window keeps the app running; use the menu bar or Dock to reopen. Quit Worka stops the host. Sleeping the computer suspends background work.

On macOS the main window uses an integrated titlebar: native traffic lights share the existing Worka toolbar row, and the empty top area drags the window. Desktop switching and settings remain ordinary clickable controls. Narrow windows move direct view shortcuts into the personal menu. On Windows the main window hides the application menu and places native window controls over the transparent top area; the desktop switcher and view shortcuts stay high on the left, with the personal menu below the window controls. Authentication dialogs retain the system titlebar.

Development uses `apps/desktop/.development`, separate from packaged application state. Neither mode imports an existing DSH home. Model credentials continue to belong to their official client and are not copied.

## Application updates

Worka updates through the existing Updates dialog. The native “Check for Worka Updates…” menu opens it even before an update source is configured. Desktop uses only whole-App updates from its signed, embedded update source. Unsigned previews and Apps without that source require one manual installation of an official updater-enabled App. Web/CLI shows a fixed native DSH install command to run while stopped, then verifies the loaded package and version after restart. Updates do not require a model account or model call.

Electron stops the host, snapshots the profile and business data, and hands the verified App release to the native updater. Installation/startup failure restores the old profile; a failed new host also restores its pre-update business data. Backups remain in the instance's `dsh/workbench/updates/<round>/app-backup-*`. An interrupted App update is recovered on the next launch before loading Worka. The app waits for surviving host processes and refuses to restore while they are alive. Tasks are never automatically replayed. Dependency caches are excluded from business snapshots. Before a snapshot, free space must cover twice its estimated size plus 500 MB. Profile recovery copies a complete sibling directory before renaming it into place; a failed copy preserves the original profile.

Successful App rounds join the update retention index: startup cleanup keeps the latest two and rounds less than seven days old, as well as any protected by the current journal or checkpoint. Older unindexed backups remain untouched.

Apps with an embedded update source discover and install only the paired App release. There is one Worka row and one Update action. An App update replaces Electron and the complete pinned DSH/Node/Bun/pnpm/relay runtime together. Independently installed newer Worka versions are never downgraded by an older App offer. An accepted round pins its Release tag, persists intent and waits for all other update work and host activity to settle before restarting. Pause and ordinary Quit never authorize installation.

The desktop main process retains its configured TLS trust roots and adds certificates trusted by the operating system, including enterprise roots, before checking App updates. Certificate verification remains enabled.

Whole-App updates use the GitHub repository embedded in signed runtime resources (`app-updates.json`). They reuse existing native GitHub credentials through the private parent channel, including enterprise/private release assets; tokens never enter ordinary conversation, the manifest or download URLs. Discovery honors `stagingPercentage` in `latest-mac.yml` (10% by default); 0% stops new offers, while accepted pinned rounds may continue downloading. The custom macOS updater verifies its signed manifest and uses a persistent random rollout group; older custom updater versions do not apply the percentage. Internal publication requires an explicitly configured trusted internal host and verifies that the destination repository is private; external sources are not valid internal destinations. Missing credentials lead to a user-initiated secure-input flow, never an anonymous private-repository check. See [release configuration](../../docs/release-scripts.md#整-app-自动更新).

Electron advances accepted App downloads and idle installation even when the local page is closed or showing another desktop. Before installation, it stops DSH, snapshots the profile, business data and release marker, then selects the new App's bundled Worka. The first candidate startup holds business work until HTTP/native-client/data/version/edition checks pass. Download or installation failure retains the old App. On the custom macOS updater path, a failed candidate restores the old App and pre-update data; other installation paths require manual App recovery. Backups remain available. Restoring only the old binary after an incompatible data migration is not sufficient.

On first launch, an official App selects its bundled Worka over a compatible same-generation override at the same or an older version, preserving the old code/profile in a backup. Newer Worka or incompatible data/protocol generations are never silently downgraded or replaced. Downloaded agent runtimes live under the instance's `agents/` directory; Codex follows `latest` upstream while other manifest-pinned runtimes follow the App's manifest. Failed checks/downloads retain the installed runtime, and removed runtimes remain removed. User data stays outside the bundle.

Git and extension-specific CLIs/accounts may still be required. Private sources must be configured locally; do not embed company endpoints, registry settings, credentials or personal notes in the distribution.

## Checks

```sh
npm run typecheck --prefix apps/desktop
bun test apps/desktop/tests/policy.test.ts
node --test apps/desktop/tests/package-macos.test.mjs
bun apps/desktop/scripts/smoke.ts
```

The packaging script tests use a mock builder and command runner to check ordering, failure propagation and mount cleanup on any platform. Actual signing, DMG mounting and packaged-App startup still require native macOS verification.

The smoke test uses a temporary home with empty model credentials and only system tools on PATH. It does not make paid model calls. Real-model validation needs an explicitly supplied test account. Do not substitute catalog visibility for end-to-end conversation verification.

For a packaged plugin that includes its connection configuration, run `node apps/desktop/scripts/smoke-agent-plugin.mjs --app=/absolute/path/Worka.app --provider=route`. It starts with an empty home, installs through the model dialog, checks the advertised models, selects one, records light and narrow dark screenshots, and verifies the connection survives reopening. Add `--out=/absolute/evidence/path` to retain the report and screenshots. Only an explicitly authorized real-model check should supply `--message="Reply exactly NEW_USER_MODEL_OK"`; the check then verifies an actual assistant reply through the native conversation UI. The provider's external service must already be available.

For an isolated Electron or packaged-app check:

```sh
node apps/desktop/scripts/smoke-electron.mjs
node apps/desktop/scripts/smoke-electron.mjs --packaged --replacement
```
For the focused local startup check, run `node apps/desktop/scripts/smoke-electron.mjs --packaged --onboarding-only`. It selects “Use this computer” in a disposable home, waits for the first model invitation and desk snapshot, records light/dark narrow screenshots and verifies the selected desktop survives reopening, without model requests. The locale is fixed for selectors, and remembered desktop query parameters are accepted on reopen.

Add `--app-upgrade` to inject a synthetic older Worka override between launches. The same packaged App must preserve the existing desktop ID/name, select its bundled Worka, keep the old code backup and reopen again without repeating the transition. No personal profile is copied.

These checks create temporary data and workspace directories, use empty official-client config directories, save a clearly invalid synthetic API key, and never send a model message. `WORKA_DESKTOP_DATA_DIR` overrides the application data directory for isolated QA; do not point it at a Web instance. The ordinary packaged default remains `~/Library/Application Support/Worka`.

Conversations use the existing Worka native DSH panel without a separate desktop composer or send path. The local App invites the user to connect on an empty desk or when a restored desk has lost its saved default and has no connected provider. The composer’s connection action opens the same picker, where Codex and Claude clients can be downloaded. When creating a new conversation without a connected model, the model connection dialog opens first; cancelling leaves the canvas unchanged. Connecting then opens the original conversation UI. Existing sessions retain their backend and can be reopened without changing the default provider.

See [VERIFICATION.md](VERIFICATION.md) for verified items and limits of the internal preview. SHA256SUMS.txt accompanies the DMG; verify the release image with hdiutil verify.

For focused update checks without a prepared App runtime:

```sh
bun test apps/desktop/tests/app-updates.test.ts apps/desktop/tests/app-maintenance.test.ts apps/desktop/tests/bundled-worka-selection.test.ts tests/update-manual-install.test.ts
```

These local checks cover fixed App download intent, maintenance backups/recovery, selecting the bundled Worka and manual Web/CLI instructions. They do not replace signed-App cross-version acceptance. Legacy npm self-update smoke scripts have been retired with that installation route.

<a id="dsh-rc2-迁移候选"></a>
### Relay compatibility and version ownership

Both editions take their default Codex and Claude Relay versions from `runtime/package.json` and the committed `runtime/package-lock.json`. Local release configuration is for private plugins and explicit replacements, not routine Relay version pins. Pulling main and rebuilding picks up the locked public archives. Existing replacements are preserved and their installed versions are printed as explicit replacements. The baseline lock is validated even when private extensions or replacements are present.

Runtime preparation uses strict npm peer checks **and the bundled DSH startup compatibility validator**. Optional npm peers can install successfully while DSH rejects the plugin before provider registration. Preparation fails for that mismatch rather than shipping a connected-but-empty model picker. Fix the dependency in its owning repository and update the public manifest/lock; do not grant a version exemption or rewrite third-party compatibility metadata during packaging. Client login alone does not establish usable models: the picker requires a nonempty live DSH catalog and shows discovery failures or an actionable missing-plugin message.

See [model registration verification](../../docs/verification/desktop-model-registration-2026-11-05.md) for the diagnosed failure and acceptance coverage. Packaging checks do not replace actual App model-selection verification.

Internal agent plugins come from the private profile’s `agentManifestSource` or local `agentManifest`. The build reads their versions and archives from the selected manifest.
