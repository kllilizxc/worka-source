import { createPublicKey, verify } from 'node:crypto';

export type WindowsDeltaEdition = 'internal' | 'external';
export interface WindowsDeltaFile { path: string; sha256: string; size: number }
export interface WindowsDeltaOperation {
  path: string;
  /** null means that this path must not exist in the baseline. */
  oldSha256: string | null;
  /** null means deletion; otherwise bytes occupy [offset, offset + size). */
  sha256: string | null;
  size: number;
  offset?: number;
}
export interface WindowsDeltaManifest {
  format: 1;
  platform: 'win32';
  arch: 'x64';
  edition: WindowsDeltaEdition;
  baselineVersion: string;
  version: string;
  tag: string;
  backupFormat: 2;
  launcher: WindowsDeltaFile;
  baselineFiles: WindowsDeltaFile[];
  files: WindowsDeltaFile[];
  operations: WindowsDeltaOperation[];
  /** A flat, contiguous file payload, never an archive with its own paths. */
  payload: { asset: string; sha256: string; size: number };
}
export interface WindowsDeltaIdentity { baselineVersion?: string; version?: string; edition?: WindowsDeltaEdition }

export const MAX_WINDOWS_DELTA_MANIFEST = 64 * 1024 * 1024;
export const MAX_WINDOWS_DELTA_BYTES = 16 * 1024 * 1024 * 1024;
export const WINDOWS_STABLE_LAUNCHER = 'Worka.exe';
export const WINDOWS_INSTALL_METADATA = new Set(['.worka-install.ini', '.worka-install.json', '.worka-setup.ini']);
const REQUIRED_FILES = ['Worka.exe', 'Worka-runtime.exe', 'Uninstall Worka.exe', 'resources/app.asar',
  'resources/runtime/release.json', 'resources/installer-7zip/LICENSE.txt', 'resources/installer-7zip/COPYING'];
const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const integer = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= MAX_WINDOWS_DELTA_BYTES;
const version = (value: unknown): value is string => typeof value === 'string' && /^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})$/.test(value);
function exactKeys(value: unknown, required: string[], optional: string[] = []): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && required.every(key => Object.hasOwn(value, key))
    && Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}
const fail = (): never => { throw new Error('Invalid Windows delta manifest'); };
const folded = (path: string) => path.toUpperCase();

/** Windows aliases are rejected before joining a signed relative path to disk. */
export function normalizeWindowsUpdatePath(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 1024 || value !== value.normalize('NFC')
    || /[\\\x00-\x1f\x7f<>:"|?*]/.test(value) || value.startsWith('/') || value.endsWith('/')) return fail();
  for (const segment of value.split('/')) {
    if (!segment || segment === '.' || segment === '..' || /[. ]$/.test(segment)
      || /^(?:con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])(?:\.|$)/i.test(segment)) return fail();
  }
  return value;
}

export function windowsDeltaManifestName(from: string, to: string, edition: WindowsDeltaEdition): string {
  if (!version(from) || !version(to) || !['internal', 'external'].includes(edition)) return fail();
  return `Worka-${from}-to-${to}-${edition}-win-x64.delta.json`;
}
export function windowsDeltaPayloadName(from: string, to: string, edition: WindowsDeltaEdition): string {
  return windowsDeltaManifestName(from, to, edition).replace(/\.json$/, '.bin');
}

/** Validate inventory aliases and file/directory conflicts as a complete set. */
export function validateWindowsInventory(value: unknown): WindowsDeltaFile[] {
  if (!Array.isArray(value) || !value.length || value.length > 200_000) return fail();
  const paths = new Set<string>();
  let total = 0;
  for (const file of value) {
    if (!exactKeys(file, ['path', 'sha256', 'size']) || !digest(file.sha256) || !integer(file.size)) return fail();
    const path = normalizeWindowsUpdatePath(file.path), key = folded(path);
    if (WINDOWS_INSTALL_METADATA.has(path.toLowerCase()) || paths.has(key)) return fail();
    paths.add(key); total += file.size;
    if (!integer(total)) return fail();
  }
  for (const path of paths) {
    const segments = path.split('/');
    while (segments.length > 1) { segments.pop(); if (paths.has(segments.join('/'))) return fail(); }
  }
  for (const required of REQUIRED_FILES) if (!value.some(file => file.path === required)) return fail();
  return value;
}

