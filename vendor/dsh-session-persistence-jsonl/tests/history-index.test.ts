import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, mkdir, writeFile, readFile, appendFile, rm, stat, rename, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { Worker } from 'node:worker_threads'
import { join } from 'node:path'
import { KNOWN_SESSION_EVENT_TYPES, SessionId, SessionLogOffset, SESSION_FORMAT_VERSION, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import { buildHistoryIndex, buildHistoryIndexInWorker, readIndexMetadata, readIndexedHistoryRange, historySourceRevision } from '../src/history-index.ts'
import { eventLines, scanLog, toHeaderLine } from '../src/format.ts'
import { compressZstdFrame } from '../src/zstd.ts'

const roots: string[] = []
afterEach(async () => { for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true }) })
const header: SessionHeader = { id: SessionId('history-fixture'), version: SESSION_FORMAT_VERSION, createdAt: 1, isSeeded: false, delegationDepth: 0 }
function events(count: number, payload = 100): SessionEvent[] {
  return Array.from({ length: count }, (_, seq) => ({ type: 'fixture/opaque', ignorable: true, seq, time: seq, data: { payload: `${seq}:` + 'x'.repeat(payload) } })) as SessionEvent[]
}
async function fixture(compression: 'none' | 'zstd', rows: SessionEvent[], h = header) {
  const root = await mkdtemp(join(tmpdir(), 'worka-history-index-')); roots.push(root)
  const path = join(root, compression === 'none' ? 'log.v4.jsonl' : 'log.v4.jsonl.zstd')
  const head = JSON.stringify(toHeaderLine(h, SessionLogOffset(0))) + '\n'
  const body = rows.length ? eventLines(rows) + '\n' : ''
  await writeFile(path, compression === 'none' ? head + body : Buffer.concat([await compressZstdFrame(head), ...(body ? [await compressZstdFrame(body)] : [])]))
  return { root, path, head, body }
}
for (const compression of ['none', 'zstd'] as const) describe(compression, () => {
  test('cold workers inherit registered extension events without admitting unknown required events', async () => {
    const type = `fixture/registered-${compression}`
    const row = { type, seq: 0, time: 1, data: { activity: 'completed', text: 'Synthetic activity' } } as unknown as SessionEvent
    const f = await fixture(compression, [row])
    const before = await readFile(f.path)
    const registry = KNOWN_SESSION_EVENT_TYPES as Set<string>
    await expect(buildHistoryIndexInWorker(f.path, compression, header.id)).rejects.toThrow('unknown')
    registry.add(type)
    try {
      const meta = await buildHistoryIndexInWorker(f.path, compression, header.id)
      expect(meta.eventCount).toBe(1)
      expect((await readIndexedHistoryRange(meta, { offset: 0, length: 1 })).events).toEqual([row])
      const unknown = await fixture(compression, [{ ...row, type: 'fixture/unregistered-required' } as unknown as SessionEvent])
      await expect(buildHistoryIndexInWorker(unknown.path, compression, header.id)).rejects.toThrow('unknown')
      expect(await readFile(f.path)).toEqual(before)
    } finally { registry.delete(type) }
  })
  test('built verification workers inherit registered extension events and keep unknown events refused', async () => {
    const type = `fixture/verification-${compression}`
    const f = await fixture(compression, [{ type, seq: 0, time: 1, data: { activity: 'completed' } } as unknown as SessionEvent])
    const verify = async (knownEventTypes: string[]) => {
      const worker = new Worker(new URL('../../../dist/native-session-persistence/lib/worker.cjs', import.meta.url), {
        execArgv: [], workerData: { path: f.path, compression, expectedId: header.id, expectedEventCount: 1, knownEventTypes },
      })
      try {
        return await new Promise<any>((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject) })
      } finally { await worker.terminate() }
    }
    expect(await verify([...KNOWN_SESSION_EVENT_TYPES])).toMatchObject({ ok: false, message: expect.stringContaining('unknown') })
    expect(await verify([...KNOWN_SESSION_EVENT_TYPES, type])).toMatchObject({ ok: true })
  })
  test('one-time streamed construction, cold reopen and physical bounded tail/page reads', async () => {
    const rows = events(4000, 2048)
    const f = await fixture(compression, rows)
    const meta = await buildHistoryIndex(f.path, compression, header.id)
    expect(meta.eventCount).toBe(rows.length)
    expect(meta.build.eventsDecoded).toBe(rows.length)
    expect(meta.build.maxBufferedEvents).toBe(1)
    expect(meta.build.sourceBytesRead).toBeGreaterThanOrEqual((await stat(f.path)).size)
    const observed = { metadata: 0, source: 0, offsets: 0, events: 0 }
    const io = { onRead: (kind: keyof typeof observed, n: number) => { observed[kind] += n } }
    const reopened = await readIndexMetadata(f.path, historySourceRevision(await stat(f.path, { bigint: true })), undefined, io)
    expect(reopened).toBeDefined()
    expect((await readIndexedHistoryRange(reopened!, { offset: 3990, length: 10 }, io)).events).toEqual(rows.slice(3990))
    expect(observed.source).toBe(compression === 'none' ? observed.events : 0)
    expect(observed.offsets).toBe(16 + 10 * 32)
    expect(observed.events).toBeLessThan(30_000)
    expect(observed.metadata).toBeLessThan(3000)
    expect((await readIndexedHistoryRange(meta, { offset: 105, length: 17 })).events).toEqual(rows.slice(105, 122))
    expect((await readIndexedHistoryRange(meta, { offset: 9999, length: 0 })).events).toEqual([])
    console.log(`${compression}: source=${(await stat(f.path)).size}, build reads=${meta.build.sourceBytesRead}, warm 10-row reads=${JSON.stringify(observed)}`)
  })
  test('old snapshots survive append but reject truncation and replacement', async () => {
    const f = await fixture(compression, events(10))
    const meta = await buildHistoryIndex(f.path, compression, header.id)
    const extra = events(1).map(e => ({ ...e, seq: 10 })) as SessionEvent[]
    await appendFile(f.path, compression === 'none' ? eventLines(extra) + '\n' : await compressZstdFrame(eventLines(extra) + '\n'))
    expect((await readIndexedHistoryRange(meta, { offset: 8, length: 10 })).events.length).toBe(2)
    const next = await buildHistoryIndex(f.path, compression, header.id)
    expect(next.eventCount).toBe(11)
    await rename(f.path, `${f.path}.old`)
    await writeFile(f.path, await readFile(`${f.path}.old`))
    await expect(readIndexedHistoryRange(meta, { offset: 0, length: 1 })).rejects.toThrow('replaced or truncated')
  })
  test('legal multi-event turn/step and messages match official scanner exactly', async () => {
    const rows = [
      { type: 'user/message', data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }, surfaceOp: 'append' },
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'step/start', data: { turn: 1, step: 1 } },
      { type: 'assistant/message', data: { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'fixture', model: 'synthetic' }, content: [{ type: 'text', text: 'world' }] } }, surfaceOp: 'append' },
      { type: 'step/end', data: { turn: 1, step: 1 } },
      { type: 'turn/end', data: { turn: 1 } },
    ].map((row, seq) => ({ ...row, seq, time: seq })) as SessionEvent[]
    const f = await fixture(compression, rows)
    const official = scanLog(Buffer.from(f.head + f.body))
    const meta = await buildHistoryIndex(f.path, compression, header.id)
    const actual = []
    for (let offset = 0; offset < rows.length; offset += 2) actual.push(...(await readIndexedHistoryRange(meta, { offset, length: 2 })).events)
    expect(actual).toEqual(official.events)
  })
  test('opening summary preserves the latest title and exact message-presence semantics after cold reopen', async () => {
    const empty = await fixture(compression, events(3))
    expect((await buildHistoryIndex(empty.path, compression, header.id)).conversation).toEqual({ hasMessages: false })
    const rows = [
      { type: 'session/title', data: { title: 'Earlier', messageSeqs: [], source: { kind: 'user' } } },
      { type: 'user/message', data: { id: 'opening-user', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Synthetic message' }] }, surfaceOp: 'append' },
      { type: 'session/title', data: { title: 'Latest', messageSeqs: [], source: { kind: 'user' } } },
    ].map((row, seq) => ({ ...row, seq, time: seq })) as SessionEvent[]
    const f = await fixture(compression, rows)
    const built = await buildHistoryIndex(f.path, compression, header.id)
    expect(built.conversation).toEqual({ hasMessages: true, title: 'Latest' })
    const io = { onRead: (kind: string) => { expect(kind).toBe('metadata') } }
    expect((await readIndexMetadata(f.path, built.sourceRevision, undefined, io))!.conversation).toEqual(built.conversation)
  })
  test('event time bounds include disordered rows and stay attached to each immutable snapshot', async () => {
    const rows = events(3).map((event, i) => ({ ...event, time: [100, 300, 200][i]! }))
    const f = await fixture(compression, rows)
    const first = await buildHistoryIndex(f.path, compression, header.id)
    expect(first.maxEventTime).toBe(300)
    const extra = [{ ...events(1)[0]!, seq: 3, time: 400 }] as SessionEvent[]
    await appendFile(f.path, compression === 'none' ? eventLines(extra) + '\n' : await compressZstdFrame(eventLines(extra) + '\n'))
    const current = await buildHistoryIndex(f.path, compression, header.id)
    expect(current.maxEventTime).toBe(400)
    expect((await readIndexMetadata(f.path, first.revision))!.maxEventTime).toBe(300)
    const separator = first.revision.indexOf(':') + 1
    const oldToken = JSON.parse(Buffer.from(first.revision.slice(separator), 'base64url').toString())
    delete oldToken.maxEventTime
    const legacyRevision = first.revision.slice(0, separator) + Buffer.from(JSON.stringify(oldToken)).toString('base64url')
    const legacySnapshot = await readIndexMetadata(f.path, legacyRevision)
    expect(legacySnapshot!.maxEventTime).toBeUndefined()
    expect((await readIndexedHistoryRange(legacySnapshot!, { offset: 0, length: 3 })).events).toEqual(rows)
    for (const bound of [undefined, -1, 0.5, null]) {
      await writeFile(join(f.root, '.worka-history-v1', 'latest.json'), JSON.stringify({ ...current, maxEventTime: bound }))
      expect((await readIndexMetadata(f.path, current.sourceRevision))!.maxEventTime).toBeUndefined()
    }
  })
  test('an invalid-time recovery tail never receives a trusted bound', async () => {
    const rows = events(3).map((event, i) => ({ ...event, time: [100, 200.5, 150][i]! }))
    const f = await fixture(compression, rows)
    if (compression === 'zstd') {
      // Complete compressed frames keep their existing strict corruption behavior.
      await expect(buildHistoryIndex(f.path, compression, header.id)).rejects.toThrow('invalid or torn')
    } else {
      const meta = await buildHistoryIndex(f.path, compression, header.id)
      expect(meta.maxEventTime).toBeUndefined()
      expect((await readIndexedHistoryRange(meta, { offset: 0, length: rows.length })).events).toEqual(rows.slice(0, 1))
    }
  })
  test('bad committed rows before turn/end and relationship corruption fail closed', async () => {
    const f = await fixture(compression, events(2))
    const bad = '{invalid}\n' + JSON.stringify({ type: 'turn/end', seq: 2, time: 2, data: { turn: 1 } }) + '\n'
    await appendFile(f.path, compression === 'none' ? bad : await compressZstdFrame(bad))
    await expect(buildHistoryIndex(f.path, compression, header.id)).rejects.toThrow()
    const invalid = await fixture(compression, [{ type: 'step/start', seq: 0, time: 0, data: { turn: 1, step: 1 } }] as SessionEvent[])
    await expect(buildHistoryIndex(invalid.path, compression, header.id)).rejects.toThrow('open turn')
  })
})
test('plain torn row preserves prefix, unknown required event after bad row still refuses', async () => {
  const f = await fixture('none', events(3))
  await appendFile(f.path, '{"type":')
  const meta = await buildHistoryIndex(f.path, 'none', header.id)
  expect(meta.eventCount).toBe(3)
  expect(meta.maxEventTime).toBeUndefined()
  await appendFile(f.path, '\n' + JSON.stringify({ type: 'tool/code-dispatch-start', seq: 3, time: 3, data: {} }) + '\n')
  await expect(buildHistoryIndex(f.path, 'none', header.id)).rejects.toThrow('retired')
})
test('torn zstd tail and checksum corruption match official recovery policy', async () => {
  const f = await fixture('zstd', events(3))
  const tail = await compressZstdFrame(eventLines(events(100, 100).map((e, i) => ({ ...e, seq: 3 + i })) as SessionEvent[]) + '\n')
  await appendFile(f.path, tail.subarray(0, -2))
  const meta = await buildHistoryIndex(f.path, 'zstd', header.id)
  expect(meta.maxEventTime).toBeUndefined()
  expect(meta.eventCount).toBeGreaterThanOrEqual(3)
  expect(meta.eventCount).toBeLessThanOrEqual(103)
  const g = await fixture('zstd', events(3))
  const bytes = await readFile(g.path); bytes[bytes.length - 1] ^= 1; await writeFile(g.path, bytes)
  await expect(buildHistoryIndex(g.path, 'zstd', header.id)).rejects.toThrow()
})

