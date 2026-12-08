import { realpath, access, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { NATIVE_CLIENT_PACKAGE, NATIVE_CLIENT_INJECT } from './native-client-package.ts';

/** Fail publication before a stale payload can become an installable update. */
export async function assertNativeClientPayload(packageRoot: string) {
  const json = async (path: string) => JSON.parse(await readFile(resolve(packageRoot, path), 'utf8'));
  const outer = await json('package.json');
  const bridge = await json('dist/native-bridge/package.json');
  const entries = await json('dist/native-ui/entries.json');
  if (outer.dsh?.client || bridge.name !== NATIVE_CLIENT_PACKAGE || bridge.exports?.['./client'] !== './lib/client.js'
    || bridge.dsh?.client?.platform !== 'web' || NATIVE_CLIENT_INJECT.some(id => !bridge.dsh.client.inject?.includes(id))
    || !Array.isArray(entries) || entries.filter(entry => entry.id === 'worka-native-bridge'
      && entry.config?.path === '../native-bridge/entries.json').length !== 1) {
    throw new Error('Worka 对话桥接制品不完整或仍依赖发布包名，请重新构建后发布');
  }
  await access(resolve(packageRoot, 'dist/native-bridge/lib/client.js'));
  await access(resolve(packageRoot, 'dist/native-bridge/lib/index.js'));
}

interface ClientRegistry {
  graph(): { entries: { id: string; inject?: string[] }[] };
  clientPath(id: string): string | undefined;
}

/** Version alone cannot confirm an update: the current package must supply the native bridge and its dependencies. */
export async function assertNativeClient(registry: ClientRegistry, packageRoot: string) {
  const entries = registry.graph().entries;
  const bridge = entries.filter(entry => entry.id === NATIVE_CLIENT_PACKAGE);
  if (bridge.length !== 1 || NATIVE_CLIENT_INJECT.some(id => !bridge[0]!.inject?.includes(id)
    || entries.filter(entry => entry.id === id).length !== 1)) throw new Error('新版 Worka 的对话模块未完整注册，更新核验失败');
  const expected = resolve(packageRoot, 'dist/native-bridge/lib/client.js');
  const actual = registry.clientPath(NATIVE_CLIENT_PACKAGE);
  if (!actual || await realpath(actual) !== await realpath(expected)) throw new Error('新版 Worka 的对话模块加载位置不匹配，更新核验失败');
  await access(expected);
}
