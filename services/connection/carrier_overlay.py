"""Hash-checked framed carrier patches; only isolated module copies are writable."""
import hashlib
import json
from pathlib import Path
import subprocess

MODULE = 'github.com/tiann/tunwg'
VERSION = 'v0.0.0-20260908100717-7d13cc77ae8a'
SUM = 'h1:8+FB1YHVHUljbJV95NDZWrPds/tEylxTg2o3c/sn74g='
FEATURES = ['framed-https-v1', 'buffered-upgrade', 'upgrade-deadline-clear',
            'relay-capacity-idle', 'debug-logger-gated']

def pinned_upstream(root, go):
    result = subprocess.run([go, 'list', '-mod=readonly', '-m', '-json', 'github.com/ntnj/tunwg'],
                            cwd=root, check=True, capture_output=True, text=True)
    replacement = json.loads(result.stdout)['Replace']
    if (replacement['Path'], replacement['Version'], replacement.get('Sum')) != (MODULE, VERSION, SUM):
        raise ValueError('Carrier requires the exact checksummed upstream module')
    return Path(replacement['Dir'])

def overlay_hashes(overlay):
    return {p.name: hashlib.sha256(p.read_bytes()).hexdigest()
            for p in sorted(overlay.iterdir()) if p.is_file()}

def apply_carrier(isolated, overlay):
    provenance = json.loads((overlay / 'upstream.json').read_text())
    if (provenance['module'], provenance['version'], provenance['sum']) != (MODULE, VERSION, SUM):
        raise ValueError('Invalid carrier upstream provenance')
    for name, expected in provenance['files'].items():
        if hashlib.sha256((isolated / name).read_bytes()).hexdigest() != expected:
            raise ValueError('Carrier upstream source hash mismatch: ' + name)
    for directory in [isolated, isolated / 'internal', isolated / 'tunwg']:
        directory.chmod(directory.stat().st_mode | 0o200)
    listener = isolated / 'listener.go'
    source = listener.read_text()
    marker = 'func establishRelay() (string, error) {'
    if source.count(marker) != 1:
        raise ValueError('Unexpected client relay source')
    source = source[:source.index(marker)] + (overlay / 'client-relay.fragment').read_text()
    source = source.replace('\t"bufio"\n', '', 1)
    listener.chmod(listener.stat().st_mode | 0o200)
    listener.write_text(source)
    server = isolated / 'tunwg/tunwgs.go'
    source = server.read_text()
    logger = '\tgo internal.BackgroundLogger(10 * time.Second)\n'
    if source.count(logger) != 1:
        raise ValueError('Unexpected server debug logger source')
    source = source.replace(logger,
        '\tif slog.Default().Enabled(context.Background(), slog.LevelDebug) {\n'
        '\t\tgo internal.BackgroundLogger(10 * time.Second)\n\t}\n', 1)
    start = source.index('\tmux.HandleFunc("/relay",')
    end = source.index('\treturn mux\n', start)
    server.chmod(server.stat().st_mode | 0o200)
    server.write_text(source[:start] + (overlay / 'server-relay.fragment').read_text() + source[end:])
    for name in ['relay_framed.go', 'relay_framed_test.go', 'relay_limits_test.go']:
        (isolated / 'internal' / name).write_bytes((overlay / name).read_bytes())
    (isolated / 'tunwg/worka_relay_test.go').write_bytes((overlay / 'relay_server_test.go').read_bytes())
    return {'format': 'worka-framed-carrier-v1', 'upstream': provenance,
            'overlaySha256': overlay_hashes(overlay), 'features': FEATURES}
