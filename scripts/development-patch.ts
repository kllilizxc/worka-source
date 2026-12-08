import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';

/** Bootstrap the ignored local overlay without replacing user configuration. */
export function ensureDevelopmentPatch(root: string): string {
  const patch = resolve(root, '.workbench/development.patch.yml');
  const require = createRequire(resolve(root, 'package.json'));
  const dataRoot = resolve(root, '.workbench');
  // JSON is valid YAML, and quotes paths safely even when they contain spaces.
  const entries = [
    {
      id: 'workbench-dev-sqlite',
      name: require.resolve('@deepseek-ai/dsh-storage-sqlite'),
      config: { path: resolve(dataRoot, 'state.sqlite') },
    },
    {
      id: 'workbench-dev',
      name: resolve(root, 'dist/plugin.js'),
      config: { dataRoot, workspaceRoot: root, bunPath: 'bun' },
    },
    { id: 'workbench-dev-extensions', name: resolve(root, 'dist/bundled.js'), config: { bunPath: 'bun' } },
  ];
  const content = JSON.stringify([
    { id: 'workbench-sqlite', disabled: true },
    { id: 'workbench', disabled: true },
    { id: 'workbench-extensions', disabled: true },
    { insert: entries },
  ], null, 2) + '\n';
  if (existsSync(patch)) return patch;
  mkdirSync(dirname(patch), { recursive: true });
  try {
    writeFileSync(patch, content, { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  return patch;
}
