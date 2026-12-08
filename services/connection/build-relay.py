#!/usr/bin/env python3
"""Build/test the pinned relay with a hash-checked SNI and framed carrier overlays."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
from carrier_overlay import apply_carrier


def run(go, *arguments, **options):
    return subprocess.run([go, *arguments], check=True, **options)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--go', default='go')
    parser.add_argument('--output', type=Path)
    parser.add_argument('--test', action='store_true')
    args = parser.parse_args()
    if not args.output and not args.test:
        parser.error('Specify --output and/or --test')
    root = Path(__file__).resolve().parent
    overlay = root / 'relay-overlay'
    provenance = json.loads((overlay / 'upstream.json').read_text())
    result = run(args.go, 'list', '-mod=readonly', '-m', '-json', 'github.com/ntnj/tunwg',
                 cwd=root, capture_output=True, text=True)
    replacement = json.loads(result.stdout)['Replace']
    if (replacement['Path'], replacement['Version']) != (provenance['module'], provenance['version']):
        raise ValueError('Relay overlay requires the exact pinned upstream module')
    source = Path(replacement['Dir']) / provenance['file']
    if hashlib.sha256(source.read_bytes()).hexdigest() != provenance['sha256']:
        raise ValueError('Upstream SNI source hash mismatch')
    with tempfile.TemporaryDirectory(prefix='worka-relay-overlay-') as temporary:
        # Go deliberately forbids overlays inside its shared module cache.
        # Copy the verified upstream into isolation; never modify that cache or
        # the production client's module graph. Build within the original module
        # so random temporary replacement paths do not enter build metadata.
        isolated = Path(temporary) / 'upstream'
        shutil.copytree(replacement['Dir'], isolated)
        carrier = apply_carrier(isolated, root / 'carrier-overlay')
        isolated_source = isolated / provenance['file']
        mappings = {str(isolated_source): str(overlay / 'sni_routes.go'),
                    str(isolated_source.with_name('worka_workspace_test.go')): str(overlay / 'worka_workspace_test.go')}
        manifest = Path(temporary) / 'overlay.json'
        manifest.write_text(json.dumps({'Replace': mappings}))
        if args.test:
            run(args.go, 'test', '-mod=readonly', './internal', '-run', '^TestWorkaRelay', cwd=isolated)
            run(args.go, 'test', '-mod=readonly', '-overlay=' + str(manifest),
                './tunwg', '-run', 'Test(Worka|ParseSNI|SNIProxyStaticTLS|SNIProxyRoutingAndBackendFailure)', cwd=isolated)
        if args.output:
            output = args.output.resolve()
            output.parent.mkdir(parents=True, exist_ok=True)
            run(args.go, 'build', '-mod=readonly', '-overlay=' + str(manifest), '-trimpath',
                '-ldflags=-s -w', '-o', str(output), './tunwg', cwd=isolated)
            receipt = {'format': 'worka-relay-build-v1', 'upstream': provenance,
                       'overlaySha256': hashlib.sha256((overlay / 'sni_routes.go').read_bytes()).hexdigest(),
                       'binarySha256': hashlib.sha256(output.read_bytes()).hexdigest(),
                       'features': ['exact-static-sni', 'uuid-workspace-sni', *carrier['features']], 'carrier': carrier}
            output.with_name(output.name + '.provenance.json').write_text(json.dumps(receipt, indent=2) + '\n')


if __name__ == '__main__':
    main()
