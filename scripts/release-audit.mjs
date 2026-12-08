/** Fail-closed, non-extracting audit of release trees and nested tar/zip/asar payloads. */
import { lstat, readFile, readdir, readlink, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, posix } from 'node:path';
import { brotliDecompressSync, gunzipSync, inflateRawSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { AUTHORING_EXAMPLES, isReleasePath } from './release-payload.mjs';
import { createHash } from 'node:crypto';

import { SOURCE_MAP_TEXT as TEXT, mapComments, stripSourceMapComments } from '../src/runtime/source-maps.mjs';
const IMPLEMENTATION = /\.(?:tsx?|[mc]ts)$/i;
const PRIVATE_PATH = /(?:^|\/)(?:\.(?:ssh|aws|gnupg|git|harness|workbench|verification)(?:\/|$)|\.npmrc$|\.netrc$|\.pnpmfile\.cjs$|auth\.json$|credentials\.json$|connection\.json$|key[-_]?config(?:\.json)?$|keys\.json$|desktop\.log$|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$)|[^/]*\.sqlite(?:-wal|-shm)?$|[^/]*(?:^|[.-])env(?:\.[^/]*)?$|(?:private[-_]?key|[^/]+\.key)(?:\.[^/]*)?$)/i;
const DECLARATION = /\.d\.(?:ts|mts|cts)$/i;
// Crypto libraries contain PEM parser delimiters. Key material includes a body,
// either in a PEM document or escaped inside a serialized configuration string.
const PRIVATE_KEY_MATERIAL = /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:\s|\\r|\\n)+[A-Za-z0-9+/=]{32,}/;
// Complete Desktop trees include Electron, Node and native document libraries.
const MAX_BYTES = 4 * 1024 * 1024 * 1024;
const MAX_ENTRY = 512 * 1024 * 1024;
const MAX_FILES = 200_000;
const MAX_DEPTH = 8;
const fail = (path, reason) => { throw new Error(`Release payload rejected: ${path}: ${reason}`); };
function cleanPath(path) {
  const value = path.replaceAll('\\', '/');
  if (value.startsWith('/') || /^[a-z]:/i.test(value) || value.split('/').includes('..') || value.includes('\0')) fail(path, 'unsafe archive path');
  return value.replace(/^(?:\.\/)+/, '').replace(/\/$/, '');
}
function ownedPath(path, own) {
  if (own) return path.replace(/^package\//, '');
  const match = /(?:^|\/)(?:worka|node_modules\/@realiz3r\/worka)\/(.+)$/.exec(path);
  return match?.[1];
}
function sourceMapObject(value) {
  if (!value || typeof value !== 'object') return false;
  if (value.version === 3 && (Array.isArray(value.sources) || Array.isArray(value.sections))
    && (typeof value.mappings === 'string' || Array.isArray(value.sections))) return true;
  return Object.values(value).some(item => {
    if (item && typeof item === 'object') return sourceMapObject(item);
    if (typeof item === 'string' && /^[\s]*[\[{]/.test(item)) { try { return sourceMapObject(JSON.parse(item)); } catch {} }
    return false;
  });
}
function inspectText(bytes, label, privateScope) {
  const text = bytes.toString('utf8');
  if (privateScope && (PRIVATE_KEY_MATERIAL.test(text) || /\bgh[pousr]_[A-Za-z0-9]{30,}|\bsk-[A-Za-z0-9_-]{32,}/.test(text))) fail(label, 'credential-shaped content');
  if (mapComments(text, label).length || /sourceMappingURL\s*=\s*data:[^\s"'`]*[,;][A-Za-z0-9+/%=]{40,}/.test(text)) fail(label, 'sourceMappingURL directive (including inline source maps)');
  // A source-map library mentioning the property is harmless; embedded map data is not.
  if (/^[\s\uFEFF]*[\[{]/.test(text)) {
    try { if (sourceMapObject(JSON.parse(text))) fail(label, 'embedded source-map object'); }
    catch (error) { if (error.message.startsWith('Release payload rejected:')) throw error; }
  }
  if (text.includes('sourcesContent')) {
    for (const literal of text.matchAll(/"(?:\\.|[^"\\])*"/g)) {
      if (!literal[0].includes('sourcesContent')) continue;
      try {
        const decoded = JSON.parse(literal[0]);
        if (typeof decoded === 'string' && sourceMapObject(JSON.parse(decoded))) fail(label, 'embedded encoded source-map object');
      } catch (error) { if (error.message.startsWith('Release payload rejected:')) throw error; }
    }
  }
  if (/["']sourcesContent["']\s*:\s*\[/.test(text)
    && /["']version["']\s*:\s*3\b/.test(text)
    && /["'](?:mappings|sections)["']\s*:/.test(text)) fail(label, 'embedded source-map data');
}
function appleDoubleMetadata(bytes, path, label) {
  if (!path.split('/').at(-1)?.startsWith('._') || bytes.length < 4 || bytes.readUInt32BE(0) !== 0x00051607) return false;
  if (bytes.length < 26 || bytes.readUInt32BE(4) !== 0x00020000) fail(label, 'invalid AppleDouble metadata');
  const count = bytes.readUInt16BE(24), end = 26 + count * 12;
  if (end > bytes.length) fail(label, 'invalid AppleDouble entry table');
  for (let entry = 26; entry < end; entry += 12) {
    const offset = bytes.readUInt32BE(entry + 4), size = bytes.readUInt32BE(entry + 8);
    if (size && (offset < end || offset + size > bytes.length)) fail(label, 'invalid AppleDouble entry range');
  }
  return true;
}
function inspectPath(path, label, own, allowDependency = false, internalTemplates = false, wechatRuntimeBundle = false) {
  if (/\.map$/i.test(path)) fail(label, 'source map file');
  if (wechatRuntimeBundle) {
    if (PRIVATE_PATH.test(path)) fail(label, 'private runtime/configuration file');
    return;
  }
  if (own === 'desktop') {
    if (PRIVATE_PATH.test(path)) fail(label, 'private runtime/configuration file');
    if (!/^(?:dist\/|package\.json$|(?:README|LICENSE|COPYING|NOTICE)(?:[.-]|$))/.test(path)) fail(label, 'outside the Electron application allowlist');
    if (IMPLEMENTATION.test(path) && !DECLARATION.test(path)) fail(label, 'original Electron implementation source');
    return;
  }
  const local = ownedPath(path, own);
  if (local === undefined) return;
  if (/(?:^|\/)LOCAL_CHANGES\.md$/i.test(local)) fail(label, 'internal implementation change notes');
  // Installed runtime dependencies are separate third-party packages.
  if (allowDependency && /(?:^|\/)node_modules\//.test(local)) return;
  if (PRIVATE_PATH.test(local)) fail(label, 'private runtime/configuration file');
  if (/(?:^|\/)(?:\.sdk|\.build|\.cache)(?:\/|$)/.test(local)) fail(label, 'generated authoring dependency/build directory');
  // Only explicit internal desktop builds admit installed editable notes.
  // The explicitly selected root package keeps this scope; nested archives do not.
  if (!isReleasePath(local) && !(internalTemplates && /^templates\/installed-desktop\/[^/]+\//.test(local))) fail(label, 'outside the Worka release allowlist');
  const editable = /^(?:templates\/[^/]+\/|dist\/official\/[^/]+\/source\/)/.test(local);
  if (IMPLEMENTATION.test(local) && !DECLARATION.test(local) && !editable && !AUTHORING_EXAMPLES.includes(local)) fail(label, 'original Worka implementation source');
  if (/^(?:src|scripts|tests|apps|services)\//.test(local) || /^sdk\/[^/]+\/src\//.test(local)) fail(label, 'original Worka source tree');
  if (local.startsWith('plugins/') && !local.startsWith('plugins/feature-tracker/runtime/')) fail(label, 'original bundled plugin implementation');
}
function octal(bytes) {
  const text = bytes.toString('utf8').replace(/\0.*$/, '').trim();
  if (!/^[0-7]*$/.test(text)) throw new Error('Unsupported tar numeric field');
  return text ? parseInt(text, 8) : 0;
}
function pax(bytes) {
  const result = {}; let offset = 0;
  while (offset < bytes.length) {
    const space = bytes.indexOf(32, offset), length = Number(bytes.subarray(offset, space).toString());
    if (space < offset || !Number.isSafeInteger(length) || length <= 0 || offset + length > bytes.length) throw new Error('Malformed PAX header');
    const entry = bytes.subarray(space + 1, offset + length - 1).toString();
    const equal = entry.indexOf('=');
    if (equal !== -1) result[entry.slice(0, equal)] = entry.slice(equal + 1);
    offset += length;
  }
  return result;
}
function tarEntries(bytes) {
  const entries = []; let offset = 0, next = {}, global = {}, longName;
  while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512); offset += 512;
    if (header.every(value => value === 0)) break;
    const size = octal(header.subarray(124, 136)), type = String.fromCharCode(header[156] || 48);
    if (size > MAX_ENTRY || offset + size > bytes.length) throw new Error('Invalid or oversized tar entry');
    const data = bytes.subarray(offset, offset + size); offset += Math.ceil(size / 512) * 512;
    if (type === 'x' || type === 'g') { if (type === 'g') global = { ...global, ...pax(data) }; else next = pax(data); continue; }
    if (type === 'L') { longName = data.toString().replace(/\0.*$/, ''); continue; }
    const string = part => part.toString().replace(/\0.*$/, '');
    const prefix = string(header.subarray(345, 500)), raw = string(header.subarray(0, 100));
    const attributes = { ...global, ...next };
    const name = attributes.path ?? longName ?? (prefix ? prefix + '/' + raw : raw);
    next = {}; longName = undefined;
    const path = cleanPath(name);
    if (!path || type === '5') continue;
    if (type === '1' || type === '2') { entries.push({ path, link: attributes.linkpath ?? string(header.subarray(157, 257)) }); continue; }
    if (!['0', '7'].includes(type)) throw new Error(`Unsupported tar entry type ${type}: ${path}`);
    entries.push({ path, bytes: data });
  }
  if (!entries.length && !bytes.subarray(0, 512).every(value => value === 0)) throw new Error('Invalid tar archive');
  return entries;
}
function zipEntries(bytes) {
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) if (bytes.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  if (end < 0) throw new Error('Missing ZIP central directory');
  const count = bytes.readUInt16LE(end + 10); let offset = bytes.readUInt32LE(end + 16); const entries = [];
  if (count === 0xffff || offset === 0xffffffff) throw new Error('ZIP64 is not supported by the release audit');
  for (let n = 0; n < count; n++) {
    if (offset + 46 > bytes.length || bytes.readUInt32LE(offset) !== 0x02014b50) throw new Error('Malformed ZIP directory');
    const flags = bytes.readUInt16LE(offset + 8), method = bytes.readUInt16LE(offset + 10);
    const compressed = bytes.readUInt32LE(offset + 20), size = bytes.readUInt32LE(offset + 24);
    const length = bytes.readUInt16LE(offset + 28), extra = bytes.readUInt16LE(offset + 30), comment = bytes.readUInt16LE(offset + 32);
    const local = bytes.readUInt32LE(offset + 42), mode = bytes.readUInt32LE(offset + 38) >>> 16;
    const name = bytes.subarray(offset + 46, offset + 46 + length).toString();
    offset += 46 + length + extra + comment;
    const path = cleanPath(name);
    if (!path || name.endsWith('/')) continue;
    if (flags & 1) throw new Error('Encrypted ZIP entries cannot be audited');
    if (size > MAX_ENTRY || local + 30 > bytes.length || bytes.readUInt32LE(local) !== 0x04034b50) throw new Error('Invalid ZIP entry');
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    if (start + compressed > bytes.length) throw new Error('Truncated ZIP entry');
    const data = bytes.subarray(start, start + compressed);
    const unpacked = method === 0 ? data : method === 8 ? inflateRawSync(data, { maxOutputLength: MAX_ENTRY }) : undefined;
    if (!unpacked || unpacked.length !== size) throw new Error('Unsupported ZIP compression or size mismatch');
    entries.push((mode & 0xf000) === 0xa000 ? { path, link: unpacked.toString() } : { path, bytes: unpacked });
  }
  return entries;
}
function asarEntries(bytes) {
  if (bytes.length < 16) throw new Error('Truncated ASAR');
  const headerSize = bytes.readUInt32LE(4), jsonSize = bytes.readUInt32LE(12), start = 8 + headerSize;
  if (jsonSize > headerSize - 8 || start > bytes.length) throw new Error('Invalid ASAR header');
  const header = JSON.parse(bytes.subarray(16, 16 + jsonSize).toString()); const entries = [];
  function walk(files, prefix = '') {
    for (const [name, file] of Object.entries(files ?? {})) {
      const path = cleanPath(prefix + name);
      if (file.files) walk(file.files, path + '/');
      else if (file.link) entries.push({ path, link: file.link });
      else if (file.unpacked) entries.push({ path, unpacked: true });
      else {
        const offset = Number(file.offset), size = file.size;
        if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(size) || offset < 0 || size < 0 || size > MAX_ENTRY || start + offset + size > bytes.length) throw new Error('Invalid ASAR entry');
        entries.push({ path, bytes: bytes.subarray(start + offset, start + offset + size) });
      }
    }
  }
  walk(header.files); return entries;
}
function archiveKind(bytes, path) {
  if (/\.(?:7z|rar|xz|zst|zstd|bz2|lz4|lzma|dmg|iso)$/i.test(path)) fail(path, 'unsupported archive: provide an extracted release tree for audit');
  if (/\.asar$/i.test(path)) return 'asar';
  if (/\.br$/i.test(path)) return 'brotli';
  if (bytes.length >= 4 && bytes.readUInt32LE(0) === 0x04034b50 || /\.zip$/i.test(path)) return 'zip';
  if (bytes[0] === 0x1f && bytes[1] === 0x8b || /\.(?:tgz|gz)$/i.test(path)) return 'gzip';
  if (/\.tar$/i.test(path) || bytes.length > 262 && bytes.subarray(257, 262).toString() === 'ustar') return 'tar';
}
/** A prebuilt claim covers the final package inventory, not only its staging directory. */
function inspectPrebuiltInventory(manifest, paths, label, prefix = '') {
  const receipt = manifest?.workaPrebuilt;
  if (receipt === undefined) return;
  if (!receipt || receipt.schemaVersion !== 1 || !Number.isSafeInteger(receipt.packages) || receipt.packages < 0)
    fail(label, 'invalid prebuilt dependency inventory');
  const manifests = new Set([...paths].filter(path => path.startsWith(prefix + 'node_modules/')
    && /(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+\/package\.json$/.test(path)));
  if (manifests.size !== receipt.packages)
    fail(label, `prebuilt dependency inventory incomplete: declared ${receipt.packages}, packaged ${manifests.size}`);
  if (receipt.packagePaths !== undefined) {
    if (!Array.isArray(receipt.packagePaths) || receipt.packagePaths.length !== receipt.packages
      || new Set(receipt.packagePaths).size !== receipt.packagePaths.length
      || receipt.packagePaths.some(path => typeof path !== 'string' || cleanPath(path) !== path || !path.startsWith('node_modules/')))
      fail(label, 'invalid prebuilt dependency paths');
    for (const path of receipt.packagePaths)
      if (!manifests.has(prefix + path + '/package.json')) fail(label, `prebuilt dependency missing: ${path}`);
  }
  for (const name of Object.keys(manifest.dependencies ?? {}))
    if (!manifests.has(prefix + 'node_modules/' + name + '/package.json'))
      fail(label, `prebuilt dependency missing: ${name}`);
}

/** Audits extracted directories, npm archives and complete .app resource trees. */
export async function auditReleasePayload(target, options = {}) {
  const root = resolve(target), summary = { files: 0, archives: 0, bytes: 0 };
  const info = await lstat(root), workaRoot = options.workaRoot === true;
  const preparedWindowsRuntime = options.preparedWindowsRuntime === true;
  if (preparedWindowsRuntime) {
    if (!info.isDirectory() || options.allowDependencies !== true || workaRoot) fail(root, 'prepared Windows audit requires a runtime directory');
    const release = JSON.parse(await readFile(resolve(root, 'release.json'), 'utf8'));
    if (release.platform !== 'win32' || release.arch !== 'x64') fail(root, 'prepared Windows audit requires a win32/x64 runtime');
  }
  const linkRoot = info.isDirectory() ? await realpath(root) : root;
  const templateDepth = info.isFile() ? 1 : 0;
  const templateScope = depth => options.internalTemplates === true && depth === templateDepth;
  const observedTemplates = new Set();
  let rootArchiveFiles;
  async function declaredBackendArchive(bytes, path, own, entries) {
    if (!options.internalTemplates || !options.allowDependencies) return false;
    const local = ownedPath(path, own), match = /^templates\/installed-desktop\/extensions\/([^/]+)\/(.+)$/.exec(local ?? '');
    if (!match) return false;
    const prefix = `templates/installed-desktop/extensions/${match[1]}/`;
    const base = path.slice(0, path.lastIndexOf(prefix)) + prefix;
    const backendFile = async name => {
      if (rootArchiveFiles) {
        const bytes = rootArchiveFiles.get(ownedPath(base + name, own));
        if (!bytes) fail(path, 'backend receipt and manifest must be regular archive files');
        return bytes;
      }
      const file = resolve(root, base, name);
      if (!(await lstat(file)).isFile()) fail(path, 'backend receipt and manifest must be regular files');
      return readFile(file);
    };
    const receipt = JSON.parse(await backendFile('worka-extension.json'));
    const digest = value => createHash('sha256').update(value).digest('hex');
    if (receipt.schemaVersion !== 1 || receipt.files?.[match[2]] !== digest(bytes)) fail(path, 'backend archive differs from its publication receipt');
    if (['@realiz3r/worka', 'worka', 'worka-desktop'].includes(receipt.packageName)) return false;
    const manifest = await backendFile('package.json');
    if (receipt.files['package.json'] !== digest(manifest) || JSON.parse(manifest).name !== receipt.packageName) fail(path, 'backend package identity differs from its receipt');
    const member = entries.find(entry => entry.path === 'package/package.json' && entry.bytes);
    // Receipt-bound native bundles need not use npm's package/ layout.
    // They still receive private-file, credential and map inspection below.
    if (!member) return true;
    const name = JSON.parse(member.bytes).name;
    // A separately published dependency has its own namespace. Worka
    // archives still retain the ordinary implementation-source restrictions.
    return typeof name === 'string' && /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/.test(name)
      && !['@realiz3r/worka', 'worka', 'worka-desktop'].includes(name);
  }
  const runtimeArchivePath = 'dist/providers/wechat/runtime/wechat-runtime-darwin-arm64.tar.gz';
  const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
  async function inspect(bytes, path, label, own, depth = 0, privateArchive = false, wechatRuntimeSha256) {
    if (++summary.files > MAX_FILES || (summary.bytes += bytes.length) > MAX_BYTES) fail(label, 'audit resource limit exceeded');
    const local = ownedPath(path, own);
    if (templateScope(depth) && local && options.expectedTemplateFiles?.[local] !== undefined) {
      if (sha256(bytes) !== options.expectedTemplateFiles[local]) fail(label, 'bundled template differs from its staged bytes');
      observedTemplates.add(local);
    }
    const isRuntimeArchive = local === runtimeArchivePath;
    const trustedWechatRuntimeSha256 = wechatRuntimeSha256
      ?? (isRuntimeArchive ? options.trustedWechatRuntimeSha256 : undefined);
    if (isRuntimeArchive) {
      if (!/^[a-f0-9]{64}$/.test(trustedWechatRuntimeSha256 ?? '')) fail(label, 'WeChat runtime archive has no verified release pin');
      if (sha256(bytes) !== trustedWechatRuntimeSha256) fail(label, 'WeChat runtime archive differs from its verified release pin');
    }
    const isWechatRuntimeBundle = !!trustedWechatRuntimeSha256;
    inspectPath(path, label, own, options.allowDependencies === true, templateScope(depth), isWechatRuntimeBundle);
    if (privateArchive && PRIVATE_PATH.test(path)) fail(label, 'private runtime/configuration file');
    const privateScope = privateArchive || own === 'desktop' || local !== undefined && !(options.allowDependencies && /(?:^|\/)node_modules\//.test(local));
    if (!isWechatRuntimeBundle && privateScope && bytes.includes(Buffer.from('PRIVATE KEY-----')) && PRIVATE_KEY_MATERIAL.test(bytes.toString('utf8'))) fail(label, 'credential-shaped content');
    // A macOS sidecar keeps its target's suffix (including .gz), but contains
    // metadata rather than that target's format. Inspect its text for secrets/maps.
    const metadata = appleDoubleMetadata(bytes, path, label);
    const kind = metadata ? undefined : archiveKind(bytes, path);
    if (kind) {
      if (depth >= MAX_DEPTH) fail(label, 'nested archive depth exceeded');
      summary.archives++;
      let entries;
      try {
        if (kind === 'brotli') {
          await inspect(brotliDecompressSync(bytes, { maxOutputLength: MAX_ENTRY }), path.replace(/\.br$/i, ''), label + '!brotli', own, depth + 1, privateArchive, trustedWechatRuntimeSha256);
          return;
        } else if (kind === 'gzip') {
          const expanded = gunzipSync(bytes, { maxOutputLength: MAX_ENTRY });
          if (/\.(?:tar\.gz|tgz)$/i.test(path) || expanded.subarray(257, 262).toString() === 'ustar') entries = tarEntries(expanded);
          else { await inspect(expanded, path.replace(/\.gz$/i, ''), label + '!gzip', own, depth + 1, privateArchive, trustedWechatRuntimeSha256); return; }
        } else entries = kind === 'tar' ? tarEntries(bytes) : kind === 'zip' ? zipEntries(bytes) : asarEntries(bytes);
      } catch (error) { fail(label, `cannot audit archive: ${error.message}`); }
      const seen = new Set();
      if (info.isFile() && depth === 0) rootArchiveFiles = new Map(entries.filter(entry => entry.bytes && !entry.link).map(entry => [ownedPath(entry.path, own) ?? entry.path.replace(/^package\//, ''), entry.bytes]));
      const backendDependency = depth === templateDepth && await declaredBackendArchive(bytes, path, own, entries);
      const packageManifest = entries.find(entry => entry.path === 'package/package.json' && entry.bytes);
      const archiveOwnsWorka = packageManifest && ['@realiz3r/worka', 'worka'].includes(JSON.parse(packageManifest.bytes).name);
      if (packageManifest && options.allowDependencies === true) inspectPrebuiltInventory(JSON.parse(packageManifest.bytes), entries.filter(entry => entry.bytes).map(entry => entry.path), label, 'package/');
      for (const entry of entries) {
        if (seen.has(entry.path)) fail(label + '!' + entry.path, 'duplicate archive member');
        seen.add(entry.path);
        // Only the root package is the selected release namespace. Nested
        // archives cannot conceal Worka source through its template exception.
        const memberPath = entry.path;
        const localOwner = ownedPath(path, own);
        const inheritedOwner = !backendDependency && (own || localOwner !== undefined && !(options.allowDependencies && /(?:^|\/)node_modules\//.test(localOwner)));
        const memberOwner = kind === 'asar' ? 'desktop' : archiveOwnsWorka || inheritedOwner;
        const memberLabel = label + '!' + entry.path;
        const memberLocal = ownedPath(memberPath, memberOwner);
        const memberIsRuntimeArchive = memberLocal === runtimeArchivePath;
        const memberPin = memberIsRuntimeArchive ? options.trustedWechatRuntimeSha256 : trustedWechatRuntimeSha256;
        if (memberIsRuntimeArchive) {
          if (entry.link || !entry.bytes) fail(memberLabel, 'WeChat runtime archive must be a regular file');
          if (!/^[a-f0-9]{64}$/.test(memberPin ?? '')) fail(memberLabel, 'WeChat runtime archive has no verified release pin');
          if (sha256(entry.bytes) !== memberPin) fail(memberLabel, 'WeChat runtime archive differs from its verified release pin');
        }
        const memberWechatBundle = !!memberPin;
        inspectPath(memberPath, memberLabel, memberOwner, options.allowDependencies === true, templateScope(depth + 1), memberWechatBundle);
        if ((privateArchive || backendDependency) && PRIVATE_PATH.test(memberPath)) fail(memberLabel, 'private runtime/configuration file');
        if (entry.link) {
          const destination = posix.normalize(posix.join(posix.dirname(entry.path), entry.link));
          if (isAbsolute(entry.link) || destination === '..' || destination.startsWith('../')) fail(memberLabel, 'external archive link');
        } else if (entry.unpacked) {
          if (!info.isDirectory()) fail(memberLabel, 'ASAR unpacked file requires the extracted app for audit');
          const unpacked = resolve(root, path + '.unpacked', entry.path);
          await inspect(await readFile(unpacked), entry.path, memberLabel, memberOwner, depth + 1, privateArchive || backendDependency, memberPin);
        } else await inspect(entry.bytes, memberPath, memberLabel, memberOwner, depth + 1, privateArchive || backendDependency, memberPin);
      }
    } else if (metadata || TEXT.test(path) || bytes.subarray(0, 80).toString().trimStart().startsWith('{')) inspectText(bytes, label, privateScope);
  }
  const directoryFiles = new Set();
  async function walk(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = resolve(directory, entry.name), rel = relative(root, path).replaceAll('\\', '/');
      if (entry.isSymbolicLink()) {
        inspectPath(rel, rel, workaRoot, options.allowDependencies === true, options.internalTemplates === true);
        const link = await readlink(path), resolved = relative(linkRoot, await realpath(path)).replaceAll('\\', '/');
        if ((isAbsolute(link) && !preparedWindowsRuntime) || resolved === '..' || resolved.startsWith('../') || isAbsolute(resolved)) fail(rel, 'external symlink');
      } else if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) {
        directoryFiles.add(rel);
        const local = ownedPath(rel, workaRoot);
        const trustedPin = local === runtimeArchivePath ? options.trustedWechatRuntimeSha256 : undefined;
        await inspect(await readFile(path), rel, rel, workaRoot, 0, false, trustedPin);
      }
      else fail(rel, 'unsupported filesystem entry');
    }
  }
  if (info.isDirectory()) {
    await walk(root);
    if (options.allowDependencies === true) {
      const manifest = await readFile(resolve(root, 'package.json'), 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; return undefined; });
      if (manifest) inspectPrebuiltInventory(JSON.parse(manifest), directoryFiles, root);
    }
  }
  else if (info.isFile()) {
    // The archive container itself is not an entry in the Worka allowlist.
    const bytes = await readFile(root);
    if (!archiveKind(bytes, root)) fail(root, 'expected a release directory or supported archive');
    await inspect(bytes, workaRoot ? 'dist/' + root.split('/').at(-1) : root, root, workaRoot);
  } else fail(root, 'expected regular file or directory');
  const missingTemplates = Object.keys(options.expectedTemplateFiles ?? {}).filter(path => !observedTemplates.has(path));
  if (missingTemplates.length) fail(root, 'bundled template files are missing: ' + missingTemplates.join(', '));
  return summary;
}
/** Strip map files and their optional debugging directives from a generated stage only. */
export async function stripReleaseMaps(root, base = root) {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = resolve(root, entry.name);
    const local = relative(base, path).replaceAll('\\', '/');
    // Editable sources are hash-addressed update baselines. Never mutate them to
    // remove metadata; the later audit rejects a source-bearing publication.
    if (/(?:^|\/)(?:templates\/[^/]+\/|dist\/official\/[^/]+\/source\/)/.test(local)) continue;
    if (entry.isSymbolicLink()) continue;
    if (/\.map$/i.test(entry.name)) await rm(path, { recursive: true, force: true });
    else if (entry.isDirectory()) await stripReleaseMaps(path, base);
    else if (TEXT.test(path)) {
      const source = await readFile(path, 'utf8');
      const clean = stripSourceMapComments(source, path);
      if (clean !== source) await writeFile(path, clean);
    }
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const path = process.argv[2];
  if (!path) throw new Error('Usage: node scripts/release-audit.mjs <directory|tgz|zip|asar> [--worka]');
  const workaRoot = process.argv.includes('--worka');
  const trustedWechatRuntimeSha256 = workaRoot
    ? JSON.parse(await readFile(resolve(dirname(fileURLToPath(import.meta.url)), '../providers/wechat/runtime/release.json'), 'utf8')).sha256
    : undefined;
  console.log('RELEASE_PAYLOAD_AUDIT_OK', await auditReleasePayload(path, { workaRoot, trustedWechatRuntimeSha256 }));
}
