import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

// Both editions share these public artifacts. Private edition inputs and
// explicit replacements are validated separately, never sent to these sources.
const repositories = Object.freeze({
  'relay-dsh-plugin-codex': 'kllilizxc/relay-dsh-plugin-codex',
  'relay-dsh-plugin-claude': 'kllilizxc/relay-dsh-plugin-claude',
  'relay-dsh-plugin-session-import': 'kllilizxc/relay-dsh-plugin-session-import',
});

/** Plan the public part of either edition, excluding explicitly replaced trees.
 * @param {import('./public-runtime-archives.mjs').RuntimeArchiveLock} lock
 * @param {import('./public-runtime-archives.mjs').ArchivePlanOptions} [options]
 * @returns {import('./public-runtime-archives.mjs').PublicRuntimeArchive[]} */
export function planPublicRuntimeArchives(lock, { replacements = {}, dependencies } = {}) {
  if (!lock.packages?.['']) throw new Error('Desktop runtime lock has no root package');
  const selected = dependencies ?? lock.packages[''].dependencies ?? {};
  const replaced = Object.keys(replacements).map(name => {
    if (!Object.hasOwn(selected, name)) throw new Error(`Unknown runtime replacement: ${name}`);
    return `node_modules/${name}`;
  });
  for (const name of Object.keys(repositories)) {
    if (Object.hasOwn(selected, name) && !Object.hasOwn(replacements, name)
      && !lock.packages[`node_modules/${name}`])
      throw new Error(`Public runtime package missing from the lock: ${name}`);
  }
  const plan = [];
  for (const [key, entry] of Object.entries(lock.packages)) {
    // Replacements own their complete subtree. Never fetch the original package
    // or inspect its obsolete nested file dependencies as public fallbacks.
    if (replaced.some(path => key === path || key.startsWith(`${path}/node_modules/`))) continue;
    if (!entry.resolved?.startsWith('file:')) continue;
    // The Worka payload is produced by the build, never downloaded as a plugin.
    if (key === 'node_modules/@realiz3r/worka' && entry.link === true
      && /^file:(?:\.\/)?worka$/.test(entry.resolved)) continue;
    const name = key.replace(/^node_modules\//, '');
    const digest = /^file:(?:\.\/)?packages\/([a-f0-9]{64})\.tgz$/.exec(entry.resolved)?.[1];
    if (!Object.hasOwn(repositories, name) || key !== `node_modules/${name}` || !digest)
      throw new Error(`Unpublished local runtime dependency: ${key}. Add a reviewed public release source, not a local path fallback.`);
    const version = entry.version;
    if (!version || !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version)
      || lock.packages[''].dependencies?.[name] !== version || selected[name] !== version)
      throw new Error(`Public runtime version does not match the exact root pin: ${name}`);
    if (!entry.integrity || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(entry.integrity))
      throw new Error(`Public runtime archive requires a pinned SHA-512 integrity: ${name}`);
    const repository = repositories[name];
    plan.push({ name, version, repository, sha256: digest, integrity: entry.integrity,
      relativePath: `packages/${digest}.tgz`,
      url: `https://github.com/${repository}/releases/download/v${version}/${digest}.tgz` });
  }
  return plan;
}

/** An overlay install needs explicit local sources for the remaining public
 * packages; their compatibility versions do not exist in an npm registry.
 * @param {import('./public-runtime-archives.mjs').PublicRuntimeArchive[]} archives
 * @returns {Record<string, string>} */
export function publicRuntimePackageSources(archives) {
  return Object.fromEntries(archives.map(archive => [archive.name, `file:./${archive.relativePath}`]));
}

function verify(bytes, archive) {
  if (createHash('sha256').update(bytes).digest('hex') !== archive.sha256
    || `sha512-${createHash('sha512').update(bytes).digest('base64')}` !== archive.integrity)
    throw new Error(`Public runtime archive checksum mismatch: ${archive.name}@${archive.version}`);
}

async function writeAtomic(path, bytes) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.partial`;
  try {
    await writeFile(temporary, bytes, { flag: 'wx' });
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

async function readResponse(response, maxBytes) {
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw new Error(`Public runtime archive exceeds ${maxBytes} bytes`);
  }
  if (!response.body) throw new Error('Public runtime archive response has no body');
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error(`Public runtime archive exceeds ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks, size);
}