test('seed cut follows the final inherited marker exactly, including reopen', async () => {
  const rows = events(3)
  rows.push({ type: 'session/end-seed', seq: 3, time: 3, data: { inherited: true } } as SessionEvent)
  rows.push(...events(2).map((e, i) => ({ ...e, seq: i + 4 })) as SessionEvent[])
  for (const compression of ['none', 'zstd'] as const) {
    const f = await fixture(compression, rows, { ...header, isSeeded: true, parentSession: SessionId('parent-fixture') })
    const meta = await buildHistoryIndex(f.path, compression, header.id)
    expect(meta.inheritedEventCount).toBe(3)
    expect((await readIndexMetadata(f.path, meta.revision))?.inheritedEventCount).toBe(3)
  }
})

test('worker construction, cancellation and detached aliases', async () => {
  const { buildHistoryIndexInWorker } = await import('../src/history-index.ts')
  const f = await fixture('none', events(15))
  const abort = AbortSignal.abort(new Error('cancelled fixture'))
  await expect(buildHistoryIndexInWorker(f.path, 'none', header.id, abort)).rejects.toThrow('cancelled fixture')
  const meta = await buildHistoryIndexInWorker(f.path, 'none', header.id)
  const first = await readIndexedHistoryRange(meta, { offset: 5, length: 2 })
  const second = await readIndexedHistoryRange(meta, { offset: 5, length: 2 })
  expect(first.events).toEqual(second.events)
  expect(first.events[0]).not.toBe(second.events[0])
  await expect(readIndexedHistoryRange(meta, { offset: 1, length: 1, signal: abort })).rejects.toThrow('cancelled fixture')
})

