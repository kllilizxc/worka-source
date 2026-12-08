# Worka iOS

This is the existing SwiftUI/WKWebView app, preserved on the product mainline at
`c198c2bd5b18d42043217432deb4d85ffa5dff83` from the bounded iOS source reference
`74c7ee1a8bafc4b59e8a6b48de81a57ff5b61f92` and integrated with the current Web
shell. The Xcode project, Core, device session,
pairing, credential, execution and EventKit implementations are retained.

The main screen has no navigation bar or reserved header space. The current Web
shell owns one floating personal menu and a separate desktop selector inside
the safe area supplied through WebKit's CSS environment values. The canvas fills
the screen behind the status and home areas; SwiftUI still avoids the keyboard.
The main-frame `__WORKA_NATIVE_SHELL__` marker
adds device account, connection/permission and task actions to that shared menu;
it grants no authority. The existing native bridge validates the exact main
frame, origin, workbench path and method before opening native sheets. Opening
menus or sheets does not recreate the composer or Web view. Connection failures
also retain a native connection-settings action for recovery.

Web appearance choices also set native light/dark appearance for status-bar
contrast and sheets. Choosing system clears the override. This presentation
request uses the same trusted-main-frame checks as the existing device menu.

Account access currently shows the actual selected instance and owner pairing
state. The Web flat desktop directory and connection manager come from the
current product baseline, including local/cloud presentation. The native
registry and `window.workaOwner` implement the shared
[owner navigation contract](../../docs/owner-navigation-integration.md), using
the server's native gateway and the existing owner credential namespace. No
owner secret or origin directory is injected into the Web bridge. The registry
persists only source metadata, visibility preferences and the committed desktop
selection. A separate working set persists shared Web display records and
non-secret recovery identity. Owner approval, a pinned instance and the live narrow desktop
catalog are required before admission; optional EventKit bindings are separate.

Connection settings pin the close action and pairing status above the form so
they remain reachable with the keyboard open. Invitation links use the system
paste control, letting iOS deliver the string without a custom pasteboard read.
Opening advanced settings brings the address field into view. Automatic checks
on an earlier pairing leave a failed replacement invitation's feedback visible.

Each selected owner uses an isolated, nonpersistent WebKit session; durable
display data goes through `workaStorage` into native SQLite. TypeScript owns
the same working-set policy used by the PWA (budgets, eviction, identity keys
and protected draft records). Swift only validates the bound source and performs
atomic reads/writes with compare-and-swap revisions. A desktop
handoff retains the foreground page until the exact approved destination reports
readable content through `workaLifecycle`. HTML commit/finish alone does not
complete a handoff. The read-only message is checked against the trusted main
frame, current document nonce and intended connection/desktop; a preparing page
does not receive business bridge access. Cancellation, a 20-second foreground
readiness timeout or a failed destination discards only
the provisional page, keeping the existing input and native device session.
After a successful handoff, native device actions require the committed source
origin. Other sources receive bounded metadata reads on foreground activation;
they have no background workbench, conversation or composer. Renewing owner
approval keeps the connection ID and its display preferences.

Missing pages retry transient bootstrap failures with bounded backoff; a
reachable network-path hint accelerates the next idle attempt without declaring
the computer online. Going
to the background pauses native bootstrap/retry work; a live page keeps its
shared Web resource connection and native does not run a competing heartbeat.
WebKit content-process termination retires the invalid bridge and rebuilds the
page without replaying writes. More than three terminations in 60 seconds stop
automatic rebuilding until an explicit retry. Network failures, page-session
expiry, owner authorization and incompatible protocol versions have distinct
feedback. Owner transport requests have an eight-second resource deadline.
For previously synchronized owner connections, cold launch and WebContent
process-termination recovery bootstrap directly into a single isolated
`WKWebView` backed by `workaStorage` SQLite persistence, showing lightweight
native connection progress until validated readable content is committed via
`workaLifecycle`. Keeping one `WKWebView` lifecycle avoids dual-WebView
memory pressure and two-page draft handoff deadlocks while preserving durable
working-set and draft checkpoints in `workaStorage`.

The recovery surface currently covers saved directory/overview and explicitly
saved readable projections; complete note views, editable forms, and all editor
checkpoints are not implied. This is not yet full draft/editor cold recovery.
See the [continuous availability design](../../docs/design/mobile-remote-experience.md).

The bundled light/dark themes select CJK fonts before the system font alias.
This keeps Chinese readable in WKWebView when the simulator's system alias
does not resolve CJK glyphs. Theme values stay in the shared JSON token source;
existing user theme files are never overwritten on upgrade.

