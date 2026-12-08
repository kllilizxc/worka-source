/** Focused no-model runtime probe for concatenated zstd frames. */
import { strict as assert } from 'node:assert'
import { mkdtemp, mkdir, writeFile, appendFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { zstdCompressSync } from 'node:zlib'
import { buildHistoryIndex, readIndexedHistoryRange } from '../src/history-index.ts'
if (process.argv.includes('--node')) assert.equal((process.versions as Record<string, string>).bun, undefined, 'native Node runtime required')
const root = await mkdtemp(join(tmpdir(), 'worka-runtime-zstd-'))
const dir = join(root, '_no-cwd', 'probe')
await mkdir(dir, { recursive: true })
const path = join(dir, 'session.v4.jsonl.zstd')
const row = (seq: number) => JSON.stringify({ type: 'fixture/probe', ignorable: true, seq, time: seq, data: { value: seq } }) + '\n'
try {
  await writeFile(path, Buffer.concat([
    zstdCompressSync(JSON.stringify({ type: 'session', version: 4, id: 'probe', createdAt: 1, isSeeded: false, delegationDepth: 0 }) + '\n'),
    zstdCompressSync(row(0)), zstdCompressSync(row(1)), zstdCompressSync(row(2)),
  ]))
  const first = await buildHistoryIndex(path, 'zstd', 'probe')
  assert.equal(first.eventCount, 3)
  await appendFile(path, zstdCompressSync(row(3)))
  const next = await buildHistoryIndex(path, 'zstd', 'probe')
  assert.equal(next.eventCount, 4)
  assert.deepEqual((await readIndexedHistoryRange(next, { offset: 1, length: 3 })).events.map(x => x.seq), [1, 2, 3])
  // Force the bundled backend to build in its real Node worker, not reuse the direct probe.
  await rm(join(dir, '.worka-history-v1'), { recursive: true, force: true })
  const { Context } = await import('@deepseek-ai/cordis')
  const { SessionStore, SessionId } = await import('@deepseek-ai/dsh-session')
  const { default: Built } = await import(pathToFileURL(resolve(process.env.WORKA_PACKED_ROOT ?? resolve(import.meta.dirname, '../../..'), 'dist/native-session-persistence/lib/index.js')).href)
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(Built, { root, compression: 'zstd' })
  const persistence = ctx.sessionPersistence as unknown as {
    historyMetadata(id: ReturnType<typeof SessionId>): Promise<{ eventCount: number; revision: string }>
    readHistoryRange(id: ReturnType<typeof SessionId>, options: { offset: number; length: number; revision: string }): Promise<{ events: { seq: number }[] }>
  }
  try {
    const metadata = await persistence.historyMetadata(SessionId('probe'))
    assert.equal(metadata.eventCount, 4)
    assert.deepEqual((await persistence.readHistoryRange(SessionId('probe'), { offset: 0, length: 4, revision: metadata.revision })).events.map(x => x.seq), [0, 1, 2, 3])
  } finally { await ctx.fiber.dispose() }
  const completeBytes = await readFile(path)
  await appendFile(path, Buffer.from([0x28, 0xb5, 0x2f, 0xfd]))
  assert.equal((await buildHistoryIndex(path, 'zstd', 'probe')).eventCount, 4)
  await writeFile(path, completeBytes)
  await appendFile(path, Buffer.from([1, 2, 3, 4]))
  await assert.rejects(buildHistoryIndex(path, 'zstd', 'probe'), /invalid frame magic/)
  await writeFile(path, completeBytes)
  await appendFile(path, zstdCompressSync('{invalid}\n' + JSON.stringify({ type: 'turn/end', seq: 4, time: 4, data: { turn: 1 } }) + '\n'))
  await assert.rejects(buildHistoryIndex(path, 'zstd', 'probe'))
  console.log(JSON.stringify({ runtime: { node: process.versions.node, bun: (process.versions as Record<string, string>).bun }, builtBackendWorker: true, fourByteTailMagic: 'valid recovered, invalid rejected', fourFrames: true, append: true, corruptLaterFrame: 'rejected' }))
} finally { await rm(root, { recursive: true, force: true }) }