test('worker reports an inaccessible index directory as an I/O failure rather than corrupt session data',async()=>{
  const f=await fixture('none',events(2))
  await writeFile(join(f.root,'.worka-history-v1'),'not a directory')
  const worker=new Worker(new URL('../src/history-worker.ts',import.meta.url),{workerData:{path:f.path,compression:'none',expectedId:header.id,knownEventTypes:[...KNOWN_SESSION_EVENT_TYPES]}})
  const result=await new Promise<{ok:boolean;corrupt:boolean}>((resolve,reject)=>{worker.once('message',resolve);worker.once('error',reject)})
  await worker.terminate()
  expect(result.ok).toBe(false)
  expect(result.corrupt).toBe(false)
  expect((await readFile(f.path,'utf8'))).toBe(f.head+f.body)
})

test('missing/corrupt disposable index is not silently treated as an empty log', async () => {
  const f = await fixture('none', events(4))
  const meta = await buildHistoryIndex(f.path, 'none', header.id)
  await writeFile(join(meta.indexDirectory, 'offsets.bin'), 'broken')
  await expect(readIndexMetadata(f.path, meta.revision)).rejects.toThrow('incomplete history index')
  await expect(readIndexedHistoryRange(meta, { offset: 0, length: 1 })).rejects.toThrow()
})

