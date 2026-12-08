import { afterAll } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { directoryLinkType } from '../src/platform';

// Local release verification can use the full bundle. CI exercises the same
// profile and upgrade code with the checkout's actual Worka and pinned DSH.
export async function desktopTestRuntime(): Promise<string> {
  if (process.env.WORKA_TEST_RUNTIME) return resolve(process.env.WORKA_TEST_RUNTIME);
  const prepared = resolve(import.meta.dir, '../.runtime');
  if (await Bun.file(join(prepared, 'release.json')).exists()) return prepared;

  const checkout = resolve(import.meta.dir, '../../..');
  const runtime = await mkdtemp(join(tmpdir(), 'worka-test-runtime-'));
  afterAll(() => rm(runtime, { recursive: true, force: true }));
  const manifest = await Bun.file(join(checkout, 'package.json')).json();
  await writeFile(join(runtime, 'release.json'), JSON.stringify({
    version: manifest.version, node: process.versions.node, dataVersion: manifest.workaDesktop.dataVersion,
  }));
  await mkdir(join(runtime, 'node_modules/@realiz3r'), { recursive: true });
  await symlink(checkout, join(runtime, 'node_modules/@realiz3r/worka'), directoryLinkType);
  await mkdir(join(runtime, 'node_modules/@deepseek-ai'));
  for (const name of Object.keys(manifest.peerDependencies)) {
    if (name.startsWith('@deepseek-ai/')) {
      await symlink(join(checkout, 'node_modules', name), join(runtime, 'node_modules', name), directoryLinkType);
    }
  }
  // The bundle also exposes DSH's transitive model adapter to upgraded profiles.
  const require = createRequire(import.meta.url);
  const dsh = createRequire(require.resolve('@deepseek-ai/dsh/package.json'));
  const adapter = '@deepseek-ai/dsh-llm-pi-ai';
  await symlink(dirname(dsh.resolve(adapter + '/package.json')), join(runtime, 'node_modules', adapter), directoryLinkType);
  return runtime;
}
