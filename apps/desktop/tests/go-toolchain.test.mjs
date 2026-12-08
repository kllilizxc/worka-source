import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareGoToolchain } from '../scripts/go-toolchain.mjs';

function withoutRetryDelay(t) {
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => schedule(callback, 0, ...args));
}

async function fixture(t) {
  const cache = await mkdtemp(join(tmpdir(), 'worka-go-test-'));
  t.after(() => rm(cache, { recursive: true, force: true }));
  const bytes = Buffer.from('verified archive fixture');
  const archiveInfo = ['fixture.tar.gz', createHash('sha256').update(bytes).digest('hex')];
  return { bytes, options: { cache, explicit: '', archiveInfo,
    extractArchive: async (archive, stage) => {
      assert.deepEqual(await readFile(archive), bytes);
      await mkdir(join(stage, 'go/bin'), { recursive: true });
      await writeFile(join(stage, 'go/bin/go'), 'fixture');
    },
  } };
}

test('managed Go checks the archive, reuses it, repairs corruption, and cleans each extraction', async t => {
  const cache = await mkdtemp(join(tmpdir(), 'worka-go-test-'));
  t.after(() => rm(cache, { recursive: true, force: true }));
  const bytes = Buffer.from('verified archive fixture');
  const archiveInfo = ['fixture.tar.gz', createHash('sha256').update(bytes).digest('hex')];
  let downloads = 0, extractions = 0;
  const options = { cache, explicit: '', archiveInfo,
    downloadArchive: async (url, path) => { downloads++; assert.equal(url, 'https://go.dev/dl/fixture.tar.gz'); await writeFile(path, bytes); },
    extractArchive: async (archive, stage) => { extractions++; assert.deepEqual(await readFile(archive), bytes); await mkdir(join(stage, 'go/bin'), { recursive: true }); await writeFile(join(stage, 'go/bin/go'), 'fixture'); },
  };
  const first = await prepareGoToolchain(options);
  assert.equal(await readFile(first.binary, 'utf8'), 'fixture');
  await first.cleanup();
  const second = await prepareGoToolchain(options);
  assert.notEqual(first.root, second.root);
  await second.cleanup();
  assert.equal(downloads, 1);
  await writeFile(join(cache, archiveInfo[0]), 'corrupt');
  const third = await prepareGoToolchain(options);
  await third.cleanup();
  assert.equal(downloads, 2);
  assert.equal(extractions, 3);
  assert.deepEqual(await readdir(cache), [archiveInfo[0]]);
});

test('a bad download is never extracted or cached and can be retried', async t => {
  const cache = await mkdtemp(join(tmpdir(), 'worka-go-test-'));
  t.after(() => rm(cache, { recursive: true, force: true }));
  let downloads = 0;
  const options = { cache, explicit: '', archiveInfo: ['fixture.zip', '0'.repeat(64)],
    downloadArchive: async (_url, path) => { downloads++; await writeFile(path, 'wrong'); },
    extractArchive: () => assert.fail('unverified archive extracted'),
  };
  await assert.rejects(prepareGoToolchain(options), /checksum mismatch/);
  assert.equal(downloads, 1, 'integrity failures must not trigger another download');
  assert.deepEqual(await readdir(cache), []);
});

test('explicit compiler bypasses download, and extraction failures clean up', async t => {
  const cache = await mkdtemp(join(tmpdir(), 'worka-go-test-'));
  t.after(() => rm(cache, { recursive: true, force: true }));
  const explicit = await prepareGoToolchain({ cache, explicit: '/custom/go' });
  assert.equal(explicit.binary, '/custom/go');
  await explicit.cleanup();
  const bytes = Buffer.from('archive');
  let downloads = 0, extractions = 0;
  await assert.rejects(prepareGoToolchain({ cache, explicit: '', archiveInfo: ['fixture', createHash('sha256').update(bytes).digest('hex')],
    downloadArchive: async (_url, path) => { downloads++; await writeFile(path, bytes); },
    extractArchive: () => { extractions++; throw new Error('extraction failed'); },
  }), /extraction failed/);
  assert.equal(downloads, 1);
  assert.equal(extractions, 1, 'extraction failures must not trigger a download or extraction retry');
  assert.deepEqual(await readdir(cache), ['fixture']);
});