test('built service reads actual upstream-created none/zstd files without full-read open', async () => {
  const { Context } = await import('@deepseek-ai/cordis')
  const { SessionStore } = await import('@deepseek-ai/dsh-session')
  const require = createRequire(import.meta.url)
  const dshRequire = createRequire(require.resolve('@deepseek-ai/dsh/package.json'))
  const hostRequire = createRequire(dshRequire.resolve('@deepseek-ai/dsh-base'))
  const Official = await import(hostRequire.resolve('@deepseek-ai/dsh-session-persistence-jsonl'))
  const { default: Built } = await import('../../../dist/native-session-persistence/lib/index.js')
  for (const compression of ['none', 'zstd'] as const) {
    const root = await mkdtemp(join(tmpdir(), 'worka-history-built-')); roots.push(root)
    const writer = new Context()
    await writer.plugin(SessionStore)
    await writer.plugin(Official, { root, compression })
    const handle = await writer.sessionPersistence.create(header)
    await handle.append(events(75, 256)); await handle.flush(); await handle.close()
    await writer.fiber.dispose()
    const reader = new Context()
    await reader.plugin(SessionStore)
    await reader.plugin(Built, { root, compression })
    const persistence = reader.sessionPersistence as unknown as {
      historyMetadata(id: typeof header.id): Promise<any>
      readHistoryRange(id: typeof header.id, options: any): Promise<any>
    }
    const metadata = await persistence.historyMetadata(header.id)
    expect(metadata.eventCount).toBe(75)
    expect(metadata.recoveryEvents).toEqual([])
    expect((await persistence.readHistoryRange(header.id, { offset: 63, length: 7, revision: metadata.revision })).events).toEqual(events(75, 256).slice(63, 70))
    await reader.fiber.dispose()
    const reopened = new Context(); await reopened.plugin(SessionStore); await reopened.plugin(Built, { root, compression })
    const reopenedPersistence = reopened.sessionPersistence as unknown as typeof persistence
    expect((await reopenedPersistence.historyMetadata(header.id)).revision).toBe(metadata.revision)
    expect((await reopenedPersistence.readHistoryRange(header.id, { offset: 1, length: 3, revision: metadata.revision })).events).toEqual(events(75, 256).slice(1, 4))
    await reopened.fiber.dispose()
  }
})

