#!/usr/bin/env python3
"""Private systemd relay snapshots and domain changes; no credential output."""
import argparse
from contextlib import contextmanager
from dataclasses import dataclass
import fcntl
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import socket
import stat
import subprocess
import tempfile
import time
import uuid


@dataclass
class Layout:
    root: Path = Path('/')

    def path(self, name):
        return self.root / name

    @property
    def environment(self):
        return self.path('etc/worka-connection/relay.env')

    @property
    def state(self):
        return self.path('var/lib/worka-connection')

    @property
    def backups(self):
        return self.path('var/backups/worka-connection')


class Service:
    def run(self, *args, check=True):
        return subprocess.run(['systemctl', *args, 'worka-relay.service'],
                              check=check, capture_output=True, timeout=30)

    def active(self):
        return self.run('is-active', '--quiet', check=False).returncode == 0

    def stop(self):
        self.run('stop')

    def start(self):
        self.run('start')
        for _ in range(40):
            if self.active():
                try:
                    for port in (80, 443):
                        with socket.create_connection(('127.0.0.1', port), timeout=.5):
                            pass
                    return
                except OSError:
                    pass
            time.sleep(.25)
        raise RuntimeError('Relay did not become active and listen on TCP 80/443')


@contextmanager
def paused(service):
    active = service.active()
    try:
        service.stop()
        yield
    finally:
        if active:
            service.start()


def private_write(path, content):
    descriptor, temporary = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(descriptor, 'wb') as file:
            file.write(content)
            file.flush()
            os.fsync(file.fileno())
        os.replace(temporary, path)
        descriptor = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)
    finally:
        Path(temporary).unlink(missing_ok=True)


def files(directory):
    result = []
    for path in sorted(directory.rglob('*')):
        if path.is_symlink() or not (path.is_dir() or path.is_file()):
            raise ValueError('Snapshot trees must contain only directories and regular files')
        if path.is_file():
            result.append(path)
    return result


def restore_metadata(path):
    metadata = path.stat()
    return {'restoreMode': stat.S_IMODE(metadata.st_mode),
            'uid': metadata.st_uid, 'gid': metadata.st_gid}


def state_pair(directory):
    state = directory / 'server/access_state.json'
    marker = directory / 'server/access_state.initialized'
    if not state.is_file() or not marker.is_file():
        raise ValueError('Initialized access state and marker must both be present')
    value = json.loads(state.read_text())
    if str(value.get('version')) != marker.read_text().strip():
        raise ValueError('Access state and initialized marker disagree')


def snapshot(layout):
    """Caller holds the operator lock and has stopped the relay."""
    state_pair(layout.state)
    layout.backups.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(layout.backups, 0o700)
    destination = Path(tempfile.mkdtemp(prefix='snapshot-', dir=layout.backups))
    try:
        sources = {
            'configuration': layout.environment.parent,
            'state': layout.state,
        }
        records, directories = {}, {}
        for prefix, source in sources.items():
            directories[prefix] = restore_metadata(source)
            for directory in source.rglob('*'):
                if directory.is_dir() and not directory.is_symlink():
                    directories[str(Path(prefix) / directory.relative_to(source))] = restore_metadata(directory)
            for file in files(source):
                target = destination / prefix / file.relative_to(source)
                target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                shutil.copyfile(file, target)
                os.chmod(target, 0o600)
                records[str(target.relative_to(destination))] = {
                    'sha256': hashlib.sha256(target.read_bytes()).hexdigest(),
                    **restore_metadata(file),
                }
            for name in directories:
                (destination / name).mkdir(parents=True, exist_ok=True, mode=0o700)
        deployment_files = {
            'unit/worka-relay.service': layout.path('etc/systemd/system/worka-relay.service'),
            'binary/worka-relay': layout.path('opt/worka-connection/current/worka-relay').resolve(strict=True),
        }
        provenance = layout.path('opt/worka-connection/current/worka-relay.provenance.json')
        if provenance.is_file():
            deployment_files['binary/worka-relay.provenance.json'] = provenance
        for name, source in deployment_files.items():
            target = destination / name
            target.parent.mkdir(mode=0o700, exist_ok=True)
            shutil.copyfile(source, target)
            os.chmod(target, 0o600)
            directories[str(target.parent.relative_to(destination))] = restore_metadata(source.parent)
            records[name] = {'sha256': hashlib.sha256(target.read_bytes()).hexdigest(),
                             **restore_metadata(source)}
        for name in directories:
            os.chmod(destination / name, 0o700)
        private_write(destination / 'manifest.json', json.dumps({'version': 2, 'files': records, 'directories': directories}).encode())
        verify_snapshot(destination)
        return destination
    except BaseException:
        shutil.rmtree(destination)
        raise