/** Download exact locked bytes anonymously. A cache is an optimization, not a
 * second source of trust. Nothing is unpacked or executed here.
 * @param {import('./public-runtime-archives.mjs').PublicRuntimeArchive[]} plan
 * @param {string} cache
 * @param {import('./public-runtime-archives.mjs').ArchiveFetchOptions} [options]
 * @returns {Promise<import('./public-runtime-archives.mjs').CachedRuntimeArchive[]>} */
export async function cachePublicRuntimeArchives(plan, cache, options = {}) {
  const fetchArchive = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 180_000;
  const maxBytes = options.maxBytes ?? 64 * 1024 * 1024;
  const request = async (url, accept) => {
    const response = await fetchArchive(url, {
      redirect: 'follow', credentials: 'omit', signal: AbortSignal.timeout(timeoutMs),
      ...(accept ? { headers: { Accept: accept } } : {}),
    });
    if (response.url && new URL(response.url).protocol !== 'https:') {
      await response.body?.cancel();
      throw new Error('Public runtime archive redirected away from HTTPS');
    }
    return response;
  };
  const cached = [];
  for (const archive of plan) {
    const path = resolve(cache, `${archive.sha256}.tgz`);
    let bytes;
    try { bytes = await readFile(path); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (bytes) {
      try { verify(bytes, archive); }
      catch { bytes = undefined; } // Repair corrupt caches from the same pinned source.
    }
    if (!bytes) {
      try {
        let response = await request(archive.url);
        if ([500, 502, 503, 504].includes(response.status)) {
          await response.body?.cancel();
          // GitHub's browser download route can fail while the same Release's
          // asset API works. Only the reviewed public repository is eligible.
          if (!Object.hasOwn(repositories, archive.name) || archive.repository !== repositories[archive.name])
            throw new Error('Public runtime archive has an unreviewed repository');
          const api = `https://api.github.com/repos/${archive.repository}/releases`;
          const metadata = await request(`${api}/tags/v${encodeURIComponent(archive.version)}`, 'application/vnd.github+json');
          if (!metadata.ok) {
            await metadata.body?.cancel();
            throw new Error(`HTTP ${metadata.status}`);
          }
          const release = JSON.parse((await readResponse(metadata, maxBytes)).toString('utf8'));
          const assets = Array.isArray(release.assets)
            ? release.assets.filter(asset => asset?.name === `${archive.sha256}.tgz`) : [];
          const asset = assets[0];
          if (release.tag_name !== `v${archive.version}` || release.draft !== false || assets.length !== 1
            || !Number.isSafeInteger(asset.id) || asset.id <= 0 || asset.state !== 'uploaded'
            || !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > maxBytes)
            throw new Error('Public runtime Release asset does not match the locked tag, name or size');
          // Ignore URLs supplied by metadata; keep the asset request on this repository.
          response = await request(`${api}/assets/${asset.id}`, 'application/octet-stream');
        }
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error(`HTTP ${response.status}`);
        }
        bytes = await readResponse(response, maxBytes);
        verify(bytes, archive);
        await writeAtomic(path, bytes);
      } catch (error) {
        throw new Error(`Cannot obtain fixed public archive ${archive.name}@${archive.version} from ${archive.url}. `
          + (error.message === 'HTTP 404' ? 'Publish the exact locked public release asset first. ' : '')
          + 'Do not substitute an upstream version or a private archive. '
          + error.message, { cause: error });
      }
    }
    cached.push({ ...archive, cachePath: path });
  }
  return cached;
}

/** Restore archives after prepare.ts clears runtime/packages, preserving npm ci
 * and the complete frozen graph, including the existing bundled dependencies.
 * @param {import('./public-runtime-archives.mjs').CachedRuntimeArchive[]} archives
 * @param {string} runtime */
export async function stagePublicRuntimeArchives(archives, runtime) {
  for (const archive of archives) {
    const bytes = await readFile(archive.cachePath);
    verify(bytes, archive); // Recheck between download and staging.
    await writeAtomic(resolve(runtime, archive.relativePath), bytes);
  }
}
