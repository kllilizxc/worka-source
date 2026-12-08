import { getCACertificates, setDefaultCACertificates } from 'node:tls';

/** Retain Node's configured trust roots and add roots trusted by the OS. */
export function trustSystemCertificates() {
  setDefaultCACertificates([...new Set([...getCACertificates('default'), ...getCACertificates('system')])]);
}