test('transport retries use new partial files, discard interrupted bytes, and cache only a verified archive', async t => {
  withoutRetryDelay(t);
  const { bytes, options } = await fixture(t);
  const paths = [];
  const prepared = await prepareGoToolchain({ ...options, downloadArchive: async (_url, path) => {
    for (const previous of paths) await assert.rejects(readFile(previous), { code: 'ENOENT' });
    paths.push(path);
    await writeFile(path, paths.length < 3 ? 'incomplete transfer' : bytes, { flag: 'wx' });
    if (paths.length === 1) throw new DOMException('The operation timed out', 'TimeoutError');
    if (paths.length === 2) throw Object.assign(new Error('socket disconnected'), { code: 'ECONNRESET' });
  } });
  assert.equal(paths.length, 3);
  assert.equal(new Set(paths).size, 3, 'a retry must never append to or reuse an interrupted file');
  assert.deepEqual(await readFile(join(options.cache, options.archiveInfo[0])), bytes);
  await prepared.cleanup();
  assert.deepEqual(await readdir(options.cache), [options.archiveInfo[0]]);
});

test('default streamed downloads allow slow transfers and retry both timeouts and response-body interruptions', async t => {
  withoutRetryDelay(t);
  const { bytes, options } = await fixture(t);
  const timeouts = [], signals = [];
  t.mock.method(AbortSignal, 'timeout', milliseconds => {
    timeouts.push(milliseconds);
    return new AbortController().signal;
  });
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    assert.equal(url, 'https://go.dev/dl/fixture.tar.gz');
    signals.push(request.signal);
    if (signals.length === 1) throw new DOMException('The operation timed out', 'TimeoutError');
    if (signals.length === 2) {
      let sent = false;
      return new Response(new ReadableStream({ pull(controller) {
        if (!sent) { sent = true; controller.enqueue(bytes.subarray(0, 4)); }
        else controller.error(new TypeError('terminated', { cause: Object.assign(new Error('socket closed'), { code: 'ECONNRESET' }) }));
      } }));
    }
    return new Response(bytes);
  });
  const prepared = await prepareGoToolchain(options);
  assert.deepEqual(timeouts, [900_000, 900_000, 900_000]);
  assert.equal(new Set(signals).size, 3, 'each attempt needs a fresh timeout signal');
  assert.deepEqual(await readFile(join(options.cache, options.archiveInfo[0])), bytes);
  await prepared.cleanup();
  assert.deepEqual(await readdir(options.cache), [options.archiveInfo[0]]);
});

test('default downloads retry HTTP 408, 429 and 5xx, but leave permanent 4xx errors alone', async t => {
  withoutRetryDelay(t);
  const { bytes, options } = await fixture(t);
  for (const status of [408, 429, 503]) {
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async () => ++calls === 1 ? new Response('temporary failure', { status }) : new Response(bytes));
    const prepared = await prepareGoToolchain(options);
    assert.equal(calls, 2);
    await prepared.cleanup();
    await rm(join(options.cache, options.archiveInfo[0]));
  }
  for (const status of [400, 401, 403, 404]) {
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async () => { calls++; return new Response('permanent failure', { status }); });
    await assert.rejects(prepareGoToolchain(options), new RegExp(`Go 1\\.26\\.0 archive fixture\\.tar\\.gz download from go\\.dev failed after 1 attempt: HTTP ${status}`));
    assert.equal(calls, 1);
    assert.deepEqual(await readdir(options.cache), []);
  }
});

test('exhausted retries identify the archive and host, retain the cause, and remove all partials', async t => {
  withoutRetryDelay(t);
  const { options } = await fixture(t);
  const failure = new DOMException('The operation timed out', 'TimeoutError');
  let calls = 0;
  await assert.rejects(prepareGoToolchain({ ...options,
    downloadArchive: async (_url, path) => { calls++; await writeFile(path, 'partial', { flag: 'wx' }); throw failure; },
    extractArchive: () => assert.fail('an interrupted download must never be extracted'),
  }), error => {
    assert.match(error.message, /Go 1\.26\.0 archive fixture\.tar\.gz download from go\.dev failed after 3 attempts: The operation timed out/);
    assert.equal(error.cause, failure);
    return true;
  });
  assert.equal(calls, 3);
  assert.deepEqual(await readdir(options.cache), []);
});

test('TLS and local file failures do not trigger transfer retries', async t => {
  const { options } = await fixture(t);
  for (const failure of [
    new TypeError('fetch failed', { cause: Object.assign(new Error('invalid certificate'), { code: 'CERT_HAS_EXPIRED' }) }),
    Object.assign(new Error('permission denied'), { code: 'EACCES' }),
  ]) {
    let calls = 0;
    await assert.rejects(prepareGoToolchain({ ...options,
      downloadArchive: async () => { calls++; throw failure; },
    }), error => {
      assert.match(error.message, /failed after 1 attempt/);
      assert.equal(error.cause, failure);
      return true;
    });
    assert.equal(calls, 1);
    assert.deepEqual(await readdir(options.cache), []);
  }
});
