# Isolated Electron entry acceptance

This optional mode exercises the real Electron main process, preload, owner
registry, authentication windows, IPC, `session.fetch` and Chromium cookie store.
It does not start Chrome or reuse an installed Worka application. Run on Apple
Silicon macOS from a separate checkout of the candidate being verified.

## Prepare and run

Use the existing [desktop build preparation](../README.md#build) in this checkout.
The checkout needs its own prepared `apps/desktop/.runtime`, the root build output,
Electron from the pinned desktop dependencies, and the desktop build's three PNG
icons. Preparation's existing dependency-lock and runtime audits still apply.
A shared or installed application's runtime is not an acceptable substitute.

```sh
# After the documented runtime preparation and desktop build have succeeded:
node apps/desktop/scripts/smoke-electron.mjs --entry-navigation
```

Do not combine this mode with `--packaged`. The runner rejects a runtime outside
this checkout or a prepared Worka plugin/browser snapshot that differs from this
checkout's root build. Resolve a preparation failure through the existing build
workflow; do not suppress lock checks or change user application data.

The runner builds a uniquely named app under a new temporary directory. Its app
identity, user data, Chromium session data, documents, home, official-client
configuration and local DSH instance are isolated. The production sources and
release output are unchanged. The app's runtime is a read-only build input.

## Cookie preflight and four cases

Before admission tests, two hidden real BrowserWindows receive host-only,
HttpOnly cookies from HTTP `Set-Cookie` responses. Real `session.fetch` must see
its own host's cookie, not the other host's cookie. JavaScript must see neither.
The native cookie metadata must confirm host-only/HttpOnly/persistent probes.
Unauthenticated source and desktop catalog requests must return 401. A failure
stops the run immediately; the four cases are not marked passed.

1. **Cloud login:** Choose the production first-entry cloud action, open the real
   authentication window, submit the synthetic login form and redeem a one-use
   entry ticket. The real portal prepare bridge authorizes the exact workspace
   origin. Verify cloud target, origin-bound bridges and HttpOnly cookies.
2. **Cancel:** Begin another real cloud connection and close its authentication
   window. Verify the original URL, live document marker and saved target remain.
3. **Restart:** Quit and relaunch the same isolated app/profile. Verify the same
   cloud desktop reopens without another account login. Account/access cookies
   have a lifetime; the workbench cookie is deliberately session-only, as in the
   product. A legitimate re-entry may refresh it.
4. **Catalog:** Read connections and the newly admitted source catalog through
   the real owner preload/IPC. Verify instance/desktop identity, local-host
   availability after restart, metadata-only registry, no desktop creation,
   no cross-host cookie leakage and no external navigation.

The runner prints a temporary `ENTRY_QA_ROOT` and `ENTRY_QA_RESULT` path. Retain
`result.json` and `cloud-entry.png` as local QA evidence. Reports contain cookie
names/attributes and request-route observations, not cookie values, tickets or
request bodies. This test does not contact real accounts, payments or models.

## Scope and boundaries

The fixture binds only IPv4 loopback on a random port and accepts two exact Host
headers: `cloud.worka-fixture.localhost` and the fixed UUID workspace host under
`workspaces.worka-fixture.localhost`. Distinct hosts matter: cookies are not
isolated by port. No hosts-file, proxy, certificate or TLS setting is changed.
If this machine cannot resolve the reserved `.localhost` names, stop and report
that preflight failure; do not install a bypass.

A temporary Bun build performs four exact-count substitutions: portal origin,
exact workspace validator, restored fixture origin, and unique application name.
All other trust checks and all cookie/session/window/IPC implementation remain
real. A source-anchor change fails the build rather than broadening its matcher.
A test-only bootstrap blocks requests outside these exact fixture origins and
the private host's receipt-derived port, including protected port 57081. It blocks
`openExternal` so the test cannot launch a personal browser.

The portal and workspace pages are synthetic, including the account and ticket
authority. The initial local chooser is the actual prepared Worka UI; the cloud
fixture document is only a minimal target used to observe native admission and
recovery. This verifies the Electron integration, not the full cloud Web UI or
real service deployment. HTTP loopback does **not** verify production HTTPS,
Secure/`__Host-` cookies, system Keychain behavior, real login or checkout.

Build/server tests can run without launching Electron:

```sh
node --test apps/desktop/tests/entry-fixture-server.test.mjs
bun test apps/desktop/tests/entry-fixture-build.test.ts
node --check apps/desktop/scripts/smoke-entry-navigation.mjs
```

These checks passing is not evidence that the native four-case run passed.