test('interrupted tool tail exposes only official deterministic repair suffix', async () => {
  const { interruptedTurnClosers } = await import('@deepseek-ai/dsh-session')
  const rows = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'step/start', data: { turn: 1, step: 1 } },
    { type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, step: 1, message: { id: 'a', role: 'assistant', source: { kind: 'model', provider: 'fixture', model: 'offline' }, content: [{ type: 'tool-call', id: 'pending', name: 'fixture-tool', arguments: '{}' }] } } },
  ].map((row, seq) => ({ ...row, seq, time: seq })) as SessionEvent[]
  for (const compression of ['none', 'zstd'] as const) {
    const f = await fixture(compression, rows)
    const meta = await buildHistoryIndex(f.path, compression, header.id)
    expect(meta.eventCount).toBe(3)
    expect(meta.recoveryEvents).toEqual(interruptedTurnClosers(rows))
    expect(meta.recoveryEvents?.map(e => e.type)).toEqual(['tool/result', 'step/end', 'turn/end'])
    expect((await readIndexedHistoryRange(meta, { offset: 0, length: 99 })).events).toEqual(rows)
  }
})

test('same-length valid-schema sidecar mutation fails its bounded per-row digest', async () => {
  const f = await fixture('zstd', events(3))
  const meta = await buildHistoryIndex(f.path, 'zstd', header.id)
  const payload = join(meta.indexDirectory, 'events.jsonl')
  const data = await readFile(payload, 'utf8')
  await writeFile(payload, data.replace('xxxxxxxx', 'MODIFIED'))
  await expect(readIndexedHistoryRange(meta, { offset: 0, length: 1 })).rejects.toThrow('digest mismatch')
})

