<a id="worka-desktop-内测验收记录"></a>
# Worka Desktop preview verification history

This page retains historical results by date. The standalone desktop npm installation route and its old smoke scripts were retired on 2026-10-27. Historical passes do not establish signed download and cross-version replacement acceptance for the current whole-App update route. See [README](README.md#application-updates) for current operations and checks.

<a id="整-app-自动更新代码接入2026-10-18"></a>
## Whole-App automatic update integration (2026-10-18)

This delivery covered code and configuration guidance. The user explicitly deferred Developer ID and notarization configuration. Release versions were not changed, npm/GitHub Releases were not published, and an existing App was not replaced or restarted.

- 107 directly relevant checks passed: 35 update state/main-process progress/pinned transfer/startup recovery regressions, 38 release and edition-boundary checks, and 34 packaging checks. The real archive release test initially failed because the sandbox disallowed writes to the default npm cache; it passed separately with a temporary cache. No personal cache permissions were changed and no full suite ran.
- Root and Desktop typechecks, Desktop build and `bun run pack` production-archive audit passed. Isolated packaging fixtures checked DMG/ZIP/update manifests, SHA-512, actual resource configuration, edition markers and signing/notarization prerequisites. This does not prove real signing or notarization.
- An independent Electron process loaded the current protected updater bundle, exercising real MacUpdater construction, bounded listener counts after repeated checks, private provider configuration and actual `app-update.yml` / download-cache configuration reads. No network request, installation or personal DSH connection occurred.
- Focused regressions covered automatic route selection, normal exit without install, pause/retry/deduplication, main-process progress after closing the local page, busy waiting, pre-candidate business barriers, actual loaded-version verification, snapshot recovery and edition isolation. Native installer handoff failure restarts the desktop process; its durable maintenance record recovers before starting the host.

Not verified: actual cross-version replacement of a formally signed App, real GitHub artifact checking/download, notarization and Gatekeeper, cross-version startup of DSH inside the new App, or actual light/dark/narrow update-panel interaction. Old ad-hoc-signed versions still require one manual installation of an official updater-equipped version. A failed replacement candidate retains data-recovery material and requires reinstalling the previous App; automatic App-binary rollback is not implemented. See [whole-App updates](../../docs/release-scripts.md#整-app-自动更新).

<a id="0310-旧-app-内置更新最终验收2026-10-14"></a>
## 0.3.10 historical App built-in update acceptance (2026-10-14)

An existing Worka 0.3.0 App installed Worka 0.3.10 through its built-in update source and passed update verification; the App/DMG was not replaced. Installed main plugin, Relay registration module, native bridge, Include manifest, market and authorization configuration matched the published archive individually. Backup was retained and Workbench HTTP returned 200. Remote version, latest and SHA-512 checks passed.

An existing desktop actually opened native Codex input; an unsent Chinese draft was editable and cleared. The selected model remained GPT-6.1-Sol / Low. After restarting Workbench from the App menu, input and model remained usable without blank screen or missing preset. A screenshot was saved in a local ignored verification directory. No acceptance model message was sent; model replies, tool execution and attachment sending were not verified.

Final checks passed six preset/old-entry regressions, one failed-target upgrade regression, real npm archive inspection and typecheck. An old failed round was archived after stopped-host maintenance backup. Actual 0.3.8 and 0.3.9 rollbacks remained failure records, not successes. The separate Electron script limitation below did not substitute for this actual-instance check.

<a id="038-relay-预设兼容修复2026-10-14"></a>
## 0.3.8 Relay preset compatibility fix (2026-10-14)

The old Relay extension installed catalog presets only, while DSH 0.2 uses an explicit registry, leaving Codex/Claude presets unavailable after update. The release plugin adds empty composition declarations for enabled connectors through the public registry, retains existing declarations and registers before Worka restores sessions. Update-success verification adds a current default Relay preset check.

Thirteen focused regressions and the root typecheck passed, covering real Codex/Claude session opening, unload, missing/disabled connectors, existing declarations and registration races, update checks and blank-screen regression. No full suite ran. Real npm archive inspection passed. The newer isolated Electron script stalled before its first window and was not counted as passed; isolated processes were cleaned. Version 0.3.8 had been published and remote version, latest and SHA-512 verified.

An old round had a note adaptation unable to start because of the missing Codex preset, blocking the new host from enqueueing. After quitting the App and backing up the database, a record-storage transaction marked that adaptation failed and closed the old round without changing note data or a running profile. After restart, the actual update menu installed 0.3.8. Startup verification found the Worka plugin had not declared agentPresets injection and rolled back to 0.3.7; this was not acceptance. Version 0.3.9 added injection and regression coverage and fixed failed old targets blocking new rounds, but the old App's pinned startup patch did not load the new release entry, so presets were still missing and it rolled back. Version 0.3.10 initialized the same public registry from the existing Worka main entry, compatible with the old App patch; a real-session regression without a new entry passed. UI recheck remained pending at that point; no model message was sent.

<a id="037-修复版发行验证2026-10-14"></a>
## 0.3.7 corrective release verification (2026-10-14)

The remote 0.3.6 baseline was synchronized, retaining native file references, update startup barrier, shared release audit and compiled-SDK boundary. Worka was incremented to 0.3.7; this standalone npm fix did not upgrade the App runtime or release a DMG.

A local 0.3.6 blank-screen stack led to `ComposerButtonTint.write`: iframe navigation could leave document.head empty, making tint style insertion throw and interrupt React rendering. It now writes only when the native head is ready and retains the current color for later synchronization. Regression covers missing head, recovered color synchronization and style cleanup. Thirty-eight focused tests, root/Desktop typechecks, frozen-lock check and post-sync package audit passed; no full suite ran. The complete isolated script passed from scratch after baseline synchronization: actual old-App install, close/reopen, note activation, retained-session input, light wide/dark narrow UI, missing bridge and startup-failure rollback. It exited normally and bundled App code hashes stayed unchanged. Isolated acceptance does not substitute for final internal-artifact or existing-instance installation.

The independent npm fix was published and remote `latest`, version and SHA-512 verified. An existing desktop updated 0.3.6 to 0.3.7 through its built-in prepare/install entry and passed host update verification. Installed plugin, bridge, native Include, default market and authorization configuration matched release artifacts individually; Workbench HTTP returned 200 and update backup remained. UI inspection after unlock showed the blank screen was gone, but default Codex conversations still reported `Unknown agent preset: relay-codex`. Successful 0.3.7 installation did not establish Codex conversation acceptance.

<a id="内置更新的包名与原生对话回归2026-10-14"></a>
## Built-in update package-name and native-conversation regression (2026-10-14)

Fixed client scanning skipping the conversation bridge after a release-package rename: a nested package supplies stable bridge identity, and update verification checks the current package's module graph, dependencies and actual loaded paths. DSH host packages remain shared peers. The JSONL worker loads the host's public resolution bootstrap first; npm artifacts also check actual SDK source inclusion.

- Twenty-five focused tests passed for bridge registration/location, actual Node alias loading, worker resolution/unregistration, host dependency boundaries, native session extensions, update install keys/fallback, Desktop maintenance/runtime lock and real npm archive. Root/Desktop typechecks, frozen-lock check and `bun run pack` passed; no full suite ran.
- An installed Worka 0.3.0 App, DSH 0.2.0-rc.2 and bundled Node 24.14.1 used the built package as test payload. All operations used isolated HOME, a data directory with Chinese characters and spaces, empty account directory, system PATH and invalid test key. No model message or account verification was sent.
- Production `packWorka` renamed the package to `@fixture/worka`; the native DSH installer retained the `@realiz3r/worka` installation key. Actual menu/update dialog completed prepare, close/reopen, install and restart. The updated real conversation input was editable and error-free after native session loading. Reopening the App preserved desktops, note state, sessions and selected model. New data-note creation and actual `note.describe` activation passed.
- A 0.3.2 test package missing the bridge failed new module verification, and a 0.3.3 package throwing at startup failed startup. Both restored usable 0.3.1 and business data, with conversation input restored. The first script timed out after dependency download exceeded ten minutes while installation continued. After installation ended, two rollback checks passed in the same isolated instance; the first script run was not a complete pass. Script wait is now fifteen minutes.
- After rebuilding final source, a synthetic 0.3.4 was installed through built-in update in that instance. Actual completion, renamed install key, model/desktop/note/session preservation, note activation and conversation loading all passed. Inspected 1360px light and 480px dark screenshots. Test App and DSH child exited normally; no personal instance was modified.
- Final local archive `realiz3r-worka-0.3.0.tgz` had SHA-256 `66ac819bd3925c9cbc0181dd1e6defb75539e39f937d6e0a026dbeacc487258b`. Synthetic versions served only a loopback registry; no npm package was published, real update source changed or existing App replaced.

Limits: no real model reply, tool call or attachment-send acceptance. The old App bundle patch also referenced a `native-file-reference` export absent from current source, and logs noted that entry was inactive. This conversation-connection fix did not establish attachment success. A full release-scripts test file had been run and four note-manifest fixtures failed; only the directly related real archive case was rechecked, so the entire file was not counted as passed. Actual update-source version and release baseline still needed alignment before release.

Focused reproduction:

```sh
bun run typecheck
npm run typecheck --prefix apps/desktop
WORKA_TEST_RUNTIME=/Applications/Worka.app/Contents/Resources/runtime bun test tests/native-client-verification.test.ts tests/native-worker-resolution.test.ts tests/desktop-update-dependencies.test.ts tests/integration/native-ui-loader.test.ts tests/integration/session-history-extension-loader.test.ts tests/update-install-key.test.ts apps/desktop/tests/maintenance.test.ts apps/desktop/tests/runtime-lock.test.ts
bun test tests/release-scripts.test.ts -t 'real package archive'
```

This follow-up used the now-retired standalone desktop npm route and reproduction script. Logs and screenshots were temporary evidence from that time; current whole-App updates require separate official-release acceptance.

---

Date: 2026-09-22. Target: macOS arm64, DSH 0.1.5-rc.2.

<a id="本次范围收缩"></a>
## Scope reduction

At the user's request, retained only the Electron wrapper and DeepSeek API / Codex / Claude integration. Removed desktop-specific first-message input/send path, working-directory selection UI, extension maintenance UI and executor. Retained first desktop selection and native DSH conversation; new conversations show model setup first if none is connected. Existing data was neither migrated nor cleared.

<a id="验证"></a>
## Verification

- Worka and Desktop typechecks and six focused tests passed; no full suite ran.
- Isolated Electron regression covered desktop selection, setup prompt when new sessions lack a model, no session on cancellation, clickable model menu, native conversation after saving/selection and configuration after restart.
- Current packaged recheck passed: native conversation in light and dark narrow layouts, no session after cancelling setup, API-key save and model selection, iframe isolation, close/reopen, repeated launch, configuration after App replacement and host crash restart.
- Release resource audit passed with 1,077 dependency licenses/notices; DMG verification passed.
- Tests used isolated data, empty official-client account directories, system-tool-only PATH and an explicitly invalid local test key. No model message was sent.

<a id="未验证与边界"></a>
## Not verified and limits

- No dedicated test accounts: actual replies, continuation, tool calls, approvals and complete post-login flows for the three providers were not verified.
- Sleep/wake, first-download Gatekeeper prompts and different macOS versions were not tested.
- The package was unsigned, unnotarized and had no online app update; the App was manually replaced after exit. Other ongoing workspace changes were retained.
- Desktop had no new extension installation/maintenance flow; earlier extension-maintenance tests no longer establish that capability.

<a id="重跑"></a>
## Reproduction

```sh
bun run typecheck
npm run typecheck --prefix apps/desktop
bun test apps/desktop/tests/policy.test.ts tests/web/native-conversation-panel.test.tsx
node apps/desktop/scripts/smoke-electron.mjs --packaged --replacement
node apps/desktop/scripts/audit-release.mjs
```

Scripts generate data, logs and screenshots in system temporary directories; releases are in `artifacts/desktop`. Desktop selection can be tested separately: `node apps/desktop/scripts/smoke-electron.mjs --packaged --onboarding-only`.

Icon check: packaged App ICNS was extracted and verified against WorkaMark and the light theme. Primary #2563eb on white matched the generated source. DMG was reverified after the icon fix.

## Worka independent self-update — 2026-09-22

This update changes only Worka's update path and the Electron lifecycle coordination. The original desktop chooser, canvas, native conversation and Worka mark remain in place.

- 41 distinct focused tests passed across update state/installation/alias resolution and desktop policy/maintenance. This includes concurrent preparation without model sessions, interrupted preparation retry, integrity and live-host rejection, snapshot checkpoint order, relative archive paths, profile/data recovery, host compatibility and installed Worka persistence. Root and desktop typechecks passed; no full suite was run.
- A real unsigned packaged App, isolated HOME/data/workspace (Chinese characters and spaces), and a loopback fixture registry exercised the existing update dialog and native DSH/pnpm installation. No global runtime was on PATH. No-source status, preparing the fixed archive, closing/reopening before installation, installation, restart verification, closing/reopening with the updated Worka, and preservation of a user-created desktop passed.
- A deliberately broken next Worka version failed startup and restored the previously installed version and business snapshot. Session list remained empty: no model account or model call was used. SHA-256 of the App's bundled Worka code was unchanged. Backups remain available in the isolated instance.
- Light and dark/narrow update UI screenshots were inspected. Install/restart is visible in the existing item row. Note batch updates retain their existing path; Worka's separate stopped-host operation is excluded explicitly when other updates are available.
- Interrupted transaction restoration was checked using durable journal/snapshot fixtures, including repeat recovery and removal of newly created business files while retaining omitted build caches. Killing an installer while it is writing was not used as a live acceptance test.
- Public package dependencies were fetched for the isolated fixture. No package was published to a real registry, no company release source was modified, and no personal Web instance was upgraded. Real registry authentication/publication and real model conversations are not covered by this check.

This historical independent npm route and its smoke script have been retired. These results remain historical evidence and are not acceptance of the current signed whole-App route.

Final artifact: `Worka-0.2.9-arm64.dmg`, SHA-256 `83231fe06784363855dff3f5fc26f55be7643df6121745a4f4149f4dbc02fdbd`. Final packaged onboarding/existing-desktop restart smoke, release audit (1077 license/notice files), and `hdiutil verify` passed. The final packaged Worka code matches the built Web archive; the last interrupted-preparation retry change was verified by focused tests after the packaged update/rollback run.

## Menu bar icon — 2026-09-22

The tray now renders the existing WorkaMark with official light-theme ink/accent tokens, alongside the App icon, at 18px and 36px. Removed the separate hand-drawn SVG and W title. Inspected the generated transparent PNG; desktop typecheck passed. An isolated Electron instance loaded both 1x/2x representations and constructed the tray with an empty title. The packaged ASAR images match the generated assets byte-for-byte, and Electron loads both representations directly from ASAR. Native menu-bar appearance across light/dark macOS themes was not visually tested. No business tests were rerun.

Rebuilt unsigned arm64 DMG; release audit (1077 license/notice files) and hdiutil verification passed. SHA-256: `e8d0c3139668e2e5eb76f7534337c45e7821f94ad0e86be7086e979eff66d06a`. Existing installed/running instances were not replaced.

<a id="独立远程连接分发验收2026-10-03"></a>
## Independent remote-connection distribution acceptance (2026-10-03)

- Full Desktop TypeScript check, production runtime preparation with strict npm ci, Electron build and darwin-arm64 `.app` packaging passed. The runtime lock included current Worka music-metadata/qrcode dependencies without bypassing frozen installation.
- Runtime and packaged-artifact audits passed, adding checks for bin/worka-tunnel, remote SDK, Go/Worka licenses and binary verification records. A development-machine absolute path in an existing design handoff was replaced with a prototype filename description.
- `node apps/desktop/scripts/smoke-electron.mjs --remote-only` and `--packaged --remote-only` passed in fresh isolated data/credential directories: actually select blank desktop, enter remote settings, confirm bundled client availability, save an address without connecting, restart and restore it, then clear settings. No model account or call was used. A 480px dark settings screenshot was inspected.
- The `.app` was unsigned/unnotarized and unpublished. Distribution acceptance excluded public TLS/mobile access and did not replace real network relay acceptance. Full update rollback and unrelated model integration were not rerun.

<a id="dsh-02-基线复验"></a>
### DSH 0.2 baseline recheck

Runtime manifests aligned with the migration plan's 0.2.0-rc.2. After regenerating locks, strict npm ci, Electron build and unsigned arm64 `.app` packaging passed. Audit added base package, session and title-producer version consistency and native conversation extension resources. Runtime and `.app` audits passed with 1,227 licenses/notices.

An isolated packaged remote-only scenario checked bundled client, saved settings, restart recovery and clearing. Its first final exit encountered an isolated startup-task confirmation that the test did not handle, so that exit was not a pass. Cleanup now confirms stopping only tasks in its own isolated directory without force quit. A fresh isolated recheck exited normally with code 0.

Native account/model plugin import failures were traced to three missing peers: dsh-llm-deepseek, dsh-deepseek-account and dsh-ptc-runtime. After explicitly pinning and repeating frozen installation, all three higher-level plugins actually imported and the final `.app` host no longer reported those failures. Audit contained 1,230 licenses/notices; the package included the reference inbox receipt-race fix.

Host logs still reported Relay Codex/Claude 0.2.4 peers did not support DSH 0.2, so both providers were skipped. No version exemption was enabled; this package could not claim complete model integration. Remote settings acceptance did not call a model. Exit tests retained normal shutdown and selected Continue waiting after the first eight seconds, not force stop.

<a id="手机顶栏与原生嵌入布局分发复验"></a>
### Mobile top bar and native embedded-layout distribution recheck

Frozen prepare, unsigned arm64 `.app` packaging and resource audit passed again (1,231 licenses/notices), including the mobile two-row toolbar, unified top spacing and native-layout embedded extension. Audit required extension client, entry, manifest, MIT license and upstream verification files.

The final `.app` passed packaged remote-only in a fresh isolated directory: bundled client availability, save address without connecting, restart recovery, clearing and normal exit, code 0. No model call or public network connection. Native embedded draft nodes, mobile layout and complete reference sending were accepted in a real browser using the same source's separate Web package; full sending was not repeated inside Electron. Relay compatibility and public-network/real-device soft keyboard remained outstanding.

<a id="仅上下文批注与附件恢复更新"></a>
### Context-only annotation and attachment-recovery update

On the embedded-layout baseline, current-session annotations, blocking/retracting precisely queued old automatic entries, profile-isolated drafts and body/attachment recovery were packaged into an unsigned arm64 `.app`. Frozen prepare, directory build and release audit (1,231 licenses) passed. A fresh isolated packaged remote-only run again checked bundled client, saved settings, restart recovery, clearing and normal exit (code 0). It was unpublished, unsigned and unnotarized.

Actual selection and pending references, body/attachment recovery after failure, and guest-to-native accepted joint sending were covered by the same-source official Web package `worka-context-toolbar-685842e9.tgz`. Complete sending and QR remote access were not repeated in Electron. Public TLS, cellular network, real-device soft keyboard and Relay model-plugin compatibility remained unaccepted by this record.

<a id="桌面配对原生入口与撤销联合验收"></a>
### Desktop pairing, native entry and revocation joint acceptance

Added `smoke-electron.mjs --packaged --remote-pairing`. A fresh isolated HOME installed an explicit test extension replacing only external enrollment/tunnel boundaries. A temporary local TLS proxy carried real HTTP, resource streams and WebSocket without changing release binaries, authentication or authorization. The QR code was actually rendered; copying its pairing link simulated a phone opening it. No physical camera was used.

The official unsigned arm64 `.app` passed connection and QR creation, copied link, 390px browser request, Electron owner approval, automatic entry to the real Workbench, remote creation and expansion of the original note, native-session opening, unsent draft input and automatic return to pairing after owner revocation. Device credentials were Secure/HttpOnly cookies; the phone had no Electron bridge permission. Disconnect, settings restart recovery, clearing and normal exit also passed (code 0); phone screenshots were inspected.

Joint testing fixed link copying blocked by Electron denying every permission. Only the current window's exact local `/workbench/` main document can receive `clipboard-sanitized-write`; clipboard reads, iframes, non-Workbench pages and other permissions remain denied. Five desktop-policy tests with 32 assertions, Desktop typecheck, rebuild/package and release audit passed. Actual UI copying worked and main-page clipboard reading still failed.

The first joint run found the copy-permission defect. Two subsequent waits failed because desktop text was hidden at narrow width and a card hover button was desktop-only. Acceptance switched to actually visible entries and mobile expand-note → related-conversation actions, without force click. Relay, public certificates and physical phone input were not covered; no model send or cloud service was used.

<a id="执行台共享接入后的桌面复验"></a>
### Desktop recheck after execution-desk sharing integration

Bidirectional candidate links, stable array-key resolution and execution-desk original-view sharing were packaged into a new unsigned arm64 `.app`. Frozen prepare, directory build, release audit (1,231 licenses) and isolated `--remote-pairing` passed, final exit code 0. Actual coverage included QR rendering/copying, 390px request, owner approval, real Workbench and native-session draft, revocation exit, settings restart recovery, clearing and normal exit. No model was called.

Per-task execution-desk previews and independent recipient-change refresh were accepted in a browser using the same source's official template; the guest execution-desk flow was not repeated in Electron. Public relay and TLS remained local boundary substitutes; the package was unpublished, unsigned and unnotarized.

<a id="实际二维码像素解码"></a>
### Actual QR pixel decoding

The pairing fixture added an independent macOS Vision decoder that reads the actual image screenshot and checks it matches the copied link. The phone browser entered using the decoded result. Packaged `--remote-pairing` again passed the full pairing/native-session/revocation/settings-recovery/normal-exit path (code 0). The QR encoder was not replaced and page data attributes were not used instead of decoding; no physical phone camera was used.

<a id="公网配对验收入口准备2026-10-04"></a>
### Public-network pairing acceptance entry preparation (2026-10-04)

The same script supports `--remote-pairing --relay-origin=https://relay.example.com`. With an official address it uses the bundled production client, installs no external-boundary fixture, does not replace DNS or ignore browser certificate errors, performs read-only TLS/API checks first, then reuses actual QR decoding, approval, Workbench/native drafts, revocation and settings recovery. The test host still uses a fresh isolated directory and no model call.

After changes, default local `--packaged --remote-pairing` was actually rechecked and exited normally; light mobile native-draft and narrow dark settings screenshots were inspected. The public-entry branch received static script checks only. Official domain registration and public TLS were not ready; that branch, public QR pairing and physical phone were not marked passed.

<a id="冻结联合安装包复验2026-10-04"></a>
### Frozen joint installation-package recheck (2026-10-04)

Production plugin source `527b10c7` had archive SHA-256 `38a019348d990daaae5c8a032142b2eea85eec00ff3512ece13bd00fb3cefa2e`. Strict installation of three explicitly compatible extensions, runtime preparation and unsigned arm64 App/DMG build passed. Prepare rebuilds Worka; five outputs differing only in generation order or minified aliases were restored to exact frozen-archive bytes before rebuilding Desktop artifacts, without regenerating the plugin archive.

The 1,164 prepared runtime files matched the plugin package, and 1,139 files inside the actual App matched individually. Twenty-five `.map` files were omitted under existing after-pack rules; packaging package.json and generated README were checked separately. Three extension archives still used relative paths and content hashes. DMG verification passed, SHA-256 `c59b1c8c432b325b8a4bd6c3d30aee73175c7784cba46084f7aed558e7fcc011`.

Actual `--packaged --remote-pairing` exited 0, covering QR pixel decoding matching copied link, application/owner approval, real Workbench, unsent native Chinese draft, 390px light/dark and layout switches, revocation exit, settings recovery and normal host cleanup. It used controlled local TLS and enrollment/tunnel boundary substitutes without model calls. Public HTTPS, physical scanning, signing/notarization and a real phone remained unverified.
