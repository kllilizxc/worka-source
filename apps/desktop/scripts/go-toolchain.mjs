import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

// Official archive hashes: https://go.dev/dl/ (update both targets together).
const archives = {
  'darwin/arm64': ['go1.26.0.darwin-arm64.tar.gz', 'b1640525dfe68f066d56f200bef7bf4dce955a1a893bd061de6754c211431023'],
  'win32/x64': ['go1.26.0.windows-amd64.zip', '9bbe0fc64236b2b51f6255c05c4232532b8ecc0e6d2e00950bd3021d8a4d07d4'],
};

async function digest(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function download(url, path) {
  const response = await fetch(url, { signal: AbortSignal.timeout(900_000) });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
  }
  if (!response.body) throw new Error('Archive download returned no response body');
  await pipeline(Readable.fromWeb(response.body), createWriteStream(path, { flags: 'wx' }));
}

/** Extract a verified archive into a fresh private directory for each build. */
export async function prepareVerifiedArchive({ cache, name, expected, url, label, directory, executable,
  downloadArchive = download, extractArchive = (archive, destination) => execFileSync('tar', ['-xf', archive, '-C', destination]) }) {
  await mkdir(cache, { recursive: true });
  const archive = resolve(cache, name);
  const valid = async path => { try { return await digest(path) === expected; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } };
  if (!await valid(archive)) {
    await rm(archive, { force: true });
    const source = new URL(url).host;
    for (let attempt = 1; ; attempt++) {
      const downloadDir = await mkdtemp(resolve(cache, '.tool-download-'));
      try {
        const partial = resolve(downloadDir, name);
        console.log(`Preparing ${label}: downloading ${name} from ${source} (attempt ${attempt}/3)`);
        try { await downloadArchive(url, partial); }
        catch (error) {
          const code = error?.cause?.code ?? error?.code;
          const retryable = typeof error?.status === 'number'
            ? error.status === 408 || error.status === 429 || error.status >= 500 && error.status < 600
            : error?.name === 'TimeoutError' || error?.name === 'AbortError'
              || /^(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENETUNREACH|EHOSTUNREACH|ENETDOWN|EAI_AGAIN|UND_ERR_(?:CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET))$/.test(code ?? '')
              || error?.name === 'TypeError' && !error.cause && /fetch|network|terminated/i.test(error.message);
          const reason = error instanceof Error ? error.message : String(error);
          const context = `${label} archive ${name} download from ${source}`;
          if (!retryable || attempt === 3) throw new Error(`${context} failed after ${attempt} attempt${attempt === 1 ? '' : 's'}: ${reason}`, { cause: error });
          console.warn(`${context}: ${reason}; retrying`);
          await new Promise(resolve => setTimeout(resolve, attempt * 1_000));
          continue;
        }
        // Retry transport failures only; never retry checksum, cache or extraction errors.
        if (!await valid(partial)) throw new Error(`${label} archive checksum mismatch: ${name}`);
        try { await rename(partial, archive); }
        catch (error) { if (!await valid(archive)) throw error; }
        break;
      } finally { await rm(downloadDir, { recursive: true, force: true }); }
    }
  }
  const stage = await mkdtemp(resolve(cache, '.toolchain-'));
  try {
    await extractArchive(archive, stage);
    const root = resolve(stage, directory);
    return { binary: resolve(root, executable), root, cleanup: () => rm(stage, { recursive: true, force: true }) };
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
}

export async function prepareGoToolchain({ cache, platform = process.platform, arch = process.arch, explicit = process.env.WORKA_GO_BINARY,
  downloadArchive, extractArchive, archiveInfo } = {}) {
  if (explicit) return { binary: explicit, cleanup: async () => {} };
  const entry = archiveInfo ?? archives[`${platform}/${arch}`];
  if (!entry) throw new Error(`No managed Go toolchain for ${platform}/${arch}; set WORKA_GO_BINARY to a Go 1.26+ compiler.`);
  const [name, expected] = entry;
  return prepareVerifiedArchive({ cache, name, expected, url: `https://go.dev/dl/${name}`, label: 'Go 1.26.0', directory: 'go',
    executable: platform === 'win32' ? 'bin/go.exe' : 'bin/go', downloadArchive, extractArchive });
}
