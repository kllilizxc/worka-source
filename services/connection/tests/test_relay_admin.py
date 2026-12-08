import importlib.util
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
import stat
import unittest
from unittest.mock import patch, MagicMock

spec = importlib.util.spec_from_file_location('relay_admin', Path(__file__).parents[1] / 'relay-admin.py')
admin = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = admin
spec.loader.exec_module(admin)


class RelayAdminTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.layout = admin.Layout(Path(self.temporary.name))
        content = {
            'etc/worka-connection/relay.env': 'TUNWG_API=old.example.com\nTUNWG_IP=203.0.113.8\nTUNWG_PORT=443\nTUNWG_AUTH_SECRET=private-fixture-secret\nTUNWG_SSL_EMAIL=test@example.com\nTUNWG_SNI_ROUTES="cloud.example.com=127.0.0.1:8443\npush.example.com=127.0.0.1:8444"\n',
            'etc/worka-connection/signing-secret': 'private-fixture-secret',
            'etc/systemd/system/worka-relay.service': 'fixture unit',
            'opt/worka-connection/current/worka-relay': 'fixture binary',
            'opt/worka-connection/current/worka-relay.provenance.json': json.dumps({
                'format': 'worka-relay-build-v1', 'features': ['uuid-workspace-sni'],
                'binarySha256': hashlib.sha256(b'fixture binary').hexdigest()}),
            'var/lib/worka-connection/server/access_state.json': json.dumps({'version': 1, 'quotas': {'owner': {'bytes': 42}}, 'peers': {'peer': 'owner'}}),
            'var/lib/worka-connection/server/access_state.initialized': '1\n',
            'var/lib/worka-connection/server/revoked_keys': 'revoked-fixture-key\n',
            'var/lib/worka-connection/keys/relay': 'private-fixture-key',
        }
        for name, value in content.items():
            path = self.layout.path(name)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(value)
            path.chmod(0o600)

    def service(self, fail=False):
        class Service:
            running = True
            starts = 0

            def active(inner):
                return inner.running

            def stop(inner):
                inner.running = False

            def start(inner):
                inner.starts += 1
                if fail and inner.starts == 1:
                    # Simulate state advancing during a failed new startup.
                    state = self.layout.state / 'server/access_state.json'
                    value = json.loads(state.read_text())
                    value['quotas']['owner']['bytes'] = 100
                    state.write_text(json.dumps(value))
                    raise RuntimeError('fixture startup failed')
                inner.running = True
        return Service()

    def test_backup_restores_in_isolation_and_detects_corruption(self):
        with admin.paused(self.service()):
            snapshot = admin.snapshot(self.layout)
        self.assertTrue(admin.restore_check(snapshot)['restoredInIsolation'])
        (snapshot / 'configuration/signing-secret').write_text('corrupted')
        with self.assertRaises(ValueError):
            admin.restore_check(snapshot)

    def test_missing_marker_never_resets_access_state_and_service_resumes(self):
        service = self.service()
        original = (self.layout.state / 'server/access_state.json').read_bytes()
        (self.layout.state / 'server/access_state.initialized').unlink()
        with self.assertRaises(ValueError):
            with admin.paused(service):
                admin.snapshot(self.layout)
        self.assertTrue(service.running)
        self.assertEqual((self.layout.state / 'server/access_state.json').read_bytes(), original)

    def test_failed_domain_change_restores_configuration_but_keeps_new_quotas(self):
        previous = self.layout.environment.read_bytes()
        service = self.service(fail=True)
        with self.assertRaises(RuntimeError):
            admin.configure(self.layout, service, 'relay.example.com', dns_check=lambda *_: None)
        self.assertTrue(service.running)
        self.assertEqual(self.layout.environment.read_bytes(), previous)
        self.assertEqual(json.loads((self.layout.state / 'server/access_state.json').read_text())['quotas']['owner']['bytes'], 100)
        self.assertEqual((self.layout.state / 'server/revoked_keys').read_text(), 'revoked-fixture-key\n')

    def test_configuration_preserves_secret_routes_and_dry_run_has_no_effect(self):
        previous = self.layout.environment.read_bytes()
        service = self.service()
        result = admin.configure(self.layout, service, 'relay.example.com', dry_run=True)
        self.assertFalse(result['activated'])
        self.assertEqual(self.layout.environment.read_bytes(), previous)
        self.assertEqual(service.starts, 0)
        admin.configure(self.layout, service, 'relay.example.com', dns_check=lambda *_: None)
        self.assertEqual(self.layout.environment.read_bytes(), previous.replace(b'old.example.com', b'relay.example.com'))
        self.assertTrue(service.running)
        with self.assertRaises(ValueError):
            admin.configure(self.layout, service, 'https://relay.example.com', dry_run=True)

    def cloud(self):
        return {'portalHost': 'portal.example.com', 'workspaceSuffix': 'workspaces.example.com',
                'tlsTarget': '127.0.0.1:8443', 'proxyProtocol': True}

    def test_cloud_routes_preserve_other_services_and_can_be_disabled_independently(self):
        previous = self.layout.environment.read_text() + 'TUNWG_SNI_PROXY_PROTOCOL=true\n'
        self.layout.environment.write_text(previous)
        service = self.service()
        admin.configure_routes(self.layout, service, self.cloud(), dry_run=True)
        self.assertEqual(self.layout.environment.read_text(), previous)
        self.assertEqual(service.starts, 0)
        with patch.object(admin.socket, 'create_connection', return_value=MagicMock()):
            admin.configure_routes(self.layout, service, self.cloud())
        current = self.layout.environment.read_text()
        self.assertEqual(admin.environment_value(current, 'TUNWG_AUTH_SECRET')[0], 'private-fixture-secret')
        self.assertEqual(admin.static_routes(current), {'cloud.example.com': '127.0.0.1:8443',
                         'push.example.com': '127.0.0.1:8444', 'portal.example.com': '127.0.0.1:8443'})
        with self.assertRaises(ValueError):
            admin.configure(self.layout, service, 'workspaces.example.com', dry_run=True)
        admin.configure_routes(self.layout, service, {'enabled': False})
        disabled = self.layout.environment.read_text()
        self.assertEqual(admin.static_routes(disabled), admin.static_routes(previous))
        self.assertEqual(admin.environment_value(disabled, 'TUNWG_WORKSPACE_SUFFIX')[0], '')
        self.assertEqual(admin.settings(disabled), admin.settings(previous))
        self.assertTrue(service.running)

    def test_cloud_routes_reject_overlap_and_do_not_change_proxy_for_unprepared_backends(self):
        previous = self.layout.environment.read_bytes()
        with self.assertRaises(ValueError):
            admin.configure_routes(self.layout, self.service(), self.cloud(), dry_run=True)
        self.layout.environment.write_bytes(previous + b'TUNWG_SNI_PROXY_PROTOCOL=true\n')
        for change in [{'portalHost': 'old.example.com'}, {'workspaceSuffix': 'example.com'},
                       {'workspaceSuffix': 'cloud.example.com'}, {'portalHost': 'push.example.com'},
                       {'tlsTarget': 'localhost:8443'}, {'tlsTarget': '127.0.0.1:443'},
                       {'proxyProtocol': False},
                       {'workspaceSuffix': '203.0.113.8'}, {'workspaceSuffix': 'WORKSPACES.example.com'}]:
            with self.assertRaises(ValueError):
                admin.configure_routes(self.layout, self.service(), {**self.cloud(), **change}, dry_run=True)
        self.assertEqual(self.layout.environment.read_bytes(), previous + b'TUNWG_SNI_PROXY_PROTOCOL=true\n')

    def test_cloud_route_start_failure_restores_config_without_rolling_back_revocation_or_quota(self):
        previous = self.layout.environment.read_bytes() + b'TUNWG_SNI_PROXY_PROTOCOL=true\n'
        self.layout.environment.write_bytes(previous)
        service = self.service(fail=True)
        with patch.object(admin.socket, 'create_connection', return_value=MagicMock()):
            with self.assertRaises(RuntimeError):
                admin.configure_routes(self.layout, service, self.cloud())
        self.assertTrue(service.running)
        self.assertEqual(self.layout.environment.read_bytes(), previous)
        self.assertEqual(json.loads((self.layout.state / 'server/access_state.json').read_text())['quotas']['owner']['bytes'], 100)
        self.assertEqual((self.layout.state / 'server/revoked_keys').read_text(), 'revoked-fixture-key\n')

    def test_failed_binary_upgrade_restores_pointer_and_keeps_new_quota(self):
        current = self.layout.path('opt/worka-connection/current')
        old = current.parent / 'releases/old'
        old.parent.mkdir()
        current.rename(old)
        current.symlink_to('releases/old')
        binary = self.layout.path('new-relay')
        binary.write_bytes(b'\x7fELFfixture-new-binary')
        receipt = self.layout.path('new-relay.json')
        receipt.write_text(json.dumps({'format': 'worka-relay-build-v1',
            'features': ['uuid-workspace-sni'], 'binarySha256': hashlib.sha256(binary.read_bytes()).hexdigest()}))
        previous = self.layout.environment.read_bytes()
        service = self.service(fail=True)
        old_umask = os.umask(0o077)
        try:
            with self.assertRaises(RuntimeError):
                admin.upgrade(self.layout, service, binary, receipt)
        finally:
            os.umask(old_umask)
        release = old.parent / hashlib.sha256(binary.read_bytes()).hexdigest()
        self.assertEqual(stat.S_IMODE(release.stat().st_mode), 0o755)
        self.assertEqual(current.resolve(), old.resolve())
        self.assertEqual(self.layout.environment.read_bytes(), previous)
        self.assertTrue(service.running)
        self.assertEqual(json.loads((self.layout.state / 'server/access_state.json').read_text())['quotas']['owner']['bytes'], 100)
        admin.upgrade(self.layout, service, binary, receipt)
        self.assertEqual((current / 'worka-relay').read_bytes(), binary.read_bytes())
        receipt.write_text('{}')
        with self.assertRaises(ValueError):
            admin.upgrade(self.layout, service, binary, receipt)


if __name__ == '__main__':
    unittest.main()