test('cache upgrades rebuild and repeated appends retain one payload with no old metadata', async () => {
  for (const compression of ['none', 'zstd'] as const) {
    const f = await fixture(compression, events(3))
    let meta = await buildHistoryIndex(f.path, compression, header.id)
    const cache = join(f.root, '.worka-history-v1')
    await writeFile(join(cache, 'latest.json'), JSON.stringify({ ...meta, schema: 0 }))
    expect(await readIndexMetadata(f.path, meta.sourceRevision)).toBeUndefined()
    // Simulate an older schema's own generation directory, then upgrade without touching source.
    const oldDir = join(cache, 'f'.repeat(64))
    await rename(meta.indexDirectory, oldDir)
    await writeFile(join(cache, 'latest.json'), JSON.stringify({ ...meta, schema: 0, indexDirectory: oldDir }))
    meta = await buildHistoryIndex(f.path, compression, header.id)
    for (let seq = 3; seq < 9; seq++) {
      const body = eventLines([{ ...events(1)[0]!, seq }] as SessionEvent[]) + '\n'
      await appendFile(f.path, compression === 'none' ? body : await compressZstdFrame(body))
      meta = await buildHistoryIndex(f.path, compression, header.id)
    }
    expect((await readdir(cache)).length).toBe(2)
    const files = await readdir(meta.indexDirectory)
    expect(files.sort()).toEqual(compression === 'none' ? ['hashes.bin', 'offsets.bin'] : ['events.jsonl', 'hashes.bin', 'offsets.bin'])
    await rm(cache, { recursive: true })
    const rebuilt = await buildHistoryIndex(f.path, compression, header.id)
    expect(rebuilt.eventCount).toBe(9)
  }
})

test('v3 read-only migration indexes once, releases full memo, and never publishes a current generation', async () => {
  const { Context } = await import('@deepseek-ai/cordis')
  const { SessionStore } = await import('@deepseek-ai/dsh-session')
  const { default: Built } = await import('../../../dist/native-session-persistence/lib/index.js')
  for (const compression of ['none', 'zstd'] as const) {
    const root = await mkdtemp(join(tmpdir(), 'worka-history-legacy-')); roots.push(root)
    const dir = join(root, '_no-cwd', header.id); await mkdir(dir, { recursive: true })
    const path = join(dir, `session.v3.jsonl${compression === 'zstd' ? '.zstd' : ''}`)
    const head = JSON.stringify({ ...toHeaderLine(header, SessionLogOffset(0)), version: 3 }) + '\n'
    const body = eventLines(events(20)) + '\n'
    await writeFile(path, compression === 'none' ? head + body : Buffer.concat([await compressZstdFrame(head), await compressZstdFrame(body)]))
    const original = await readFile(path)
    const ctx = new Context(); await ctx.plugin(SessionStore); await ctx.plugin(Built, { root, compression })
    const persistence = ctx.sessionPersistence as any
    const meta = await persistence.historyMetadata(header.id)
    expect(meta.eventCount).toBe(20)
    expect((await persistence.readHistoryRange(header.id, { offset: 17, length: 3, revision: meta.revision })).events).toEqual(events(20).map(e => ({ ...e, type: 'plugin:fixture/opaque' })).slice(17))
    const cache = JSON.parse(await readFile(join(dir, '.worka-history-v1', 'latest.json'), 'utf8'))
    expect(cache.directSource).toBe(false)
    expect(cache.compatibilityRevision).toBeString()
    const before = (await stat(join(dir, '.worka-history-v1', 'latest.json'))).mtimeMs
    expect((await persistence.historyMetadata(header.id)).revision).toBe(meta.revision)
    expect((await stat(join(dir, '.worka-history-v1', 'latest.json'))).mtimeMs).toBe(before)
    // Inspecting fork-local diagnostic state here asserts that the one-time migration array
    // is not accidentally retained by either official handoff cache after page indexing.
    expect(persistence.coldLogMemo.size).toBe(0)
    expect(persistence.migrationPreparations.size).toBe(0)
    expect(await readFile(path)).toEqual(original)
    expect((await readdir(dir)).filter(name => /session\.v4/.test(name))).toEqual([])
    await ctx.fiber.dispose()
    const reopened = new Context(); await reopened.plugin(SessionStore); await reopened.plugin(Built, { root, compression })
    expect((await (reopened.sessionPersistence as any).readHistoryRange(header.id, { offset: 0, length: 2, revision: meta.revision })).events).toEqual(events(20).map(e => ({ ...e, type: 'plugin:fixture/opaque' })).slice(0, 2))
    await reopened.fiber.dispose()
  }
})

