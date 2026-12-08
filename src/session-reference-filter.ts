import { isIP } from 'node:net';
import { extractSessionUris } from './session-uri-extraction';

/** Only auto-injected hints omit local addresses; explicit session.list remains unchanged. */
export function extractInjectableSessionUris(text: string): string[] {
  return [...new Set(extractSessionUris(text).filter(isInjectableUri))].slice(0, 20);
}

function isInjectableUri(uri: string): boolean {
  let hostname: string;
  try {
    const parsed = new URL(uri);
    // Parse as an HTTP authority as well so unusual numeric IPv4 spellings in
    // custom schemes receive the same canonicalization as https URLs.
    hostname = new URL(`http://${parsed.hostname}/`).hostname.toLowerCase().replace(/\.$/, '');
  } catch { return false; }
  if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')) return false;
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    const address = hostname.slice(1, -1);
    if (address === '::1') return false;
    // WHATWG URL canonicalizes mapped IPv4 addresses to the last two hex words.
    const mapped = /^::ffff:([a-f\d]{1,4}):([a-f\d]{1,4})$/.exec(address);
    if (mapped) {
      const hi = parseInt(mapped[1]!, 16), lo = parseInt(mapped[2]!, 16);
      return !privateIpv4([hi >> 8, hi & 255, lo >> 8, lo & 255]);
    }
    return true;
  }
  if (isIP(hostname) === 4) return !privateIpv4(hostname.split('.').map(Number));
  return true;
}
function privateIpv4(parts: number[]): boolean {
  const [a, b, c, d] = parts;
  return a === 127 || a === 10 || a === 172 && b !== undefined && b >= 16 && b <= 31 ||
    a === 192 && b === 168 || a === 0 && b === 0 && c === 0 && d === 0;
}