Open `WorkaMobile.xcodeproj`, select the `WorkaMobile` scheme, and use an iOS
simulator. Debug permits loopback HTTP for isolated local testing; Release
requires HTTPS. Install repository dependencies and Bun first. The Xcode build
phase runs `scripts/build-shared-shell.ts`, which calls the ordinary Web build
and copies only SHA-256-verified files from its `pwa-assets.json` into the App.
There is no separate iOS implementation of the recovery UI or dependency list.
The existing standalone Swift package tests remain available.

Focused shared-shell/storage checks:

```sh
bun test apps/ios/scripts/build-shared-shell.test.ts apps/ios/scripts/build-ipa.test.ts
swift test --package-path apps/ios -j 2 --filter 'WorkingSetStorageTests|WorkbenchRecoveryContextTests|WorkbenchLifecycleTests'
```

Unsigned `.ipa` packaging for on-device sideloaders (such as SideStore / AltStore, which re-sign with a personal development certificate on the device):

```sh
bun run ios:ipa
bun run ios:ipa -- --base-url https://example.com/ios
gh workflow run ios-ipa.yml --ref main
gh workflow run ios-ipa.yml --ref main -f publish=true
```

`ios:ipa` refreshes `AppIcon` from `WorkaMark`, builds `WorkaMobile` and `WorkaWidgetExtension` (`Release`, `iphoneos`, `CODE_SIGNING_ALLOWED=NO`), ad-hoc signs `PlugIns/WorkaWidgetExtension.appex` and `WorkaMobile.app` inside-out with `com.apple.security.application-groups`, verifies the payload entries, and writes `WorkaMobile.ipa`, `WorkaMobile.ipa.sha256`, `icon.png`, and `build-manifest.json` (plus an AltSource v2 `altstore-source.json` declaring `com.apple.security.application-groups` when `--base-url` or `--publish-repo` is supplied) under ignored `artifacts/ios/`. When installing via standalone SideStore / AltStore with a personal certificate, keep App Extensions enabled (`ALTAppGroups` is resolved dynamically before falling back to `WorkaAppGroup`); virtualized containers such as LiveContainer cannot register `.appex` widgets with SpringBoard. In `.github/workflows/ios-ipa.yml`, `publish=true` on `main` publishes the verified IPA and SideStore source to `kllilizxc/worka-releases` (`ios-sidestore`, `--latest=false`) without altering the Desktop updater's `Latest` release.

Draft handoff changes additionally use `HandoffOperationTests` and
`tests/web/native-handoff.test.ts`. The native wait is explicitly cancellable
even when WebKit's JavaScript promise never settles; late callbacks cannot
complete a retired handoff.

## Focused native validation

Connection settings retain invalid address input and show the error beside it.
HTTP failures offer native recovery instead of treating an error document as a
connected workbench. The menu bridge follows the committed document: login and
guest documents cannot use it, returning to the trusted workbench restores it,
and navigation invalidates asynchronous replies from an older document.
Failed pairing claims retain the previous pairing. Closing connection settings
stops a pending claim wait without asserting a server rollback or retrying the
invitation; the owner device list remains the place to check an uncertain claim.

Run just the affected Core tests:

```sh
swift test --package-path apps/ios -j 2 --filter 'ConnectionTests|BridgeTests|OwnerClientTests|NativeDocumentTrustTests|OwnerDesktopTests|OwnerRegistryTests|OwnerShellTests'
```

The simulator runner needs Xcode, an installed iOS simulator runtime, Node and
Bun. It creates its own empty simulator and a unique test bundle, compiles with
two jobs, runs the selected cases serially against random loopback ports, saves
xcresult/screenshots under ignored `.verification/ios-ui/`, then removes that
simulator and its temporary synthetic credentials. It does not use a personal
profile, a running Worka, or real calendar/reminder data.

```sh
python3 apps/ios/UITests/run-simulator-tests.py
python3 apps/ios/UITests/run-simulator-tests.py --device-type com.apple.CoreSimulator.SimDeviceType.iPhone-Duo --appearance dark
python3 apps/ios/UITests/run-simulator-tests.py --device-type com.apple.CoreSimulator.SimDeviceType.iPad-Pro-13-inch-M5-12GB --appearance dark --orientation landscape
python3 apps/ios/UITests/run-simulator-tests.py --suite owners
python3 apps/ios/UITests/run-simulator-tests.py --suite owners --device-type com.apple.CoreSimulator.SimDeviceType.iPad-Pro-13-inch-M5-12GB --appearance dark --orientation landscape
```

See the earlier [iPhone Duo acceptance record](../../docs/verification/iphone-duo-2026-11-24.md) and the current [remote/weak-network experience record](../../docs/verification/iphone-duo-2026-11-25.md) for measured coverage and remaining device boundaries.