test('legacy history remains readable while an unrelated session changes, but tracks child changes', async () => {
  const { Context } = await import('@deepseek-ai/cordis')
  const { SessionStore } = await import('@deepseek-ai/dsh-session')
  const { default: Built } = await import('../../../dist/native-session-persistence/lib/index.js')
  const root = await mkdtemp(join(tmpdir(), 'worka-history-related-')); roots.push(root)
  const parentDir = join(root, '_no-cwd', header.id); await mkdir(parentDir, { recursive: true })
  await writeFile(join(parentDir, 'session.v3.jsonl'), JSON.stringify({ ...toHeaderLine(header, SessionLogOffset(0)), version: 3 }) + '\n' + eventLines(events(2)) + '\n')
  const other = { ...header, id: SessionId('unrelated') }
  const otherDir = join(root, '_no-cwd', other.id); await mkdir(otherDir, { recursive: true })
  const otherPath = join(otherDir, 'session.v4.jsonl')
  await writeFile(otherPath, JSON.stringify(toHeaderLine(other, SessionLogOffset(0))) + '\n')
  const ctx = new Context(); await ctx.plugin(SessionStore); await ctx.plugin(Built, { root, compression: 'none' })
  try {
    const persistence = ctx.sessionPersistence as any
    const original = persistence.historicalChildrenRevision.bind(persistence)
    let first = true
    persistence.historicalChildrenRevision = async (...args: unknown[]) => {
      const result = await original(...args)
      if (first) { first = false; await appendFile(otherPath, eventLines(events(1)) + '\n') }
      return result
    }
    const meta = await persistence.historyMetadata(header.id)
    expect(meta.eventCount).toBe(2)
    expect((await persistence.historyMetadata(header.id)).revision).toBe(meta.revision)
    const child = { ...header, id: SessionId('child'), parentSession: header.id, origin: 'subagent', delegationDepth: 1 }
    const childDir = join(root, '_no-cwd', child.id); await mkdir(childDir, { recursive: true })
    const childPath = join(childDir, 'session.v4.jsonl')
    await writeFile(childPath, JSON.stringify(toHeaderLine(child as SessionHeader, SessionLogOffset(0))) + '\n')
    const related = await original(header.id)
    expect(related).not.toBe(meta.compatibilityRevision)
    await appendFile(childPath, eventLines(events(1)) + '\n')
    expect(await original(header.id)).not.toBe(related)
    await rm(childDir, { recursive: true })
    expect(await original(header.id)).not.toBe(related)
  } finally { await ctx.fiber.dispose() }
})

test('concurrent cold worker requests share preparation and receive detached metadata', async () => {
  const { buildHistoryIndexInWorker } = await import('../src/history-index.ts')
  const f = await fixture('none', events(200))
  const [first, second] = await Promise.all([buildHistoryIndexInWorker(f.path, 'none', header.id), buildHistoryIndexInWorker(f.path, 'none', header.id)])
  expect(first).toEqual(second)
  expect(first).not.toBe(second)
  const createdAt = second.header.createdAt
  Reflect.set(first.header, 'createdAt', -1)
  expect(second.header.createdAt).toBe(createdAt)
  const pointer = join(f.root, '.worka-history-v1', 'latest.json')
  const before = (await stat(pointer)).mtimeMs
  await buildHistoryIndexInWorker(f.path, 'none', header.id)
  expect((await stat(pointer)).mtimeMs).toBe(before)
})

