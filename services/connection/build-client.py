#!/usr/bin/env python3
"""Build the fixed client with verified carrier sources in a disposable module."""
import argparse
import hashlib
import json
import os
import re
from pathlib import Path
import shutil
import subprocess
import tempfile
from carrier_overlay import apply_carrier, pinned_upstream

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--go', default='go')
    parser.add_argument('--output', type=Path)
    parser.add_argument('--test', action='store_true')
    parser.add_argument('--test-local-tls', action='store_true')
    parser.add_argument('--ldflags', default='-s -w')
    args = parser.parse_args()
    if not args.output and not args.test:
        parser.error('Specify --output and/or --test')
    root = Path(__file__).resolve().parent
    upstream = pinned_upstream(root, args.go)
    env = {**os.environ, 'CGO_ENABLED':'0', 'GOFLAGS':'', 'GOWORK':'off', 'GOENV':'off',
           'GOTOOLCHAIN':'local', 'GOTELEMETRY':'off'}
    def run(*arguments, cwd, capture=False, native=False):
        host = {k:v for k,v in env.items() if not native or k not in ['GOOS','GOARCH','GOARM64']}
        return subprocess.run([args.go, *arguments], cwd=cwd, env=host, check=True,
                              capture_output=capture, text=capture)
    with tempfile.TemporaryDirectory(prefix='worka-client-carrier-') as temporary:
        project = Path(temporary) / 'client'
        project.mkdir()
        shutil.copytree(root / 'cmd', project / 'cmd')
        shutil.copy2(root / 'go.sum', project / 'go.sum')
        original = (root / 'go.mod').read_text()
        pinned = 'replace github.com/ntnj/tunwg => github.com/tiann/tunwg v0.0.0-20260908100717-7d13cc77ae8a'
        if original.count(pinned) != 1:
            raise ValueError('Client source must retain its exact original dependency pin')
        (project / 'go.mod').write_text(original.replace(pinned, 'replace github.com/ntnj/tunwg => ./.worka-carrier-upstream'))
        isolated = project / '.worka-carrier-upstream'
        shutil.copytree(upstream, isolated)
        carrier = apply_carrier(isolated, root / 'carrier-overlay')
        if args.test:
            run('test','-mod=readonly','./internal','-run','^TestWorkaRelay','-count=1',cwd=isolated,native=True)
            run('test','-mod=readonly','./tunwg','-run','^TestWorkaRelay','-count=1',cwd=isolated,native=True)
            run('test','-mod=readonly','-tags=','./cmd/worka-tunnel',cwd=project,native=True)
        if args.output:
            output = args.output.resolve()
            output.parent.mkdir(parents=True, exist_ok=True)
            flags = ['build','-mod=readonly','-trimpath','-buildvcs=false',
                     '-tags=worka_local_test' if args.test_local_tls else '-tags=',
                     '-ldflags=' + args.ldflags]
            run(*flags,'-o',str(output),'./cmd/worka-tunnel',cwd=project)
            info = run('version','-m',str(output),cwd=project,capture=True).stdout
            info = re.sub(r'^[^\n]*:\s*(go[^\n]+)\n', r'\1\n', info)
            receipt = {'format':'worka-client-build-v1','binarySha256':hashlib.sha256(output.read_bytes()).hexdigest(),
                       'carrier':carrier,'production':not args.test_local_tls,
                       'clientSourceSha256':{p.name:hashlib.sha256(p.read_bytes()).hexdigest()
                         for p in sorted((root/'cmd/worka-tunnel').glob('*.go'))},
                       'goModSha256':hashlib.sha256((root/'go.mod').read_bytes()).hexdigest(),
                       'goSumSha256':hashlib.sha256((root/'go.sum').read_bytes()).hexdigest(),
                       'buildFlags':flags,'buildInfo':info,
                       'target':{k:run('env',k,cwd=project,capture=True).stdout.strip() for k in ['GOOS','GOARCH']}}
            output.with_name(output.name+'.provenance.json').write_text(json.dumps(receipt,indent=2)+'\n')

if __name__ == '__main__':
    main()
