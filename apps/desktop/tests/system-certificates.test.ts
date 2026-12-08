import { test, expect } from 'bun:test';
import { getCACertificates } from 'node:tls';
import { X509Certificate } from 'node:crypto';
import { trustSystemCertificates } from '../src/system-certificates';

test('system trust augments existing roots and preserves the default certificate authorities', () => {
  const before = getCACertificates('default');
  const system = getCACertificates('system');
  trustSystemCertificates();
  const fingerprint = (cert: string) => new X509Certificate(cert).fingerprint256;
  const after = new Set(getCACertificates('default').map(fingerprint));
  expect(before.length).toBeGreaterThan(0);
  expect(before.every(cert => after.has(fingerprint(cert)))).toBe(true);
  expect(system.every(cert => after.has(fingerprint(cert)))).toBe(true);
});