test('backend disposal aborts and drains an in-flight index worker and removes its temporary files', async () => {
  const { Context } = await import('@deepseek-ai/cordis')
  const { SessionStore } = await import('@deepseek-ai/dsh-session')
  const { default: Built } = await import('../../../dist/native-session-persistence/lib/index.js')
  const root = await mkdtemp(join(tmpdir(), 'worka-history-dispose-')); roots.push(root)
  const dir = join(root, '_no-cwd', header.id); await mkdir(dir, { recursive: true })
  const head = JSON.stringify(toHeaderLine(header, SessionLogOffset(0))) + '\n'
  await writeFile(join(dir, 'session.v4.jsonl'), head + eventLines(events(5000, 256)) + '\n')
  const ctx = new Context(); await ctx.plugin(SessionStore); await ctx.plugin(Built, { root, compression: 'none' })
  const persistence = ctx.sessionPersistence as any
  const pending = persistence.historyMetadata(header.id).then(() => 'resolved', (error: Error) => error.message)
  const cache = join(dir, '.worka-history-v1')
  const deadline = Date.now() + 3000
  while (Date.now() < deadline) {
    const names = await readdir(cache).catch(() => [] as string[])
    if (names.some(n => n.endsWith('.tmp'))) break
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  await ctx.fiber.dispose()
  expect(await pending).toContain('disposed')
  expect((await readdir(cache)).filter(n => n.endsWith('.tmp'))).toEqual([])
  await expect(persistence.historyMetadata(header.id)).rejects.toThrow('disposed')
})

test('four-byte zstd tail accepts only a valid incomplete frame magic', async () => {
  const valid = await fixture('zstd', events(3))
  await appendFile(valid.path, Buffer.from([0x28, 0xb5, 0x2f, 0xfd]))
  expect((await buildHistoryIndex(valid.path, 'zstd', header.id)).eventCount).toBe(3)
  const invalid = await fixture('zstd', events(3))
  await appendFile(invalid.path, Buffer.from([1, 2, 3, 4]))
  await expect(buildHistoryIndex(invalid.path, 'zstd', header.id)).rejects.toThrow('invalid frame magic')
})

for (const compression of ['none', 'zstd'] as const) test(`byte-bounded ${compression} suffix reads respect the cut and fetch an oversized row alone`, async () => {
  const rows = events(9, 20);
  rows[4] = { ...events(1, 250_000)[0], seq: 4 } as SessionEvent;
  const f = await fixture(compression, rows);
  const snap = await buildHistoryIndex(f.path, compression, header.id);
  const added = [{ ...rows[0], seq: 9 }] as SessionEvent[];
  await appendFile(f.path, compression === 'none' ? eventLines(added) + '\n' : await compressZstdFrame(eventLines(added) + '\n'));
  const pages: number[][] = [];
  for (let end = rows.length; end > 2;) {
    let payloadBytes = 0;
    const page = (await readIndexedHistoryRange(snap, { offset: 2, length: end - 2, maxSuffixBytes: 2048 }, {
      onRead(kind, size) { if (kind === 'events') payloadBytes += size; },
    })).events;
    expect(page.length === 1 || payloadBytes <= 2048).toBeTrue();
    pages.push(page.map(e => e.seq));
    end -= page.length;
  }
  expect(pages).toEqual([[5, 6, 7, 8], [4], [2, 3]]);
});

for (const compression of ['none', 'zstd'] as const) test(`legacy summary-less Codex placeholder compaction restores in ${compression} while genuine summary-less compaction still fails closed`, async () => {
  const placeholder = 'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context.';
  const legacyRows = [
    { type: 'compaction/start', seq: 0, time: 1, data: { compactionId: 'legacy-cid-1', turn: null } },
    {
      type: 'user/message', seq: 1, time: 2, surfaceOp: 'append',
      data: {
        id: 'msg-1', role: 'user',
        source: { kind: 'compact-checkpoint', compactionId: 'legacy-cid-1' },
        content: [{ type: 'text', text: placeholder }],
      },
    },
    { type: 'compaction/end', seq: 2, time: 3, data: { compactionId: 'legacy-cid-1', turn: null } },
  ] as unknown as SessionEvent[];
  const f = await fixture(compression, legacyRows);
  const meta = await buildHistoryIndexInWorker(f.path, compression, header.id);
  expect(meta.eventCount).toBe(3);
  if (compression === 'none') {
    const scanned = scanLog(await readFile(f.path));
    expect(scanned.events).toHaveLength(3);
  }

  const corruptRows = [
    { type: 'compaction/start', seq: 0, time: 1, data: { compactionId: 'corrupt-cid', turn: null } },
    { type: 'compaction/end', seq: 1, time: 2, data: { compactionId: 'corrupt-cid', turn: null } },
  ] as unknown as SessionEvent[];
  const corrupt = await fixture(compression, corruptRows);
  await expect(buildHistoryIndexInWorker(corrupt.path, compression, header.id)).rejects.toThrow('successful compaction/end requires one summary');
});
