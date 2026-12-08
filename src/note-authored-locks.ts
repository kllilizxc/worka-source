import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const readOptional = async (path: string) => readFile(path, 'utf8').catch(error => {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  return undefined;
});

/** Auto-publication must never infer that an old host-generated lock is author source. */
export async function authoredLockfiles(directory: string): Promise<string[]> {
  const receipt = await readOptional(resolve(directory, '.build/dependency-inputs.json'));
  if (receipt) {
    const value = JSON.parse(receipt);
    if (value.schemaVersion !== 1 || !Array.isArray(value.authoredLockfiles)) throw new Error('无效的构建依赖输入记录');
    return value.authoredLockfiles.filter((name: unknown): name is string => name === 'bun.lock' || name === 'bun.lockb');
  }
  const manifest = JSON.parse(await readOptional(resolve(directory, 'package.json')) ?? '{}');
  const managed = ['react', 'runtime'].some(sdk => manifest.dependencies?.[`@dsh-workbench/${sdk}`] === `file:./.sdk/${sdk}`);
  if (managed && await readOptional(resolve(directory, '.sdk/runtime/package.json'))) return [];
  return (await Promise.all(['bun.lock', 'bun.lockb'].map(async name => await readOptional(resolve(directory, name)) === undefined ? undefined : name))).filter((name): name is string => !!name);
}

