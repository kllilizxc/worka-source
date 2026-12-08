import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const bundledName = 'wechat-runtime-darwin-arm64.tar.gz';

export function validateBundledRuntimeRelease(release) {
  if (release.platform !== 'darwin' || release.arch !== 'arm64' || !/^\d+\.\d+\.\d+$/.test(release.version)
    || typeof release.archive !== 'string' || basename(release.archive) !== release.archive || release.archive !== bundledName
    || !/^[a-f0-9]{64}$/.test(release.sha256)
    || (release.url !== undefined && typeof release.url !== 'string')
    || (release.size !== undefined && (!Number.isSafeInteger(release.size) || release.size < 1))) {
    throw new Error('Invalid pinned WeChat runtime release metadata');
  }
}

function verifyBytes(bytes, release) {
  const actual = hash(bytes);
  if (actual !== release.sha256) throw new Error(`WeChat runtime archive SHA-256 mismatch: expected ${release.sha256}, got ${actual}`);
  if (release.size !== undefined && bytes.length !== release.size) throw new Error(`WeChat runtime archive size mismatch: expected ${release.size}, got ${bytes.length}`);
  return bytes;
}

/** Keep transfer retries separate from the pinned archive's integrity checks. */
async function downloadRuntime(url, release, fetchImpl) {
  const source = new URL(url);
  const label = `WeChat runtime ${release.version} (${release.platform}/${release.arch}) download from ${source.host}`;
  for (let attempt = 1; ; attempt++) {
    try {
      console.log(`${label}: attempt ${attempt}/3`);
      // This archive is over 40 MB; a healthy slow connection can exceed two minutes.
      const response = await fetchImpl(source.href, { signal: AbortSignal.timeout(900_000) });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
      }
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      const code = error?.cause?.code ?? error?.code;
      const retryable = typeof error?.status === 'number'
        ? error.status === 408 || error.status === 429 || error.status >= 500 && error.status < 600
        : error?.name === 'TimeoutError' || error?.name === 'AbortError'
          || /^(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENETUNREACH|EHOSTUNREACH|ENETDOWN|EAI_AGAIN|UND_ERR_(?:CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET))$/.test(code ?? '')
          || error?.name === 'TypeError' && !error.cause && /fetch|network|terminated/i.test(error.message);
      const reason = error instanceof Error ? error.message : String(error);
      if (!retryable || attempt === 3) {
        throw new Error(`${label} failed after ${attempt} attempt${attempt === 1 ? '' : 's'}: ${reason}`, { cause: error });
      }
      console.warn(`${label}: ${reason}; retrying`);
      await new Promise(resolve => setTimeout(resolve, attempt * 1_000));
    }
  }
}

async function downloadPinned(release, fetchImpl) {
  if (typeof release.url !== 'string') throw new Error(
    `runtime_source_missing: WeChat runtime ${release.version} (${release.platform}/${release.arch}) has no local archive or pinned download URL. `
    + `Supply the matching archive with WORKA_WECHAT_RUNTIME_ARCHIVE (SHA-256 ${release.sha256}), `
    + 'or use the pinned provider release archive. '
    + 'A clean checkout requires a published archive and its exact URL in runtime/release.json.',
  );
  const source = new URL(release.url);
  // This provider publication contains the original 0.2.11 archive, not a GitHub Release asset.
  const providerUrl = 'https://raw.githubusercontent.com/kllilizxc/worka-provider-wechat/2e87f9a9811672444b91a622930de5fd2077d1af/releases/wechat/0.1.6/any/runtime/wechat-runtime-darwin-arm64.tar.gz';
  const providerSource = release.version === '0.2.11' && source.href === providerUrl;
  if (source.protocol !== 'https:' || source.username || source.password || source.port || source.search || source.hash
    || !providerSource) {
    throw new Error('Invalid pinned WeChat runtime release URL');
  }
  return downloadRuntime(source.href, release, fetchImpl);
}

export function bundledRuntimeArchivePath(runtimeDirectory, release) {
  const name = release?.archive;
  if (typeof name !== 'string' || basename(name) !== name || name !== bundledName) {
    throw new Error('Invalid bundled runtime archive name');
  }
  return join(runtimeDirectory, name);
}

