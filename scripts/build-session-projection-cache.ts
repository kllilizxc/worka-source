import { createHash } from 'node:crypto'
import { cp, mkdir, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'

const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

/** Build a source-maintained cache plugin; never edit installed packages or bundle Cordis identity. */
export async function buildSessionProjectionCache(root: string, output: string) {
  const source = resolve(root, 'vendor/dsh-session-projection-cache')
  const receipt = JSON.parse(await readFile(resolve(source, 'upstream-receipt.json'), 'utf8'))
  const require = createRequire(resolve(root, 'package.json'))
  const official = dirname(require.resolve('@deepseek-ai/dsh-session-projection-cache/package.json'))
  const manifest = JSON.parse(await readFile(resolve(official, 'package.json'), 'utf8'))
  if (manifest.name !== receipt.package.name || manifest.version !== (receipt.distribution.packageVersion ?? receipt.package.version)
    || hash(await readFile(resolve(official, 'lib/index.js'))) !== receipt.distribution.libIndexSha256) {
    throw new Error('Session projection cache build requires the verified official DSH distribution')
  }
  for (const [name, metadata] of Object.entries(receipt.source.files) as [string, { sha256: string }][]) {
    if (hash(await readFile(resolve(source, 'upstream', name))) !== metadata.sha256) {
      throw new Error(`Session projection cache upstream reference changed: ${name}`)
    }
  }
  const destination = resolve(output, 'native-session-projection-cache')
  await rm(resolve(destination, 'LOCAL_CHANGES.md'), { force: true })
  const result = await Bun.build({ entrypoints: [resolve(source, 'src/index.ts')], outdir: resolve(destination, 'lib'),
    naming: 'index.js', target: 'node', minify: true, sourcemap: 'none', packages: 'external' })
  if (!result.success) throw new AggregateError(result.logs, 'Session projection cache build failed')
  const loader = await Bun.build({ entrypoints: [resolve(root, 'src/native-session-projection-cache-loader.ts')], outdir: output,
    target: 'node', minify: true, sourcemap: 'none', packages: 'external' })
  if (!loader.success) throw new AggregateError(loader.logs, 'Session projection cache loader build failed')
  await mkdir(destination, { recursive: true })
  // A file-backed server entry needs its own boundary so the client scanner
  // cannot attribute it to Worka's parent browser package.
  await Bun.write(resolve(destination, 'package.json'), JSON.stringify({
    ...manifest, name: '@realiz3r/worka-session-projection-cache', private: true,
    workaUpstream: { packageName: manifest.name, packageVersion: manifest.version },
  }, null, 2) + '\n')
  await Bun.write(resolve(destination, 'entries.json'), JSON.stringify([
    { id: 'worka-session-projection-cache-module', name: './lib/index.js' },
  ], null, 2) + '\n')
  for (const name of ['LICENSE', 'upstream-receipt.json']) {
    await cp(resolve(source, name), resolve(destination, name))
  }
}

if (import.meta.main) await buildSessionProjectionCache(resolve(import.meta.dir, '..'), resolve(process.env.WORKA_BUILD_OUTPUT ?? 'dist'))
