/** Synthetic, model-free focused benchmark. Run after build-session-history-extensions.ts. */
import { Context } from '@deepseek-ai/cordis'
import { SessionStore, SessionId, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import { createRequire } from 'node:module'
import { mkdtemp, rm, readdir, stat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
const require = createRequire(import.meta.url)
const dshRequire = createRequire(require.resolve('@deepseek-ai/dsh/package.json'))
const hostRequire = createRequire(dshRequire.resolve('@deepseek-ai/dsh-base'))
const { default: Official } = await import(hostRequire.resolve('@deepseek-ai/dsh-session-persistence-jsonl'))
const { default: Built } = await import('../../../dist/native-session-persistence/lib/index.js')
const id = SessionId('bench-fixture')
async function run(root: string, compression: 'none' | 'zstd', which: string) {
  const ctx = new Context(); await ctx.plugin(SessionStore); await ctx.plugin(which === 'official' ? Official : Built, { root, compression })
  const p = ctx.sessionPersistence as any
  const before = process.cpuUsage(), start = performance.now()
  let count: number
  if (which === 'official') { const h = await p.open(id, 'read'); const r = await h.read(3990, 10); count = r.events.length; await h.close() }
  else { const meta = await p.historyMetadata(id); const r = await p.readHistoryRange(id, { offset: 3990, length: 10, revision: meta.revision }); count = r.events.length }
  const elapsedMs = performance.now() - start, cpu = process.cpuUsage(before)
  await ctx.fiber.dispose()
  return { elapsedMs: Math.round(elapsedMs * 100) / 100, cpuMs: Math.round((cpu.user + cpu.system) / 10) / 100, count }
}
if (process.argv[2] === 'child') {
  console.log(JSON.stringify(await run(process.argv[3]!, process.argv[4] as 'none' | 'zstd', process.argv[5]!)))
} else {
  const output: any[] = []
  for (const compression of ['none', 'zstd'] as const) {
    const root = await mkdtemp(join(tmpdir(), 'worka-history-bench-'))
    try {
      const ctx = new Context(); await ctx.plugin(SessionStore); await ctx.plugin(Official, { root, compression })
      const handle = await ctx.sessionPersistence.create({ id, version: SESSION_FORMAT_VERSION, createdAt: 1, isSeeded: false, delegationDepth: 0 })
      await handle.append(Array.from({ length: 4000 }, (_, seq) => ({ type: 'fixture/opaque', ignorable: true, seq, time: seq, data: { payload: `${seq}:` + 'x'.repeat(2048) } })) as any)
      await handle.close(); await ctx.fiber.dispose()
      const child = async (which: string) => JSON.parse((await promisify(execFile)(process.execPath, [import.meta.filename, 'child', root, compression, which])).stdout.trim())
      const official = await child('official'), cold = await child('indexed'), reopened = await child('indexed'), warm = await run(root, compression, 'indexed')
      const dir = join(root, '_no-cwd', id)
      const source = (await readdir(dir)).find(name => name.endsWith(compression === 'none' ? '.jsonl' : '.jsonl.zstd'))!
      const meta = JSON.parse(await readFile(join(dir, '.worka-history-v1', 'latest.json'), 'utf8'))
      const files = await readdir(meta.indexDirectory)
      let indexBytes = (await stat(join(dir, '.worka-history-v1', 'latest.json'))).size
      for (const file of files) indexBytes += (await stat(join(meta.indexDirectory, file))).size
      output.push({ compression, sourceBytes: (await stat(join(dir, source))).size, sourceReadBytesDuringBuild: meta.build.sourceBytesRead, decodedEventsDuringBuild: meta.build.eventsDecoded, derivedFiles: files.length + 1, derivedBytes: indexBytes, official, indexedCold: cold, indexedWarm: warm, indexedFreshProcess: reopened })
    } finally { await rm(root, { recursive: true, force: true }) }
  }
  console.log(JSON.stringify({ runtime: { execPath: process.execPath, node: process.versions.node, bun: (process.versions as Record<string, string>).bun ?? null }, results: output }, null, 2))
}