export async function verifyBundledRuntime(runtimeDirectory) {
  const release = JSON.parse(await readFile(resolve(runtimeDirectory, 'release.json'), 'utf8'));
  validateBundledRuntimeRelease(release);
  const archive = bundledRuntimeArchivePath(runtimeDirectory, release);
  const info = await lstat(archive).catch(error => {
    if (error?.code === 'ENOENT') throw new Error(`WeChat runtime release archive is missing: ${release.archive}`);
    throw error;
  });
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('WeChat runtime release archive must be a regular file');
  verifyBytes(await readFile(archive), release);
  return { archive, release };
}

/** Load an explicitly selected archive/URL first, then a sibling bundle, then the pinned release URL. */
export async function readRuntimeArchive({ runtimeDirectory, release, archive, url, fetchImpl = fetch, env = process.env } = {}) {
  release ??= JSON.parse(await readFile(resolve(runtimeDirectory, 'release.json'), 'utf8'));
  validateBundledRuntimeRelease(release);
  const selectedArchive = archive || env.WORKA_WECHAT_RUNTIME_ARCHIVE;
  const selectedUrl = url || env.WORKA_WECHAT_RUNTIME_URL;
  let bytes;
  if (selectedArchive) bytes = await readFile(resolve(selectedArchive));
  else if (selectedUrl) bytes = await downloadRuntime(selectedUrl, release, fetchImpl);
  else {
    const adjacent = bundledRuntimeArchivePath(runtimeDirectory, release);
    let exists = true;
    try {
      const info = await lstat(adjacent);
      if (!info.isFile() || info.isSymbolicLink()) throw new Error('WeChat runtime release archive must be a regular file');
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      exists = false;
    }
    if (exists) bytes = await readFile(adjacent);
    else bytes = await downloadPinned(release, fetchImpl);
  }
  return verifyBytes(Buffer.from(bytes), release);
}

/** Resolve build inputs before replacing any output; explicit overrides retain the pinned integrity checks. */
export async function prepareRuntimeArchive(runtimeDirectory, { cacheDirectory, archive, url, fetchImpl = fetch, env = process.env } = {}) {
  const release = JSON.parse(await readFile(resolve(runtimeDirectory, 'release.json'), 'utf8'));
  validateBundledRuntimeRelease(release);
  const selectedArchive = archive || env.WORKA_WECHAT_RUNTIME_ARCHIVE;
  const selectedUrl = url || env.WORKA_WECHAT_RUNTIME_URL;
  const explicit = selectedArchive || selectedUrl;
  if (!explicit) {
    try {
      await lstat(bundledRuntimeArchivePath(runtimeDirectory, release));
      return await verifyBundledRuntime(runtimeDirectory);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  if (!cacheDirectory) throw new Error('A runtime cache directory is required to stage the pinned runtime');
  const cached = join(resolve(cacheDirectory), release.archive);
  if (!explicit) {
    try {
      const info = await lstat(cached);
      if (!info.isFile() || info.isSymbolicLink()) throw new Error('Cached WeChat runtime archive must be a regular file');
      verifyBytes(await readFile(cached), release);
      return { archive: cached, release };
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  const cachedBytes = await readRuntimeArchive({ runtimeDirectory, release, archive: selectedArchive, url: selectedUrl, fetchImpl, env: {} });
  await mkdir(dirname(cached), { recursive: true, mode: 0o700 });
  const temporary = `${cached}.${randomUUID()}.partial`;
  try {
    await writeFile(temporary, cachedBytes, { mode: 0o600, flag: 'wx' });
    await rename(temporary, cached);
  } finally {
    await rm(temporary, { force: true });
  }
  return { archive: cached, release };
}

/** Populate a build output only after resolving and verifying its runtime archive. */
export async function ensureBundledRuntimeArchive(runtimeDirectory, options = {}) {
  const prepared = await prepareRuntimeArchive(runtimeDirectory, options);
  const destination = bundledRuntimeArchivePath(runtimeDirectory, prepared.release);
  if (prepared.archive === destination) return prepared;
  await mkdir(runtimeDirectory, { recursive: true });
  try { await copyFile(prepared.archive, destination, constants.COPYFILE_EXCL); }
  catch (error) { if (error?.code !== 'EEXIST') throw error; }
  return await verifyBundledRuntime(runtimeDirectory);
}