The recovery fixture imports the existing Web device-menu bridge and covers
address correction, failed/cancelled pairing, HTTP recovery, login/return,
keyboard and safe-area behavior. The owner fixture runs two independent
in-memory owners with the production authority, remote API, owner gateway and
native mobile gateway. It imports the actual Web owner-navigation adapter,
substituting only its UI-copy function. Its single composite UI case exercises
pending approval, two computer-owner admissions, identical desktop IDs on separate
origins, visibility persistence, held-navigation cancellation, offline recovery,
revocation and renewed authorization, login/return, and relaunch restoration.
It checks that switching creates no desktop. Approval is explicit fixture
control, never automatic in the application.

Both pages are synthetic protocol carriers. These tests do not validate the
full product composer, DSH sessions, WebSocket traffic, uploads, real cloud
login, EventKit data, device signing or public relay connectivity. The UI tests
skip without an explicit loopback fixture and separate test bundle.

`OwnerClient.desktops(expectedInstanceId:)` and
`createDesktop(name:expectedInstanceId:)` implement the existing version-1 narrow
metadata contract through the cookie-free native transport. They reject a
different owner instance, malformed targets and protocol versions. The Web
bridge uses these narrow calls and single-use web-bootstrap tickets instead of
opening hidden workbenches or copying remote data. Visibility preferences affect
display only and grant no authority.

## Unified entry and recovery

First use offers cloud login and computer pairing independently. Cloud login
uses the official portal in an unprivileged WebKit sheet, verifies the exact
origin against its cookie-authenticated `/api/desktop-sources`, and verifies
`/workbench/desktops` before registry admission. Its HttpOnly session cookies
remain in the native WebKit store. Owner-paired computers keep their isolated
nonpersistent WebKit sessions and Keychain-backed owner transport. No callback
URL contains a ticket or bearer, and cloud sources do not invent owner devices.

Computer approval is checked automatically while the connection sheet is active.
Pending source names survive termination; restore uses the same live catalog
admission as a new approval before creating the first owner-enabled WebView.
Closing the sheet or backgrounding stops that wait without replaying a claim.
System notification authorization is requested on demand from the account sheet
or advanced connection and permissions settings (`UNUserNotificationCenter`). Foreground snapshots seed
deduplication silently without replaying historical cards; new occurrences arriving
during the finite background grace window, from non-active saved connections, or
during opportunistic `BGAppRefreshTask` checks post deduplicated native banners
under the host Secretary Gate and `session-input:` redaction rules. Tapping a
notification opens the owning connection and desktop, acknowledging the observed
occurrence only after navigation succeeds; revoking a connection removes its
delivered banners. Real-time push after background suspension or termination
still requires APNs provisioning.
Expanding a Home conversation banner offers **回复**. iOS collects the text and
sends it to the original connection, desktop and conversation, including after
a cold launch. A retry after an interrupted connection reuses the same message
identity. Structured questions and approvals open their original pages.

On supported devices the personal menu can arm system Picture in Picture for
the next switch away from Worka. The whole window is the Home mascot. It shows
its eyes in a small square when empty. While Home is replying, the eyes pulse
in a short window. New text expands the window to show up to two lines.
Worka requests an aspect ratio for each state. iOS determines the final
floating dimensions. The smart setting follows the
current desktop’s Home conversation. While system PiP is running, the app
checks that conversation for changes during the background time iOS grants.
Restoring the window opens Home. Ordinary app switching preserves web drafts.
Device credentials, EventKit bindings, and reminder/calendar permissions remain
under advanced settings and are never prerequisites for opening a desktop.

Home-screen and Lock-screen widgets (`WorkaWidgetExtension`: `systemSmall`,
`accessoryRectangular`, and `accessoryInline`) show the latest Home message in
a compact footprint and open Home via
`worka://open-home?connection=...&desktop=...`. `NativeWidgetSyncManager`
mirrors live `syncMiniWindow` updates and polls `/remote/v1/native/mascot`
into the shared App Group container (`WidgetNoteStore`), clearing cached state
when a connection is revoked.

Focused additional checks:

```sh
swift test --package-path apps/ios -j 2 --filter 'CloudSourceTests|OwnerRegistryTests|OwnerShellTests|WidgetStoreTests'
bun test tests/mobile-access/owner-widget.test.ts apps/ios/scripts/build-ipa.test.ts
python3 apps/ios/UITests/run-simulator-tests.py --suite pairing-recovery
python3 apps/ios/UITests/run-simulator-tests.py --suite cloud
```

`pairing-recovery` uses the real owner authority/gateway and a synthetic desktop
to check first pending claim → termination → approval → first restored bridge,
name and directory, without another claim or reopen. `cloud` uses a synthetic
account/cookie service and the real web adapter to check cancellation, explicit
login, cookie-backed admission, reopening and expired-session recovery. It does
not test Better Auth, payment, production cloud gateways, or the product composer.