def verify_snapshot(directory):
    if directory.is_symlink() or stat.S_IMODE(directory.stat().st_mode) != 0o700:
        raise ValueError('Snapshot root must be a private real directory')
    manifest = json.loads((directory / 'manifest.json').read_text())
    records = manifest['files']
    if manifest.get('version') != 2 or not records:
        raise ValueError('Invalid snapshot manifest')
    actual = {str(file.relative_to(directory)) for file in files(directory)}
    if actual != set(records) | {'manifest.json'}:
        raise ValueError('Snapshot file set differs from its manifest')
    directories = manifest.get('directories', {})
    actual_directories = {str(path.relative_to(directory)) for path in directory.rglob('*') if path.is_dir()}
    if actual_directories != set(directories) or any(stat.S_IMODE((directory / name).stat().st_mode) != 0o700 for name in directories):
        raise ValueError('Snapshot directory set or permissions differ from its manifest')
    for name, record in records.items():
        path = directory / name
        if stat.S_IMODE(path.stat().st_mode) != 0o600 or hashlib.sha256(path.read_bytes()).hexdigest() != record['sha256']:
            raise ValueError('Snapshot content or permissions differ from its manifest')
    state_pair(directory / 'state')
    for required in ('configuration/relay.env', 'configuration/signing-secret', 'binary/worka-relay', 'unit/worka-relay.service'):
        if required not in records:
            raise ValueError('Snapshot lacks a required deployment file')
    return records


def restore_check(directory):
    """Restore into isolation, never overwrite live quotas or revocations."""
    records = verify_snapshot(directory)
    directories = json.loads((directory / 'manifest.json').read_text())['directories']
    with tempfile.TemporaryDirectory(prefix='restore-check-', dir=directory.parent) as temporary:
        root = Path(temporary)
        for name, record in records.items():
            target = root / name
            target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            shutil.copyfile(directory / name, target)
            os.chmod(target, record['restoreMode'])
            if os.geteuid() == 0:
                os.chown(target, record['uid'], record['gid'])
            if hashlib.sha256(target.read_bytes()).hexdigest() != record['sha256']:
                raise ValueError('Isolated restore hash mismatch')
            if stat.S_IMODE(target.stat().st_mode) != record['restoreMode']:
                raise ValueError('Isolated restore file mode mismatch')
            metadata = target.stat()
            if os.geteuid() == 0 and (metadata.st_uid, metadata.st_gid) != (record['uid'], record['gid']):
                raise ValueError('Isolated restore file ownership mismatch')
        for name, record in sorted(directories.items(), key=lambda item: len(Path(item[0]).parts), reverse=True):
            target = root / name
            target.mkdir(parents=True, exist_ok=True, mode=0o700)
            os.chmod(target, record['restoreMode'])
            if os.geteuid() == 0:
                os.chown(target, record['uid'], record['gid'])
            metadata = target.stat()
            if stat.S_IMODE(metadata.st_mode) != record['restoreMode'] or os.geteuid() == 0 and (metadata.st_uid, metadata.st_gid) != (record['uid'], record['gid']):
                raise ValueError('Isolated restore directory metadata mismatch')
        state_pair(root / 'state')
    return {'restoredInIsolation': True, 'fileCount': len(records)}


def settings(environment):
    result = {}
    for line in environment.splitlines():
        match = re.fullmatch(r'(TUNWG_(?:API|IP|PORT|AUTH_SECRET|SSL_EMAIL))=(.*)', line)
        if match:
            if match[1] in result:
                raise ValueError('Duplicate managed environment setting')
            parsed = shlex.split(match[2])
            if len(parsed) != 1:
                raise ValueError('Managed environment settings must occupy one line')
            result[match[1]] = parsed[0]
    if not all(result.get(key) for key in ('TUNWG_API', 'TUNWG_IP', 'TUNWG_PORT', 'TUNWG_AUTH_SECRET')):
        raise ValueError('Required relay settings are missing')
    ipaddress.IPv4Address(result['TUNWG_IP'])
    if result['TUNWG_PORT'] != '443':
        raise ValueError('This deployment requires UDP port 443')
    return result


