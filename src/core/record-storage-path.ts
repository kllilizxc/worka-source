import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';

async function exists(path: string): Promise<boolean> {
  try { await stat(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}

/** Never replace a recognizably existing profile with an empty default database. */
export async function recordStoragePath(dataRoot: string, configuredPath?: string): Promise<string> {
  const path = resolve(configuredPath?.trim() || resolve(dataRoot, 'state.sqlite'));
  if (!await exists(path)) {
    for (const marker of ['executions.sqlite', 'notes', 'builds']) if (await exists(resolve(dataRoot, marker)))
      throw new Error('发现已有 Worka 数据，但配置的状态数据库不存在。请将 stateStoragePath 设置为原有状态数据库路径后重启；没有创建空数据库。');
  }
  return path;
}
