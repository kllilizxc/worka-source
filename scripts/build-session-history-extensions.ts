import { cp, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { nativeWorkerEntry } from '../src/native-worker-resolution';

/** Build maintained service forks with every host package identity external. */
export async function buildSessionHistoryExtensions(root: string, output: string) {
  for (const [sourceName, outputName] of [
    ['dsh-session-projection', 'native-session-projection'],
    ['dsh-session-persistence-jsonl', 'native-session-persistence'],
  ]) {
    const source = resolve(root, 'vendor', sourceName!);
    const require = createRequire(resolve(root, 'package.json'));
    const official = dirname(require.resolve(`@deepseek-ai/${sourceName}/package.json`));
    const manifest = JSON.parse(await readFile(resolve(official, 'package.json'), 'utf8'));
    if (manifest.name !== `@deepseek-ai/${sourceName}` || manifest.version !== '0.2.1-rc.5') throw new Error(`${sourceName} requires pinned official rc.5 dependencies`);
    {
      const receipt = JSON.parse(await readFile(resolve(source, 'upstream-receipt.json'), 'utf8'));
      const digest = createHash('sha256').update(await readFile(resolve(official, 'lib/index.js'))).digest('hex');
      if (digest !== receipt.distribution.libIndexSha256) throw new Error(`Installed ${sourceName} differs from its official receipt`);
      if (sourceName === 'dsh-session-persistence-jsonl') {
        const workerDigest = createHash('sha256').update(await readFile(resolve(official, 'lib/worker.cjs'))).digest('hex');
        if (workerDigest !== receipt.distribution.workerSha256) throw new Error('Installed persistence worker differs from its official receipt');
        const baseline: Record<string, string> = JSON.parse(await readFile(resolve(source, 'upstream-sha256.json'), 'utf8'));
        for (const [path, expected] of Object.entries(baseline)) {
          // Reviewed fork changes are documented in LOCAL_CHANGES.md; retain original hashes.
          if (['src/index.ts', 'src/storage.ts', 'src/migration-verifier.ts', 'src/worker.ts', 'src/catalog-migration.ts', 'src/format.ts'].includes(path)) continue;
          if (createHash('sha256').update(await readFile(resolve(source, path))).digest('hex') !== expected) throw new Error(`Unreviewed persistence baseline change: ${path}`);
        }
      }
    }
    const destination = resolve(output, outputName!);
    await rm(resolve(destination, 'LOCAL_CHANGES.md'), { force: true });
    await mkdir(resolve(destination, 'lib'), { recursive: true });
    const result = await Bun.build({ entrypoints: [resolve(source, 'src/index.ts')], outdir: resolve(destination, 'lib'), target: 'node', minify: true, sourcemap: 'none', packages: 'external' });
    if (!result.success) throw new AggregateError(result.logs, `${sourceName} build failed`);
    if (sourceName === 'dsh-session-persistence-jsonl') for (const name of ['worker', 'history-worker']) {
      const worker = await Bun.build({ entrypoints: [resolve(source, `src/${name}.ts`)], outdir: resolve(destination, 'lib'), naming: `${name}-body.cjs`, format: 'cjs', target: 'node', minify: true, sourcemap: 'none', packages: 'external' });
      if (!worker.success) throw new AggregateError(worker.logs, `${sourceName} ${name} build failed`);
      await Bun.write(resolve(destination, 'lib', `${name}.cjs`), nativeWorkerEntry(`./${name}-body.cjs`));
    }
    const inventory: Record<string, string> = {};
    for (const entry of await readdir(resolve(source, 'src'), { recursive: true, withFileTypes: true })) if (entry.isFile()) {
      const path = resolve(entry.parentPath, entry.name);
      inventory[path.slice(source.length + 1)] = createHash('sha256').update(await readFile(path)).digest('hex');
    }
    for (const name of ['LICENSE', 'package.json', 'upstream-receipt.json']) {
      await cp(resolve(source, name), resolve(destination, name));
    }
    await cp(resolve(source, 'upstream'), resolve(destination, 'upstream'), { recursive: true });
    await Bun.write(resolve(destination, 'build-receipt.json'), JSON.stringify({ sourceName, hostPackages: 'external', ...(sourceName === 'dsh-session-persistence-jsonl' ? { workerResolution: '@deepseek-ai/dsh-app-boot/worker/profile-resolution-bootstrap' } : {}), sourceSha256: inventory }, null, 2) + '\n');
  }
  await Bun.write(resolve(output, 'native-session-persistence/entries.json'), JSON.stringify([
    { id: 'worka-native-session-persistence-module', name: './lib/index.js' },
  ], null, 2) + '\n');
  const loader = await Bun.build({ entrypoints: [resolve(root, 'src/native-session-persistence-loader.ts')], outdir: output, target: 'node', minify: true, sourcemap: 'none', packages: 'external' });
  if (!loader.success) throw new AggregateError(loader.logs, 'Session persistence loader build failed');
}
if (import.meta.main) await buildSessionHistoryExtensions(resolve(import.meta.dir, '..'), resolve(process.env.WORKA_BUILD_OUTPUT ?? 'dist'));
