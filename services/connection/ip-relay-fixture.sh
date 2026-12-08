#!/bin/bash
# Opt-in remote IP data-plane fixture. Owns ONLY the relay unit/ports briefly.
# TCP test APIs are loopback-only via a temporary firewall table; UDP is public.
set -euo pipefail
test "$(id -u)" = 0
public_ip=${1:?Pass this server public IPv4 address}
duration=${2:-300}
test "$duration" -ge 60 && test "$duration" -le 600
python3 - "$public_ip" <<'PY'
import ipaddress, sys
address = ipaddress.IPv4Address(sys.argv[1])
assert address.is_global, 'Expected the server public IPv4 address'
PY
systemctl is-active --quiet worka-relay.service
fixture=$(mktemp -d /tmp/worka-ip-fixture.XXXXXX)
unit=worka-ip-fixture-$$
table=worka_ip_fixture_$$
table_created=false
unit_created=false
cleanup() {
    result=$?
    trap - EXIT
    set +e
    if "$unit_created"; then systemctl stop "$unit.service"; fi
    python3 - "$fixture" <<'PY'
import json, pathlib, sys
root = pathlib.Path(sys.argv[1])
state = root / 'state/server/access_state.json'
if state.exists():
    value = json.loads(state.read_text())
    quotas = value.get('quotas', {}).values()
    print('IP_FIXTURE_METRICS', json.dumps({'peers': len(value.get('peers', {})), 'publicEndpointPeers': sum(bool(peer.get('endpoint')) and not peer['endpoint'].startswith(('127.', '[::1]')) for peer in value.get('peers', {}).values()), 'quotaRecords': len(value.get('quotas', {})), 'quotaUsageBytes': sum(item.get('used_bytes', 0) for item in quotas), 'stateMarkerPresent': (root / 'state/server/access_state.initialized').is_file()}))
PY
    if "$table_created"; then nft delete table inet "$table" || result=1; fi
    rm -rf -- "$fixture" || result=1
    if systemctl start worka-relay.service && systemctl is-active --quiet worka-relay.service; then
        printf 'IP_FIXTURE_CLOSED_PRODUCTION_RELAY_RESTORED\n'
    else
        printf 'IP_FIXTURE_CLEANUP_FAILED\n'
        result=1
    fi
    exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP
chown root:worka-relay "$fixture"
chmod 750 "$fixture"
install -d -m 700 -o worka-relay -g worka-relay "$fixture/state"
umask 077
python3 - "$fixture/environment" "$public_ip" <<'PY'
import pathlib, secrets, sys
pathlib.Path(sys.argv[1]).write_text('TUNWG_RUN_SERVER=true\nTUNWG_API=relay.worka.test\nTUNWG_IP='+sys.argv[2]+'\nTUNWG_PORT=443\nTUNWG_PATH='+str(pathlib.Path(sys.argv[1]).parent/'state')+'\nTUNWG_AUTH_SECRET='+secrets.token_hex(32)+'\nTUNWG_QUOTA_BYTES=1073741824\nTUNWG_TEST_LOCALHOST=true\n')
PY
systemctl stop worka-relay.service
nft -f - <<EOF
table inet $table {
  chain input {
    type filter hook input priority -50; policy accept;
    iifname != "lo" tcp dport { 80, 443 } drop
  }
}
EOF
table_created=true
systemd-run --quiet --collect --unit="$unit" \
    --property=User=worka-relay --property=Group=worka-relay \
    --property=AmbientCapabilities=CAP_NET_BIND_SERVICE \
    --property=CapabilityBoundingSet=CAP_NET_BIND_SERVICE \
    --property=NoNewPrivileges=true --property=ProtectSystem=strict \
    --property=ProtectHome=true --property=MemoryMax=512M \
    --property="ReadWritePaths=$fixture/state" --property=UMask=0077 \
    --property="EnvironmentFile=$fixture/environment" \
    /opt/worka-connection/current/worka-relay --json --log_level=4
unit_created=true
generation=0
printf '%s\n' "$generation" > "$fixture/generation"
printf 'IP_FIXTURE_READY %s %s\n' "$fixture" "$unit"
deadline=$((SECONDS + duration))
while test "$SECONDS" -lt "$deadline"; do
    systemctl is-active --quiet "$unit.service"
    if test -f "$fixture/restart.request"; then
        rm "$fixture/restart.request"
        timeout 15 systemctl restart "$unit.service"
        generation=$((generation + 1))
        printf '%s\n' "$generation" > "$fixture/generation"
        printf 'IP_FIXTURE_RESTARTED %s\n' "$generation"
    fi
    if test -f "$fixture/stop.request"; then exit 0; fi
    sleep .2
done
printf 'IP_FIXTURE_TIMED_OUT\n'
exit 1