/** No manifest operation can change a byte outside the complete signed diff. */
export function validateWindowsDelta(value: unknown, expected: WindowsDeltaIdentity = {}): WindowsDeltaManifest {
  if (!exactKeys(value, ['format', 'platform', 'arch', 'edition', 'baselineVersion', 'version', 'tag', 'backupFormat',
    'launcher', 'baselineFiles', 'files', 'operations', 'payload'])
    || value.format !== 1 || value.platform !== 'win32' || value.arch !== 'x64' || value.backupFormat !== 2
    || !['internal', 'external'].includes(value.edition) || !version(value.baselineVersion) || !version(value.version)
    || value.tag !== `v${value.version}` || expected.baselineVersion !== undefined && value.baselineVersion !== expected.baselineVersion
    || expected.version !== undefined && value.version !== expected.version || expected.edition !== undefined && value.edition !== expected.edition) return fail();
  const oldVersion = value.baselineVersion.split('.').map(Number), nextVersion = value.version.split('.').map(Number);
  const differentPart = oldVersion.findIndex((part: number, index: number) => part !== nextVersion[index]);
  if (differentPart < 0 || oldVersion[differentPart] >= nextVersion[differentPart]) return fail();
  const baseline = validateWindowsInventory(value.baselineFiles), files = validateWindowsInventory(value.files);
  const before = new Map(baseline.map(file => [file.path, file])), after = new Map(files.map(file => [file.path, file]));
  // Case-only renames and file/directory shape changes require full NSIS. In-place
  // deltas must not depend on NTFS alias or directory-removal ordering.
  const allPaths = new Map<string, string>();
  for (const file of [...baseline, ...files]) {
    const key = folded(file.path), previous = allPaths.get(key);
    if (previous !== undefined && previous !== file.path) return fail();
    allPaths.set(key, file.path);
  }
  for (const path of allPaths.keys()) {
    const segments = path.split('/');
    while (segments.length > 1) { segments.pop(); if (allPaths.has(segments.join('/'))) return fail(); }
  }
  if (!exactKeys(value.launcher, ['path', 'sha256', 'size']) || value.launcher.path !== WINDOWS_STABLE_LAUNCHER
    || !digest(value.launcher.sha256) || !integer(value.launcher.size)) return fail();
  const oldLauncher = before.get(WINDOWS_STABLE_LAUNCHER)!, newLauncher = after.get(WINDOWS_STABLE_LAUNCHER)!;
  if (oldLauncher.sha256 !== newLauncher.sha256 || oldLauncher.size !== newLauncher.size
    || value.launcher.sha256 !== oldLauncher.sha256 || value.launcher.size !== oldLauncher.size) return fail();
  if (!exactKeys(value.payload, ['asset', 'sha256', 'size']) || !digest(value.payload.sha256) || !integer(value.payload.size)
    || value.payload.asset !== windowsDeltaPayloadName(value.baselineVersion, value.version, value.edition)) return fail();
  if (!Array.isArray(value.operations) || !value.operations.length || value.operations.length > 200_000) return fail();
  const changed = new Set<string>(); let offset = 0;
  for (const operation of value.operations) {
    if (!exactKeys(operation, ['path', 'oldSha256', 'sha256', 'size'], ['offset'])) return fail();
    const path = normalizeWindowsUpdatePath(operation.path);
    if (path === WINDOWS_STABLE_LAUNCHER || changed.has(path)) return fail();
    changed.add(path);
    const oldFile = before.get(path), newFile = after.get(path);
    if ((!oldFile && !newFile) || oldFile && newFile && oldFile.sha256 === newFile.sha256 && oldFile.size === newFile.size
      || operation.oldSha256 !== (oldFile?.sha256 ?? null) || operation.sha256 !== (newFile?.sha256 ?? null)
      || operation.size !== (newFile?.size ?? 0)) return fail();
    if (newFile) {
      if (operation.offset !== offset) return fail();
      offset += newFile.size;
      if (!integer(offset)) return fail();
    } else if (operation.offset !== undefined) return fail();
  }
  if (offset !== value.payload.size) return fail();
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    const oldFile = before.get(path), newFile = after.get(path);
    const differs = oldFile?.sha256 !== newFile?.sha256 || oldFile?.size !== newFile?.size;
    if (differs !== changed.has(path)) return fail();
  }
  return value as WindowsDeltaManifest;
}

function base64(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length % 4 === 0
    && /^[A-Za-z0-9+/]+={0,2}$/.test(value) && Buffer.from(value, 'base64').toString('base64') === value;
}

/** Authenticate exact bytes before interpreting identity, file paths or offsets. */
export function parseSignedWindowsDelta(bytes: Uint8Array, publicKey: string, expected: WindowsDeltaIdentity): WindowsDeltaManifest {
  if (bytes.byteLength > MAX_WINDOWS_DELTA_MANIFEST) return fail();
  const envelope = JSON.parse(Buffer.from(bytes).toString('utf8'));
  if (!exactKeys(envelope, ['payload', 'signature']) || !base64(envelope.payload) || !base64(envelope.signature)) return fail();
  const key = createPublicKey(publicKey), payload = Buffer.from(envelope.payload, 'base64'), signature = Buffer.from(envelope.signature, 'base64');
  if (key.asymmetricKeyType !== 'ed25519' || signature.length !== 64 || !verify(null, payload, key, signature)) return fail();
  return validateWindowsDelta(JSON.parse(payload.toString('utf8')), expected);
}
