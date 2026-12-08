# Worka connection service

This service is independent of worka-cloud. The relay routes browser TLS to the
local client through userspace WireGuard; TLS terminates on the Worka machine.
The local gateway remains responsible for device approval, note scope, and
revocation. No cloud account, model gateway, or cloud database is required.

The Go module pins the MIT-licensed [tiann/tunwg fork](https://github.com/tiann/tunwg)
to `7d13cc77ae8a489cae5f1d86d86091d27764fee2`; `go.sum` verifies dependencies.
The upstream server provides per-instance relay credentials, persisted access
state, revocation, per-key quotas and HTTPS fallback. The Worka client adds fixed
surface names so changing a local port does not change a shared link.

## Build

The optional, account-free WebRTC discovery service is documented in
[Mobile WebRTC and HTTPS fallback](../../docs/mobile-webrtc.md). It runs separately on
UDP 3478 and leaves the existing relay process running.

Use Go 1.26 or later (locally verified with Go 1.27.1):

```sh
cd services/connection
python3 build-client.py --test --output ../../artifacts/worka-tunnel
python3 build-relay.py --test
python3 build-relay.py --output ../../artifacts/worka-relay
```

The desktop distribution includes the production client binary. In Worka's
**Remote connection** settings, configure the independent relay's HTTPS origin,
then connect and generate a pairing QR code. Saving the address does not connect;
the local owner approves each requested device and can revoke it immediately.
Owner, share and preview surfaces use separate origins and authorization.

For operator-managed Web installations, `WORKA_RELAY_ORIGIN` supplies an initial
default and `WORKA_TUNNEL_BINARY` selects an absolute client path. Explicitly
clearing the saved address disables the default. Do not forward the trusted
`/workbench` server directly: use the dedicated authenticated gateway. A
`registered` event only confirms listener registration; the host probes
reachability before showing a connected state.

## Independent server

Set `WORKA_RELAY_DOMAIN`, `WORKA_RELAY_IP`, `WORKA_RELAY_AUTH_SECRET`, and
`WORKA_RELAY_CERT_EMAIL` in a private environment file, then run
`docker compose up --build -d` here. The domain and its wildcard must resolve to
the server. TCP 80/443 and UDP 443 are required. Do not put an HTTPS-terminating
reverse proxy in front of TCP 443; the browser's TLS must reach the local client.
The compose example defaults to a 1 GiB daily allowance per relay key; configure
`WORKA_RELAY_QUOTA_BYTES` for the intended deployment.

`POST https://<relay-domain>/issue` returns an instance key. It is a relay transport
credential, not a Worka owner or visitor token. The client uses `TUNWG_AUTH`,
`TUNWG_API`, and a private persistent `TUNWG_PATH`, and accepts
`--surface=owner|share|preview --upstream=http://127.0.0.1:<port>`. Each surface has
a distinct origin. The path contains the WireGuard identity and certificate
cache: keep it across restarts, with access limited to the Worka user. Set
`TUNWG_RELAY=true` to use the HTTPS transport when UDP is unavailable.

Persist and back up the relay volume, including `server/access_state.json` and
`server/access_state.initialized` together. Issued key IDs can be placed one per
line in `server/revoked_keys`; the upstream reconciles revocations periodically.
Rotating the signing secret invalidates issued credentials. This transport-level
operation is separate from immediate local Worka share/device revocation.

### Linux systemd deployment

Docker is optional. For a small Linux server, build the same pinned module for
the server's architecture and install it under a versioned directory:

```sh
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 python3 build-relay.py --output worka-relay
```

The provided `worka-relay.service` expects a dedicated `worka-relay` system
user, `/opt/worka-connection/current/worka-relay`, and a root-owned mode-0600
`/etc/worka-connection/relay.env`. Use a symlink from `current` to the installed
release so binary rollback does not replace persistent state. The environment
file contains `TUNWG_API`, `TUNWG_IP`, `TUNWG_PORT=443`,
`TUNWG_AUTH_SECRET`, `TUNWG_QUOTA_BYTES`, and `TUNWG_SSL_EMAIL`. Generate the
signing secret on the server and retain it when changing the domain or binary.
The unit creates a private `/var/lib/worka-connection` state directory and
permits only the capability needed to bind ports 80/443. Back up this directory
and the private environment file together.

Validate the unit with `systemd-analyze verify`, then enable and start it only
after DNS and the cloud firewall are ready. Verify TCP 80/443 and UDP 443 from
outside the server; an inactive host firewall does not establish that the
provider firewall allows those ports. Check the public certificate without
disabling TLS verification before connecting a production Worka client.

The relay owns public TCP 80/443 and UDP 443. Later services on the same server
must use separate loopback ports and explicit host routing. The pinned relay
supports exact static TLS routes through `TUNWG_SNI_ROUTES` (one
`host=127.0.0.1:port` per line). These hosts must be outside the relay domain and
its wildcard namespace. Their backends terminate TLS and use TLS-ALPN or DNS
certificate validation, because public HTTP port 80 remains owned by the relay.
Coordinate routing changes before another service binds public 443.

### One relay for remote, native mobile and optional cloud

Both builds verify the original dependency pin and exact patched file hashes,
then apply carrier-overlay in an isolated module copy. build-client.py uses a
fixed relative replacement only in that disposable build; its provenance binds
the original pin and overlay hashes to the binary. build-relay.py additionally
applies relay-overlay for SNI routing.
The upstream MIT license and source provenance are retained. Install the
`worka-relay.provenance.json` alongside the binary; it binds the exact binary
hash to the additional routing capability. A vanilla relay cannot silently be
used for cloud routing.

Owner browser access and native mobile use the same independent owner surface;
mobile permissions remain a separately approved provider capability. Optional
cloud uses an exact portal host plus a dedicated workspace suffix:
`TUNWG_WORKSPACE_SUFFIX=workspaces.example.com` and
`TUNWG_WORKSPACE_TARGET=127.0.0.1:8443`. The server matches only one canonical,
lowercase UUID label under that suffix. It rejects overlapping API/tunnel/static
namespaces, multi-label/non-UUID/case-altered workspace names and non-loopback
backends. An unknown workspace still requires rejection by the cloud gateway;
SNI routing never grants workspace membership. `TUNWG_SNI_ROUTES` remains exact.

Use PROXY v1 consistently for the portal and workspace backend. The cloud TLS
listener binds loopback, explicitly accepts PROXY protocol from loopback, and
rewrites forwarded addresses before sending them to the account gateway.
Neither a cloud failure nor an unavailable workspace falls through to tunnel
routing. With cloud configuration absent, independent relay behavior is retained.

A root-owned private route file has this shape:

```json
{
  "portalHost": "cloud.example.com",
  "workspaceSuffix": "workspaces.example.com",
  "tlsTarget": "127.0.0.1:8443",
  "proxyProtocol": true
}
```

```sh
sudo python3 relay-admin.py routes --config /private/cloud-routes.json --dry-run
sudo python3 relay-admin.py routes --config /private/cloud-routes.json
sudo python3 relay-admin.py upgrade --binary /private/worka-relay \
  --provenance /private/worka-relay.provenance.json
```

Route activation checks binary provenance and the loopback listener, snapshots
state, then changes only managed routing entries. Existing routes are preserved;
backends that have not opted into PROXY protocol block activation. To disable
only cloud routing use a private file containing `{"enabled": false}`. Domain
switches are also checked against current routing namespaces. Binary upgrades
retain versioned releases and restore the previous pointer if startup fails.
Both failures preserve newer quota/revocation state and the signing secret.
These operations do not establish public DNS, certificate trust or phone behavior.


### Snapshots and domain activation

`relay-admin.py` uses Python 3's standard library on the systemd server. Run it
as root; it serializes operations and never prints credentials:

```sh
sudo python3 relay-admin.py backup
sudo python3 relay-admin.py restore-check /var/backups/worka-connection/snapshot-EXAMPLE
sudo python3 relay-admin.py configure --domain relay.example.com --dry-run
```

Backup briefly stops only `worka-relay.service`, copies its configuration,
signing secret, complete state, unit and current binary into a private snapshot,
verifies hashes, then resumes the service. Access state and its initialized marker
must both be present. Snapshots record original file and directory modes and
owners; `restore-check` reconstructs them in isolation and leaves live state
alone. Keep snapshots private: they contain recoverable keys and certificates.
An actual disaster recovery must account for quota and revocation changes since
the snapshot; do not automatically overwrite newer live access state.

After domain ownership, any provider-required filing, and DNS are ready, omit
`--dry-run` to activate the domain. The command checks both the API hostname and
a fresh wildcard hostname against the existing configured IPv4 address, takes a
consistent snapshot, preserves the signing secret and other settings, and
restarts the relay. Failed startup restores the previous environment and resumes
the original service without rolling access state back. This checks local
startup, not a public certificate. From a machine outside the server, run:

```sh
node services/connection/check-public.mjs https://relay.example.com EXPECTED_PUBLIC_IPV4
```

This read-only preflight checks A records, unexpected AAAA records, normal public
TLS trust and the relay's GET `/issue` and `/add` rejection responses. It does not
issue a credential, disable certificate verification or follow a filing redirect.
Only its successful result confirms the API's public TLS, not a surface's
certificate, browser access or actual phone behavior.

### Public IP data-plane acceptance before DNS

The existing real-relay smoke can use a temporary relay on a remote Linux host.
`ip-relay-fixture.sh PUBLIC_IPV4 [SECONDS]` is opt-in, requires root and an active
`worka-relay.service`, and temporarily owns that unit's ports. Its state and
signing secret are disposable. A separate temporary firewall table restricts
test TCP 80/443 to loopback, while WireGuard UDP 443 accepts public traffic.
Exit, disconnect or its bounded timeout removes that table and restores the
original relay; other services and existing firewall tables are retained.

Forward the fixture's loopback TCP 443 over an authenticated SSH connection to an
unused local loopback port. Set `TUNWG_TEST_LOCAL_PORT` to that port,
`WORKA_TEST_EXTERNAL_RELAY_IP` to the real server IPv4, and
`WORKA_TEST_EXTERNAL_RELAY_RESTART` to an absolute helper that restarts only the
fixture and returns when it is ready. Run the same built `tunnel.node.ts` smoke
with the special local-test client. The external mode repeats UDP across client
and server restarts, then checks owner/share/preview authorization and teardown.
It does not exercise public HTTPS fallback; the local mode retains that check.

Registration and test page ingress use SSH loopback and a test certificate;
business traffic uses WireGuard to the public IP. These results establish the IP
data plane and gateway contracts. They do not establish public DNS/TLS, physical
QR scanning, cellular access, keyboard behavior or background recovery. The
distributed client remains the production build with normal certificate trust.

Once public DNS/TLS is available, the existing packaged QR acceptance can use it:

```sh
node apps/desktop/scripts/smoke-electron.mjs --packaged --remote-pairing \
  --relay-origin=https://relay.example.com
```

This mode uses a fresh disposable desktop profile, the bundled production client
and normal browser TLS validation. It installs no tunnel fixture and makes no
model calls. The QR pixels are independently decoded before browser pairing,
approval, Workbench/native draft, revocation, restart and configuration clearing.
Physical phone acceptance remains separate.

## Local acceptance without a public server

The opt-in smoke test needs unused TCP 80/443 and UDP 54443. It starts only its own
processes, uses temporary state, and removes it afterward. From the repository root:

```sh
mkdir -p .verification
cd services/connection
python3 build-relay.py --output ../../.verification/worka-relay
python3 build-client.py --test-local-tls --output ../../.verification/worka-tunnel-local
cd ../..
bun build tests/remote-access/tunnel.node.ts --target=node --outfile=.verification/tunnel-smoke.mjs
node .verification/tunnel-smoke.mjs .verification/worka-relay .verification/worka-tunnel-local
```

The special client build only connects to the loopback test relay and accepts its
self-signed certificate. Production builds reject `TUNWG_TEST_LOCALHOST`.
Never distribute the test client. The smoke test checks both UDP and HTTPS
transport, the real Node gateway's authorization and path isolation, local share
revocation, and stable URL/credential recovery after client and relay restarts.
It uses a fixture note in the real CoreStore and NoteSharing projection, checking
live state updates and hidden-field exclusion. It does not render the note UI or
exercise note actions.

The smoke test also exercises Worka's automatic `/issue` enrollment and restores
the resulting identity from a private temporary file. Enrollment and the DSH
process adapter have focused TypeScript regressions under `tests/remote-access`.
The smoke test now runs the `RemoteConnection` coordinator: its online state
requires a round-trip challenge, and it exercises real HTTPS traffic after a
simulated failed UDP probe. The plugin management RPC and owner settings UI are wired.

Local verification includes the focused Go tests, the real relay smoke in an
isolated network, and separate browser checks for Workbench/native conversations,
owner pairing/revocation, original shared views and scoped previews. Consult
[the current acceptance record](../../docs/remote-access-and-live-sharing.md) for
which checks use real transport and which substitute external boundaries.
Public certificate issuance and real mobile cellular access remain unverified.
The shared data-note browser check now also verifies state edits, revision
conflicts, preserved drafts, and annotation delivery into the fixed owner inbox
including lost-receipt retry deduplication. The original compiled
data-note view has separate local browser acceptance for mobile/desktop sizes,
light/dark themes, live projection updates, independent scroll, refresh, opaque
iframe isolation and revocation. This is not real mobile-network acceptance.

After building the web assets, run that opt-in check against an activated
**disposable** data-note output directory (containing `index.html` and its bundles):

```sh
bun build tests/remote-access/share-browser.node.ts --target=node --external=playwright-core --outfile=.verification/share-browser.mjs
node .verification/share-browser.mjs /absolute/path/to/disposable-note/output
```

Set `WORKA_TEST_CHROME` to an installed Chrome executable if the macOS default is
not applicable. Screenshots are written under `.verification`.


Owner transport tests run real Node HTTP, event streams and upgraded sockets:
`bun test tests/remote-access/owner-gateway.test.ts`. The opt-in
`tests/remote-access/owner-browser.node.ts` checks the pairing page, approval,
HttpOnly session and revocation against an isolated shell. It does **not** claim
full native-conversation acceptance. Public and local owner credentials are
separate, and DSH launch/cookie credentials remain in the loopback proxy.

### Framed HTTPS relay carrier

Both endpoints request and acknowledge X-Worka-Relay-Framing: length-v1 on the
existing Upgrade: udp-relay connection. A confirmed carrier uses an unsigned
two-byte big-endian length followed by exactly one UDP payload (1..4096 bytes).
ReadFull preserves boundaries across arbitrary TCP splitting/coalescing; short
writes are completed. Invalid/truncated frames close the tunnel and both
forwarding loops drain. HTTP upgrade bytes buffered on either end are retained.
The explicit deadline reset is defensive: Go 1.27.1 already clears deadlines
during Hijack, so this is not a proven cause of previous disconnections.

Both peers must explicitly send the length-v1 framing header. Missing, duplicate,
or unknown framing is rejected; upgrade both relay and client before using HTTPS.
A safe JSON stderr event relay_carrier records framing length-v1.
Stdout remains the single registration protocol. Binary provenance alone does
not prove which carrier was actually negotiated.

Use build-client.py and build-relay.py, including desktop build callers; raw
go build ./cmd/worka-tunnel selects unmodified upstream and does not include this
fix. The desktop locked source copy and package audit bind overlay and binary.
Python 3 is a build dependency only. Phone browser access needs no new account.
