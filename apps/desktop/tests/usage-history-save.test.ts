import { test, expect } from 'bun:test';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { saveUsageArchive } from '../src/usage-history-save';

test('only a finished download replaces an existing destination', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'worka-history-save-'));
  const path = join(dir, 'history.gz');
  const headers = { 'content-type': 'application/gzip' };
  try {
    await writeFile(path, 'prior contents');
    const failed = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array([1])); c.error(new Error('disk or transfer failure')); } });
    await expect(saveUsageArchive(path, new Response(failed, { headers }), new AbortController().signal)).rejects.toThrow();
    await expect(saveUsageArchive(path, new Response('interrupted', { headers }), AbortSignal.abort())).rejects.toThrow();
    expect(await readFile(path, 'utf8')).toBe('prior contents');
    expect(await readdir(dir)).toEqual(['history.gz']);
    const complete = gzipSync('complete');
    await saveUsageArchive(path, new Response(complete, { headers }), new AbortController().signal);
    expect(await readFile(path)).toEqual(complete);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