def candidate(environment, domain):
    if (len(domain) > 253 or domain != domain.lower() or '.' not in domain
            or not all(re.fullmatch(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?', label) for label in domain.split('.'))):
        raise ValueError('Expected a lowercase DNS hostname without URL, wildcard or port')
    try:
        ipaddress.ip_address(domain)
    except ValueError:
        pass
    else:
        raise ValueError('Domain routing requires a DNS hostname, not an IP address')
    settings(environment)
    replacement = re.sub(r'^TUNWG_API=.*$', 'TUNWG_API=' + domain, environment, flags=re.MULTILINE)
    validate_routes(replacement)
    return replacement


def environment_value(environment, key):
    pattern = r'^' + re.escape(key) + r'=("(?:[^"\\]|\\.)*"|\'[^\']*\'|[^\n]*)$'
    matches = list(re.finditer(pattern, environment, re.MULTILINE))
    if len(matches) > 1:
        raise ValueError('Duplicate route environment setting')
    if not matches:
        return '', None
    values = shlex.split(matches[0][1])
    if len(values) != 1:
        raise ValueError('Invalid route environment quoting')
    return values[0], matches[0]


def replace_environment(environment, key, value):
    _, match = environment_value(environment, key)
    # EnvironmentFile supports quoted values over multiple lines. Preserve an
    # actual newline, rather than relying on shell or JSON escape semantics.
    assignment = key + '="' + value.replace('\\', '\\\\').replace('"', '\\"') + '"'
    if match:
        return environment[:match.start()] + assignment + environment[match.end():]
    return environment.rstrip('\n') + '\n' + assignment + '\n'


def dns_host(value):
    if not isinstance(value, str):
        raise ValueError('Route hostname must be a DNS name')
    # Reuse the same hostname grammar without requiring a real environment.
    candidate_environment = 'TUNWG_API=relay.invalid\nTUNWG_IP=203.0.113.8\nTUNWG_PORT=443\nTUNWG_AUTH_SECRET=validation\n'
    candidate(candidate_environment, value)
    return value


def overlaps(left, right):
    return left == right or left.endswith('.' + right) or right.endswith('.' + left)


def loopback_tls_target(value):
    if not isinstance(value, str) or not re.fullmatch(r'(?:127\.0\.0\.1|\[::1\]):[1-9][0-9]{0,4}', value):
        raise ValueError('Cloud TLS target requires a dedicated loopback port')
    port = int(value.rsplit(':', 1)[1])
    if port > 65535 or port in (80, 443):
        raise ValueError('Cloud TLS target cannot use a public relay port')
    return value


def static_routes(environment):
    raw, _ = environment_value(environment, 'TUNWG_SNI_ROUTES')
    routes = {}
    for line in raw.splitlines():
        if not line.strip():
            continue
        host, separator, target = line.strip().partition('=')
        # Do not change existing targets or expand the upstream's exact routes.
        if not separator or not host or host in routes or not target:
            raise ValueError('Invalid or duplicate static route')
        routes[host] = target
    return routes


def validate_routes(environment):
    api = settings(environment)['TUNWG_API']
    routes = static_routes(environment)
    suffix, _ = environment_value(environment, 'TUNWG_WORKSPACE_SUFFIX')
    target, _ = environment_value(environment, 'TUNWG_WORKSPACE_TARGET')
    for host in routes:
        # This grammar is equivalent to candidate(), without recursive routing.
        if (host != host.lower() or '.' not in host or len(host) > 253
                or not all(re.fullmatch(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?', label) for label in host.split('.'))
                or host == api or host.endswith('.' + api)):
            raise ValueError('Static host overlaps relay namespace or is not canonical')
    if suffix or target:
        if (len(suffix) > 216 or suffix != suffix.lower() or '.' not in suffix
                or not all(re.fullmatch(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?', label) for label in suffix.split('.'))):
            raise ValueError('Workspace suffix must be canonical and leave room for a UUID')
        try:
            ipaddress.ip_address(suffix)
        except ValueError:
            pass
        else:
            raise ValueError('Workspace suffix cannot be an IP address')
        loopback_tls_target(target)
        if overlaps(suffix, api) or any(overlaps(host, suffix) for host in routes):
            raise ValueError('Workspace namespace overlaps another route')
    return routes


def route_candidate(environment, configuration):
    if not isinstance(configuration, dict) or set(configuration) - {'enabled', 'portalHost', 'workspaceSuffix', 'tlsTarget', 'proxyProtocol'}:
        raise ValueError('Invalid cloud route configuration')
    enabled = configuration.get('enabled', True)
    if not isinstance(enabled, bool):
        raise ValueError('Cloud enabled must be boolean')
    routes = validate_routes(environment)
    owned, _ = environment_value(environment, 'WORKA_CLOUD_PORTAL_HOST')
    if owned:
        routes.pop(owned, None)
    if enabled:
        if set(configuration) - {'enabled', 'proxyProtocol'} != {'portalHost', 'workspaceSuffix', 'tlsTarget'}:
            raise ValueError('Cloud route requires portalHost, workspaceSuffix and tlsTarget')
        if configuration.get('proxyProtocol', True) is not True:
            raise ValueError('Cloud TLS backend requires PROXY protocol')
        portal = dns_host(configuration['portalHost'])
        suffix = dns_host(configuration['workspaceSuffix'])
        target = loopback_tls_target(configuration['tlsTarget'])
        proxy, _ = environment_value(environment, 'TUNWG_SNI_PROXY_PROTOCOL')
        if routes and proxy.lower() != 'true':
            raise ValueError('Existing static backends must already support PROXY protocol')
        if portal in routes or overlaps(portal, settings(environment)['TUNWG_API']) or overlaps(portal, suffix):
            raise ValueError('Cloud portal conflicts with an existing namespace')
        routes[portal] = target
    else:
        if set(configuration) != {'enabled'}:
            raise ValueError('Disable cloud with only enabled=false')
        portal = suffix = target = ''
    replacement = environment
    values = {'TUNWG_SNI_ROUTES': '\n'.join(host + '=' + target for host, target in routes.items()),
              'TUNWG_WORKSPACE_SUFFIX': suffix, 'TUNWG_WORKSPACE_TARGET': target,
              'WORKA_CLOUD_PORTAL_HOST': portal}
    if enabled:
        values['TUNWG_SNI_PROXY_PROTOCOL'] = 'true'
    for key, value in values.items():
        replacement = replace_environment(replacement, key, value)
    validate_routes(replacement)
    return replacement, enabled, target


def apply_environment(layout, service, previous, replacement):
    with paused(service):
        backup = snapshot(layout)
        try:
            private_write(layout.environment, replacement)
            service.start()
        except BaseException:
            service.stop()
            private_write(layout.environment, previous)
            raise
    return backup


def configure_routes(layout, service, configuration, dry_run=False):
    previous = layout.environment.read_bytes()
    replacement, enabled, target = route_candidate(previous.decode(), configuration)
    if enabled:
        binary = layout.path('opt/worka-connection/current/worka-relay')
        manifest = binary.with_name(binary.name + '.provenance.json')
        if not manifest.is_file():
            raise ValueError('Install the Worka relay build and provenance before enabling cloud routes')
        receipt = json.loads(manifest.read_text())
        if (receipt.get('format') != 'worka-relay-build-v1' or 'uuid-workspace-sni' not in receipt.get('features', [])
                or receipt.get('binarySha256') != hashlib.sha256(binary.read_bytes()).hexdigest()):
            raise ValueError('Relay binary does not match its workspace-routing provenance')
    if dry_run:
        return {'configurationValid': True, 'cloudEnabled': enabled, 'activated': False, 'publicTlsVerified': False}
    if enabled:
        host, port = target.rsplit(':', 1)
        with socket.create_connection((host.strip('[]'), int(port)), timeout=2):
            pass
    backup = apply_environment(layout, service, previous, replacement.encode())
    return {'activated': True, 'cloudEnabled': enabled, 'snapshot': str(backup), 'publicTlsVerified': False}


def upgrade(layout, service, binary, provenance):
    if binary.is_symlink() or provenance.is_symlink():
        raise ValueError('Upgrade inputs must be regular release files')
    content = binary.read_bytes()
    receipt = json.loads(provenance.read_text())
    digest = hashlib.sha256(content).hexdigest()
    if (receipt.get('format') != 'worka-relay-build-v1' or receipt.get('binarySha256') != digest
            or 'uuid-workspace-sni' not in receipt.get('features', [])):
        raise ValueError('Upgrade binary and provenance disagree')
    # All supported production relay targets are Linux ELF binaries.
    if content[:4] != b'\x7fELF':
        raise ValueError('Expected a Linux relay binary')
    current = layout.path('opt/worka-connection/current')
    if not current.is_symlink() or not service.active():
        raise ValueError('Upgrade requires an active relay with a versioned current symlink')
    previous = os.readlink(current)
    releases = current.parent / 'releases'
    releases.mkdir(exist_ok=True, mode=0o755)
    destination = releases / digest
    if destination.exists():
        if destination.is_symlink() or (destination / 'worka-relay').read_bytes() != content:
            raise ValueError('Existing release does not match the upgrade')
        if json.loads((destination / 'worka-relay.provenance.json').read_text()) != receipt:
            raise ValueError('Existing release provenance does not match the upgrade')
    else:
        destination.mkdir(mode=0o755)
        private_write(destination / 'worka-relay', content)
        os.chmod(destination / 'worka-relay', 0o755)
        private_write(destination / 'worka-relay.provenance.json', json.dumps(receipt).encode())
        os.chmod(destination / 'worka-relay.provenance.json', 0o644)
    # The CLI's private umask applies even to mkdir(mode=0755). This directory
    # contains only public release files and must be traversable by relay's user.
    os.chmod(destination, 0o755)

    def point(target):
        temporary = current.with_name('current-' + uuid.uuid4().hex)
        try:
            temporary.symlink_to(target)
            os.replace(temporary, current)
        finally:
            temporary.unlink(missing_ok=True)

    with paused(service):
        backup = snapshot(layout)
        try:
            point('releases/' + digest)
            service.start()
        except BaseException:
            service.stop()
            point(previous)
            raise
    return {'upgraded': True, 'binarySha256': digest, 'snapshot': str(backup), 'publicTlsVerified': False}


def check_dns(domain, expected_ip):
    for host in (domain, 'probe-' + uuid.uuid4().hex + '.' + domain):
        addresses = {item[4][0] for item in socket.getaddrinfo(host, 443, socket.AF_INET, socket.SOCK_STREAM)}
        if addresses != {expected_ip}:
            raise ValueError('Relay domain and wildcard must resolve only to the configured IPv4 address')


def configure(layout, service, domain, dry_run=False, dns_check=check_dns):
    previous = layout.environment.read_bytes()
    replacement = candidate(previous.decode(), domain).encode()
    current = settings(previous.decode())
    if dry_run:
        return {'configurationValid': True, 'domain': domain, 'activated': False, 'dnsChecked': False}
    dns_check(domain, current['TUNWG_IP'])
    backup = apply_environment(layout, service, previous, replacement)
    return {'activated': True, 'snapshot': str(backup), 'publicTlsVerified': False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest='command', required=True)
    sub.add_parser('backup')
    check = sub.add_parser('restore-check')
    check.add_argument('snapshot', type=Path)
    change = sub.add_parser('configure')
    change.add_argument('--domain', required=True)
    change.add_argument('--dry-run', action='store_true')
    routes = sub.add_parser('routes')
    routes.add_argument('--config', required=True, type=Path)
    routes.add_argument('--dry-run', action='store_true')
    release = sub.add_parser('upgrade')
    release.add_argument('--binary', required=True, type=Path)
    release.add_argument('--provenance', required=True, type=Path)
    args = parser.parse_args()
    if os.geteuid() != 0:
        parser.error('Run as root on the relay server')
    os.umask(0o077)
    layout, service = Layout(), Service()
    with open('/run/lock/worka-relay-admin.lock', 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if args.command == 'backup':
            with paused(service):
                result = {'snapshot': str(snapshot(layout))}
        elif args.command == 'restore-check':
            result = restore_check(args.snapshot)
        elif args.command == 'routes':
            result = configure_routes(layout, service, json.loads(args.config.read_text()), args.dry_run)
        elif args.command == 'upgrade':
            result = upgrade(layout, service, args.binary, args.provenance)
        else:
            result = configure(layout, service, args.domain, args.dry_run)
        print(json.dumps(result))


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        # Command output and environment content may contain credentials.
        print(json.dumps({'ok': False, 'error': str(error) if isinstance(error, (ValueError, RuntimeError)) else type(error).__name__}))
        raise SystemExit(1)
